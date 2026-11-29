use std::{
    env, fs,
    io::{Read, Write},
    net::TcpStream,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::Duration,
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_notification::NotificationExt;

use crate::{
    autostart, diagnostics, migration,
    notifications::{valid_event_identifier, NotificationDeduper, TaskNotificationEvent},
    settings::{
        atomic_write_json, data_dir, gateway_environment, load_or_create, update_desktop_settings,
        user_home_dir, DesktopSettings, DesktopSettingsDto, DesktopSettingsUpdate, GatewayPaths,
    },
    window::{create_main_window, GATEWAY_ORIGIN},
};

const GATEWAY_PROTOCOL: &str = "gateway.v1";
const CONTROL_TOKEN_FILE: &str = "control-token.txt";
const READY_ATTEMPTS: usize = 80;
const READY_PAUSE: Duration = Duration::from_millis(250);

pub type SharedHostState = Arc<SharedHostStateInner>;

pub struct SharedHostStateInner {
    pub(crate) inner: Mutex<HostState>,
    lifecycle_lock: Mutex<()>,
    notification_deduper: Mutex<NotificationDeduper>,
    explicit_exit_requested: AtomicBool,
}

impl Default for SharedHostStateInner {
    fn default() -> Self {
        Self {
            inner: Mutex::new(HostState::default()),
            lifecycle_lock: Mutex::new(()),
            notification_deduper: Mutex::new(NotificationDeduper::default()),
            explicit_exit_requested: AtomicBool::new(false),
        }
    }
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum GatewayState {
    Stopped,
    Starting,
    Ready,
    Degraded,
    Error,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostStatus {
    pub version: String,
    pub gateway_state: GatewayState,
    pub gateway_address: String,
    pub startup_enabled: bool,
    pub codex_available: bool,
    pub detail: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryStatus {
    pub summary: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GatewayResources {
    pub node_path: PathBuf,
    pub gateway_entry: PathBuf,
    pub web_root: PathBuf,
    pub build_id: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct HostInfo {
    protocol: String,
    build_id: String,
    instance_id: String,
}

#[derive(Debug, Deserialize)]
struct Envelope<T> {
    data: T,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Bootstrap {
    code: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingCode {
    pub code: String,
    pub expires_at: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    pub name: String,
    pub created_at: String,
    pub last_seen_at: String,
    pub expires_at: String,
    pub revoked_at: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct RevokeDeviceResult {
    pub revoked: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ExistingInstance {
    Compatible,
    Missing,
    Conflict,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum GatewayOwnership {
    None,
    Managed,
}

pub struct HostState {
    gateway_state: GatewayState,
    detail: Option<String>,
    settings: Option<DesktopSettings>,
    data_dir: Option<PathBuf>,
    resources: Option<GatewayResources>,
    instance_id: Option<String>,
    child: Option<Child>,
    #[cfg(windows)]
    job: Option<JobObject>,
    ownership: GatewayOwnership,
    launch_generation: u64,
    monitor_started: bool,
    shutting_down: bool,
}

struct OwnedGateway {
    child: Child,
    #[cfg(windows)]
    job: JobObject,
}

impl Default for HostState {
    fn default() -> Self {
        Self {
            gateway_state: GatewayState::Stopped,
            detail: None,
            settings: None,
            data_dir: None,
            resources: None,
            instance_id: None,
            child: None,
            #[cfg(windows)]
            job: None,
            ownership: GatewayOwnership::None,
            launch_generation: 0,
            monitor_started: false,
            shutting_down: false,
        }
    }
}

#[cfg(windows)]
type OwnedJobHandle = Option<JobObject>;
#[cfg(not(windows))]
type OwnedJobHandle = Option<()>;

fn send_graceful_shutdown_request(token: &str) -> Result<(), String> {
    let mut stream = TcpStream::connect_timeout(
        &"127.0.0.1:43127".parse().expect("fixed address"),
        Duration::from_millis(300),
    )
    .map_err(|error| format!("cannot connect to Gateway for graceful shutdown: {error}"))?;
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let request = format!(
        "POST /api/v1/admin/shutdown HTTP/1.1\r\nHost: 127.0.0.1:43127\r\nAuthorization: Bearer {token}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{{}}"
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|error| format!("cannot send Gateway shutdown request: {error}"))?;
    let _ = stream.flush();
    let mut discard = [0_u8; 256];
    let _ = stream.read(&mut discard);
    Ok(())
}

fn graceful_stop_owned(token: Option<String>, child: Option<Child>, job: OwnedJobHandle) {
    let mut child = match child {
        Some(child) => child,
        None => {
            drop(job);
            return;
        }
    };
    if let Some(token) = token {
        let _ = send_graceful_shutdown_request(&token);
        for _ in 0..25 {
            if let Ok(Some(_)) = child.try_wait() {
                drop(job);
                return;
            }
            thread::sleep(Duration::from_millis(100));
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    drop(job);
}

impl HostState {
    pub(crate) fn status(&self) -> HostStatus {
        HostStatus {
            version: env!("CARGO_PKG_VERSION").into(),
            gateway_state: self.gateway_state.clone(),
            gateway_address: GATEWAY_ORIGIN.into(),
            startup_enabled: self
                .settings
                .as_ref()
                .map(|settings| settings.startup_enabled)
                .unwrap_or(false),
            codex_available: self.settings.as_ref().is_some_and(codex_is_available),
            detail: self.detail.clone(),
        }
    }

    fn initialize(&mut self, resource_dir: Option<PathBuf>) -> Result<(), String> {
        if self.settings.is_some() {
            return Ok(());
        }
        let data_dir = data_dir()?;
        let settings = load_or_create(&data_dir, user_home_dir()?)?;
        // Keep the fixed data directory and safe settings available to the
        // recovery capability even when packaged resources are missing or
        // corrupt. Recovery must still be able to open logs and export a
        // redacted diagnostic archive without acquiring the main capability.
        self.settings = Some(settings);
        self.data_dir = Some(data_dir);
        let resources = resolve_resources(
            resource_dir.as_deref(),
            &repository_root()?,
            &env_overrides(),
            allow_dev_resource_fallback(),
        )?;
        self.resources = Some(resources);
        Ok(())
    }

    fn control_token(&self) -> Result<String, String> {
        let path = self.data_dir()?.join(CONTROL_TOKEN_FILE);
        let token = fs::read_to_string(path)
            .map_err(|error| format!("control token is not available yet: {error}"))?;
        let token = token.trim().to_owned();
        if token.len() < 32 {
            return Err("control token is invalid".into());
        }
        Ok(token)
    }

    fn settings(&self) -> Result<&DesktopSettings, String> {
        self.settings
            .as_ref()
            .ok_or_else(|| "desktop settings are not initialized".into())
    }
    fn data_dir(&self) -> Result<&PathBuf, String> {
        self.data_dir
            .as_ref()
            .ok_or_else(|| "desktop data directory is not initialized".into())
    }
    fn resources(&self) -> Result<&GatewayResources, String> {
        self.resources
            .as_ref()
            .ok_or_else(|| "Gateway resources are not initialized".into())
    }

    fn crashed(&mut self) -> bool {
        match self
            .child
            .as_mut()
            .and_then(|child| child.try_wait().ok())
            .flatten()
        {
            Some(_) => {
                self.child = None;
                true
            }
            None => false,
        }
    }

    #[cfg(windows)]
    fn take_job(&mut self) -> Option<JobObject> {
        self.job.take()
    }

    #[cfg(not(windows))]
    fn take_job(&mut self) -> Option<()> {
        None
    }

    fn job_take(&mut self) {
        drop(self.take_job());
    }

    fn take_shutdown_resources(&mut self) -> (Option<String>, Option<Child>, OwnedJobHandle) {
        if self.shutting_down {
            return (None, None, None);
        }
        self.shutting_down = true;
        let token = self
            .data_dir
            .as_ref()
            .and_then(|dir| read_control_token(dir).ok());
        let child = self.child.take();
        let job = self.take_job();
        self.ownership = GatewayOwnership::None;
        self.gateway_state = GatewayState::Stopped;
        (token, child, job)
    }

    fn set_startup_enabled(&mut self, startup_enabled: bool) -> Result<(), String> {
        let data_dir = self.data_dir()?.clone();
        let settings = self.settings.as_mut().ok_or_else(|| {
            "desktop settings are not initialized; cannot update startup preference".to_string()
        })?;
        settings.startup_enabled = startup_enabled;
        atomic_write_json(&data_dir.join("desktop.json"), settings)
    }

    fn desktop_settings(&self) -> Result<DesktopSettingsDto, String> {
        Ok(DesktopSettingsDto::from(self.settings()?))
    }

    fn update_desktop_settings(
        &mut self,
        update: DesktopSettingsUpdate,
    ) -> Result<DesktopSettingsDto, String> {
        let data_dir = self.data_dir()?.clone();
        let settings = self.settings.as_mut().ok_or_else(|| {
            "desktop settings are not initialized; cannot update settings".to_string()
        })?;
        update_desktop_settings(settings, &data_dir, update)
    }

    fn configured_startup_enabled(&self) -> Option<bool> {
        self.settings
            .as_ref()
            .map(|settings| settings.startup_enabled)
    }

    pub(crate) fn legacy_autostart_migration_needed(&self) -> Result<bool, String> {
        Ok(self.ownership == GatewayOwnership::Managed
            && !self.settings()?.legacy_autostart_migration_completed)
    }

    pub(crate) fn mark_legacy_autostart_migration_completed(&mut self) -> Result<(), String> {
        let data_dir = self.data_dir()?.clone();
        let settings = self.settings.as_mut().ok_or_else(|| {
            "desktop settings are not initialized; cannot record legacy migration".to_string()
        })?;
        settings.legacy_autostart_migration_completed = true;
        atomic_write_json(&data_dir.join("desktop.json"), settings)
    }
}

fn existing_instance_at(data_dir: &Path, build_id: &str) -> ExistingInstance {
    let token = match read_control_token(data_dir) {
        Ok(token) => token,
        Err(_) => {
            return if port_accepts_connections() {
                ExistingInstance::Conflict
            } else {
                ExistingInstance::Missing
            }
        }
    };
    match host_info(&token) {
        Ok(info) if compatible_identity(&info, build_id) => ExistingInstance::Compatible,
        Ok(_) | Err(_) if port_accepts_connections() => ExistingInstance::Conflict,
        Ok(_) | Err(_) => ExistingInstance::Missing,
    }
}

fn read_control_token(data_dir: &Path) -> Result<String, String> {
    let token = fs::read_to_string(data_dir.join(CONTROL_TOKEN_FILE))
        .map_err(|error| format!("control token is not available yet: {error}"))?;
    let token = token.trim().to_owned();
    if token.len() < 32 {
        return Err("control token is invalid".into());
    }
    Ok(token)
}

fn launch_owned_gateway(
    settings: &DesktopSettings,
    data_dir: &Path,
    resources: &GatewayResources,
) -> Result<OwnedGateway, String> {
    let environment = gateway_environment(
        settings,
        &GatewayPaths {
            data_dir: data_dir.to_path_buf(),
            web_root: resources.web_root.clone(),
            build_id: resources.build_id.clone(),
        },
    );
    #[cfg(windows)]
    let job = JobObject::new()?;
    let (stdout_path, stderr_path) = diagnostics::prepare_gateway_logs(data_dir)?;
    let gateway_directory = resources
        .gateway_entry
        .parent()
        .ok_or_else(|| "bundled Gateway entrypoint has no parent directory".to_string())?;
    let gateway_file_name = resources
        .gateway_entry
        .file_name()
        .ok_or_else(|| "bundled Gateway entrypoint has no file name".to_string())?;
    let mut command = Command::new(&resources.node_path);
    command
        // Use a relative entrypoint from its fixed dist directory. This avoids
        // Windows command-line ambiguity when the per-user install directory
        // contains spaces (the default product directory is "Fangcun").
        .current_dir(gateway_directory)
        .arg(gateway_file_name)
        // The desktop Host authenticates with the token persisted in its fixed
        // data directory.  A stale token inherited from Explorer or another
        // launcher must never override that file inside the Gateway process.
        .env_remove("FANGCUN_CONTROL_TOKEN")
        .env_remove("FANGCUN_CODEX_PATH")
        .env_remove("FANGCUN_LAN_ORIGIN")
        .envs(environment.variables)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("cannot start the bundled Gateway: {error}"))?;
    if let Some(stdout) = child.stdout.take() {
        thread::spawn(move || diagnostics::append_sanitized_log(stdout, stdout_path));
    }
    if let Some(stderr) = child.stderr.take() {
        thread::spawn(move || diagnostics::append_sanitized_log(stderr, stderr_path));
    }
    #[cfg(windows)]
    if let Err(error) = job.assign(&child) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }
    Ok(OwnedGateway {
        child,
        #[cfg(windows)]
        job,
    })
}

fn install_owned_gateway(state: &SharedHostState, owned: OwnedGateway) -> Result<u64, String> {
    let mut host = state.inner.lock().expect("host state mutex poisoned");
    if host.shutting_down || explicit_shutdown_requested(state) {
        return Err("desktop host is shutting down".into());
    }
    host.launch_generation = host.launch_generation.wrapping_add(1);
    let generation = host.launch_generation;
    host.child = Some(owned.child);
    #[cfg(windows)]
    {
        host.job = Some(owned.job);
    }
    host.ownership = GatewayOwnership::Managed;
    Ok(generation)
}

/// Starts the managed Gateway without holding the shared Host mutex across
/// process launch, TCP/HTTP probes, or readiness sleeps.
fn start_gateway_unlocked(state: &SharedHostState) -> Result<String, String> {
    let _lifecycle = state
        .lifecycle_lock
        .lock()
        .expect("host lifecycle mutex poisoned");
    start_gateway_locked(state)
}

fn start_gateway_locked(state: &SharedHostState) -> Result<String, String> {
    let (settings, data_dir, resources, already_ready) = {
        let mut host = state.inner.lock().expect("host state mutex poisoned");
        let settings = host.settings()?.clone();
        let data_dir = host.data_dir()?.clone();
        let resources = host.resources()?.clone();
        let already_ready = host.gateway_state == GatewayState::Ready;
        if !already_ready {
            host.gateway_state = GatewayState::Starting;
            host.detail = None;
        }
        (settings, data_dir, resources, already_ready)
    };

    let mut installed_generation: Option<u64> = None;
    let result = if already_ready {
        read_control_token(&data_dir).and_then(|token| bootstrap(&token).map(|value| value.code))
    } else {
        match existing_instance_at(&data_dir, &resources.build_id) {
            ExistingInstance::Compatible => Err(unmanaged_gateway_detail()),
            ExistingInstance::Conflict => Err("port_conflict: 127.0.0.1:43127 is occupied by an incompatible or unauthenticated process".into()),
            ExistingInstance::Missing => launch_owned_gateway(&settings, &data_dir, &resources)
                .and_then(|owned| install_owned_gateway(state, owned))
                .and_then(|generation| {
                    installed_generation = Some(generation);
                    wait_for_restart_ready(state, &data_dir, &resources)
                })
                .and_then(|_| read_control_token(&data_dir))
                .and_then(|token| bootstrap(&token).map(|value| value.code)),
        }
    };

    if let Err(detail) = &result {
        if let Some(generation) = installed_generation {
            clear_owned_gateway_if_generation(state, generation);
        }
        set_restart_error(state, detail.clone());
    }
    result
}

/// Restarts only the process tree held by this Host's Job Object. Port release
/// and the new launch happen outside the shared mutex so status, tray, and exit
/// remain responsive while the command is in flight.
fn restart_gateway_unlocked(state: &SharedHostState) -> Result<(), String> {
    let _lifecycle = state
        .lifecycle_lock
        .lock()
        .expect("host lifecycle mutex poisoned");
    let (graceful_token, old_child, old_job) = {
        let mut host = state.inner.lock().expect("host state mutex poisoned");
        if host.ownership != GatewayOwnership::Managed {
            return Err(
                "Gateway is unmanaged; Fangcun will not stop a process it does not own".into(),
            );
        }
        host.gateway_state = GatewayState::Starting;
        host.detail = Some("Restarting the managed Gateway.".into());
        host.instance_id = None;
        host.ownership = GatewayOwnership::None;
        let token = host
            .data_dir
            .as_ref()
            .and_then(|dir| read_control_token(dir).ok());
        (token, host.child.take(), host.take_job())
    };
    graceful_stop_owned(graceful_token, old_child, old_job);

    for _ in 0..READY_ATTEMPTS {
        if explicit_shutdown_requested(state) {
            return Err("desktop host is shutting down".into());
        }
        if !port_accepts_connections() {
            break;
        }
        thread::sleep(READY_PAUSE);
    }
    if port_accepts_connections() {
        let detail = "managed Gateway did not release its loopback port before restart".to_string();
        set_restart_error(state, detail.clone());
        return Err(detail);
    }
    start_gateway_locked(state).map(|_| ())
}

fn publish_ready_instance(
    state: &SharedHostState,
    data_dir: &Path,
    resources: &GatewayResources,
    instance_id: String,
) -> Result<(), String> {
    let pid = state
        .inner
        .lock()
        .expect("host state mutex poisoned")
        .child
        .as_ref()
        .map(Child::id);
    let record = serde_json::json!({
        "instanceId": instance_id,
        "buildId": resources.build_id,
        "pid": pid,
        "gatewayEntry": resources.gateway_entry,
    });
    let path = data_dir.join("gateway-instance.json");
    let temporary = path.with_extension(format!("json.{}.tmp", std::process::id()));
    fs::write(&temporary, record.to_string())
        .map_err(|error| format!("cannot write Gateway instance record: {error}"))?;
    fs::rename(&temporary, &path)
        .map_err(|error| format!("cannot publish Gateway instance record: {error}"))?;
    let mut host = state.inner.lock().expect("host state mutex poisoned");
    if host.shutting_down || explicit_shutdown_requested(state) {
        return Err("desktop host is shutting down".into());
    }
    host.instance_id = Some(instance_id);
    host.gateway_state = GatewayState::Ready;
    host.detail = None;
    Ok(())
}

fn wait_for_restart_ready(
    state: &SharedHostState,
    data_dir: &Path,
    resources: &GatewayResources,
) -> Result<(), String> {
    for _ in 0..READY_ATTEMPTS {
        if explicit_shutdown_requested(state) {
            return Err("desktop host is shutting down".into());
        }
        let exit_status = state
            .inner
            .lock()
            .expect("host state mutex poisoned")
            .child
            .as_mut()
            .and_then(|child| child.try_wait().ok())
            .flatten();
        if let Some(status) = exit_status {
            return Err(format!("Gateway exited before it became ready ({status})"));
        }
        if let Ok(token) = read_control_token(data_dir) {
            if let Ok(info) = host_info(&token) {
                if compatible_identity(&info, &resources.build_id) {
                    return publish_ready_instance(state, data_dir, resources, info.instance_id);
                }
            }
        }
        thread::sleep(READY_PAUSE);
    }
    Err("Gateway did not become ready after restart".into())
}

fn restart_crashed_gateway(state: &SharedHostState) {
    for attempt in 0..3 {
        thread::sleep(restart_delay(attempt).expect("bounded retry attempt"));
        if explicit_shutdown_requested(state) {
            return;
        }
        let _lifecycle = state
            .lifecycle_lock
            .lock()
            .expect("host lifecycle mutex poisoned");
        let (settings, data_dir, resources) = {
            let host = state.inner.lock().expect("host state mutex poisoned");
            if host.shutting_down
                || explicit_shutdown_requested(state)
                || host.gateway_state == GatewayState::Ready
                || host.ownership == GatewayOwnership::Managed
            {
                return;
            }
            match (
                host.settings.clone(),
                host.data_dir.clone(),
                host.resources.clone(),
            ) {
                (Some(settings), Some(data_dir), Some(resources)) => {
                    (settings, data_dir, resources)
                }
                _ => return,
            }
        };
        match existing_instance_at(&data_dir, &resources.build_id) {
            ExistingInstance::Compatible => {
                set_restart_error(state, unmanaged_gateway_detail());
                return;
            }
            ExistingInstance::Conflict => {
                set_restart_error(
                    state,
                    "port_conflict: a process occupied the Gateway port after the managed Gateway exited".into(),
                );
                return;
            }
            ExistingInstance::Missing => {}
        }
        let mut installed_generation: Option<u64> = None;
        let launched = launch_owned_gateway(&settings, &data_dir, &resources)
            .and_then(|owned| install_owned_gateway(state, owned))
            .and_then(|generation| {
                installed_generation = Some(generation);
                wait_for_restart_ready(state, &data_dir, &resources)
            });
        if launched.is_ok() {
            return;
        }
        if let Some(generation) = installed_generation {
            clear_owned_gateway_if_generation(state, generation);
        }
    }
    set_restart_error(
        state,
        "Gateway crashed repeatedly; automatic restart limit (3) reached".into(),
    );
}

fn clear_owned_gateway_if_generation(state: &SharedHostState, generation: u64) {
    let (child, job) = {
        let mut host = state.inner.lock().expect("host state mutex poisoned");
        if host.launch_generation != generation {
            return;
        }
        host.ownership = GatewayOwnership::None;
        (host.child.take(), host.take_job())
    };
    drop(child);
    drop(job);
}

fn set_restart_error(state: &SharedHostState, detail: String) {
    let mut host = state.inner.lock().expect("host state mutex poisoned");
    if !host.shutting_down {
        host.gateway_state = GatewayState::Error;
        host.detail = Some(detail);
    }
}

pub fn initialize_host(app: &AppHandle, state: &SharedHostState) -> bool {
    let resource_dir = app.path().resource_dir().ok();
    let initialized = {
        let mut host = state.inner.lock().expect("host state mutex poisoned");
        host.initialize(resource_dir)
    };
    let managed_ready = match initialized.and_then(|_| start_gateway_unlocked(state)) {
        Ok(code) => {
            if let Ok(root) = data_dir() {
                let _ = fs::remove_file(root.join("desktop-startup-error.txt"));
            }
            let _ = create_main_window(app, &code);
            true
        }
        Err(detail) => {
            set_restart_error(state, detail.clone());
            if let Ok(root) = data_dir() {
                let _ = fs::write(root.join("desktop-startup-error.txt"), &detail);
            }
            false
        }
    };
    start_monitor(app.clone(), state.clone());
    managed_ready
}

fn start_monitor(app: AppHandle, state: SharedHostState) {
    if state
        .inner
        .lock()
        .expect("host state mutex poisoned")
        .monitor_started
    {
        return;
    }
    state
        .inner
        .lock()
        .expect("host state mutex poisoned")
        .monitor_started = true;
    thread::spawn(move || loop {
        thread::sleep(Duration::from_millis(500));
        if state.explicit_exit_requested.load(Ordering::SeqCst) {
            return;
        }
        let needs_restart = {
            let mut host = state.inner.lock().expect("host state mutex poisoned");
            if host.shutting_down {
                return;
            }
            let crashed = host.gateway_state == GatewayState::Ready && host.crashed();
            if crashed {
                host.gateway_state = GatewayState::Starting;
                host.detail = Some("Gateway exited; attempting a bounded restart.".into());
                host.job_take();
                host.ownership = GatewayOwnership::None;
            }
            crashed
        };
        if needs_restart && !state.explicit_exit_requested.load(Ordering::SeqCst) {
            crate::tray::refresh_status(&app, &state);
            // Networking, readiness polling, and retry delays are all outside
            // the Host mutex; status and the tray remain responsive.
            restart_crashed_gateway(&state);
            crate::tray::refresh_status(&app, &state);
        }
    });
}

pub fn shutdown_host(state: &SharedHostState) {
    let (token, child, job) = state
        .inner
        .lock()
        .expect("host state mutex poisoned")
        .take_shutdown_resources();
    graceful_stop_owned(token, child, job);
}

/// Marks the only user-approved exit path before attempting an immediate,
/// idempotent Job Object shutdown. The marker is lock-free so an unhealthy
/// Gateway restart cannot deadlock the tray's explicit exit action.
pub fn request_explicit_shutdown(state: &SharedHostState) {
    state.explicit_exit_requested.store(true, Ordering::SeqCst);
    let resources = state
        .inner
        .try_lock()
        .ok()
        .map(|mut host| host.take_shutdown_resources());
    if let Some((token, child, job)) = resources {
        graceful_stop_owned(token, child, job);
    }
}

pub fn explicit_shutdown_requested(state: &SharedHostState) -> bool {
    state.explicit_exit_requested.load(Ordering::SeqCst)
}

pub fn synchronize_configured_autostart(state: &SharedHostState) -> Result<(), String> {
    let enabled = state
        .inner
        .lock()
        .expect("host state mutex poisoned")
        .configured_startup_enabled()
        .ok_or_else(|| "desktop settings are not initialized".to_string())?;
    autostart::set_enabled(enabled)
}

#[tauri::command]
pub fn get_host_status(state: State<'_, SharedHostState>) -> HostStatus {
    state
        .inner
        .lock()
        .expect("host state mutex poisoned")
        .status()
}

#[tauri::command]
pub fn start_gateway(app: AppHandle, state: State<'_, SharedHostState>) -> HostStatus {
    let result = start_gateway_unlocked(&state);
    if let Ok(code) = result {
        let _ = create_main_window(&app, &code);
        if synchronize_configured_autostart(&state).is_ok() {
            let _ = migration::retire_legacy_autostarts_after_managed_start(&state);
        }
    }
    let status = state
        .inner
        .lock()
        .expect("host state mutex poisoned")
        .status();
    crate::tray::refresh_status(&app, &state);
    status
}

#[tauri::command]
pub fn set_startup_enabled(
    enabled: bool,
    state: State<'_, SharedHostState>,
) -> Result<HostStatus, String> {
    autostart::set_enabled(enabled)?;

    let mut host = state.inner.lock().expect("host state mutex poisoned");
    host.set_startup_enabled(enabled)?;
    let status = host.status();
    drop(host);

    // A later successful settings change can complete a migration that was
    // deferred because the initial Run registration failed.
    let _ = migration::retire_legacy_autostarts_after_managed_start(&state);
    Ok(status)
}

#[tauri::command]
pub fn restart_gateway(
    app: AppHandle,
    state: State<'_, SharedHostState>,
) -> Result<HostStatus, String> {
    restart_gateway_unlocked(&state)?;
    let status = state
        .inner
        .lock()
        .expect("host state mutex poisoned")
        .status();
    crate::tray::refresh_status(&app, &state);
    Ok(status)
}

#[tauri::command]
pub fn create_pairing_code(state: State<'_, SharedHostState>) -> Result<PairingCode, String> {
    let token = state
        .inner
        .lock()
        .expect("host state mutex poisoned")
        .control_token()?;
    request_json("POST", "/api/v1/admin/pairing", &token, Some("{}"))
}

#[tauri::command]
pub fn list_devices(state: State<'_, SharedHostState>) -> Result<Vec<Device>, String> {
    let token = state
        .inner
        .lock()
        .expect("host state mutex poisoned")
        .control_token()?;
    request_json("GET", "/api/v1/devices", &token, None)
}

#[tauri::command]
pub fn revoke_device(
    device_id: String,
    state: State<'_, SharedHostState>,
) -> Result<RevokeDeviceResult, String> {
    let device_id = uuid::Uuid::parse_str(&device_id)
        .map_err(|_| "device id is invalid".to_string())?
        .to_string();
    let token = state
        .inner
        .lock()
        .expect("host state mutex poisoned")
        .control_token()?;
    let path = format!("/api/v1/devices/{device_id}");
    let body = serde_json::json!({ "commandId": uuid::Uuid::new_v4().to_string() }).to_string();
    request_json("DELETE", &path, &token, Some(&body))
}

#[tauri::command]
pub fn get_desktop_settings(
    state: State<'_, SharedHostState>,
) -> Result<DesktopSettingsDto, String> {
    state
        .inner
        .lock()
        .expect("host state mutex poisoned")
        .desktop_settings()
}

#[tauri::command]
pub fn update_desktop_settings_command(
    update: DesktopSettingsUpdate,
    state: State<'_, SharedHostState>,
) -> Result<DesktopSettingsDto, String> {
    state
        .inner
        .lock()
        .expect("host state mutex poisoned")
        .update_desktop_settings(update)
}

/// Opens only the fixed per-user Gateway log directory with Explorer. No
/// renderer-provided path, URL, command, or shell is accepted.
#[tauri::command]
pub fn open_logs(state: State<'_, SharedHostState>) -> Result<(), String> {
    let directory = {
        let host = state.inner.lock().expect("host state mutex poisoned");
        diagnostics::log_dir(host.data_dir()?)
    };
    fs::create_dir_all(&directory)
        .map_err(|error| format!("cannot create Gateway log directory: {error}"))?;
    Command::new("explorer.exe")
        .arg(&directory)
        .spawn()
        .map_err(|error| format!("cannot open Gateway logs in Explorer: {error}"))?;
    Ok(())
}

fn validated_external_web_url(value: &str) -> Result<String, String> {
    if value.len() > 4_096 {
        return Err("external URL is too long".to_string());
    }
    let parsed = url::Url::parse(value).map_err(|_| "external URL is invalid".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("only HTTP and HTTPS links may be opened".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("external URL credentials are not allowed".to_string());
    }
    Ok(parsed.to_string())
}

/// Opens a Markdown web link in the user's default browser while keeping the
/// trusted loopback WebView on the current Fangcun task.
#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
    let url = validated_external_web_url(&url)?;
    #[cfg(windows)]
    {
        Command::new("rundll32.exe")
            .arg("url.dll,FileProtocolHandler")
            .arg(url)
            .spawn()
            .map_err(|error| format!("cannot open the default browser: {error}"))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = url;
        Err("external browser opening is supported only on Windows".to_string())
    }
}

/// Creates a fixed, allow-listed diagnostics ZIP. This command has no input so
/// it cannot be used to read arbitrary local files.
#[tauri::command]
pub fn export_diagnostics(state: State<'_, SharedHostState>) -> Result<DiagnosticExport, String> {
    let (data_dir, settings, status, resource_summary) = {
        let host = state.inner.lock().expect("host state mutex poisoned");
        let resource_summary = host.resources.as_ref().map_or_else(
            || "Fangcun packaged resources are unavailable.\n".to_string(),
            |resources| {
                format!(
                    "Fangcun {}\nGateway resources: node={}, gateway={}, web={}\n",
                    env!("CARGO_PKG_VERSION"),
                    resources.node_path.is_file(),
                    resources.gateway_entry.is_file(),
                    resources.web_root.is_dir(),
                )
            },
        );
        (
            host.data_dir()?.clone(),
            host.desktop_settings()?,
            host.status(),
            resource_summary,
        )
    };
    let path = diagnostics::export_diagnostics(&data_dir, &settings, &status, &resource_summary)?;
    Ok(DiagnosticExport {
        path: path.to_string_lossy().into_owned(),
    })
}

#[derive(Clone, Debug, Serialize)]
pub struct DiagnosticExport {
    pub path: String,
}

/// The recovery protocol can read only this short, redacted explanation; it
/// cannot acquire the loopback main-window capability or the control token.
#[tauri::command]
pub fn get_recovery_status(state: State<'_, SharedHostState>) -> RecoveryStatus {
    let detail = state
        .inner
        .lock()
        .expect("host state mutex poisoned")
        .status()
        .detail
        .unwrap_or_else(|| "Gateway has not completed its protected startup check.".into());
    RecoveryStatus {
        summary: diagnostics::safe_error_summary(&detail),
    }
}

/// Receives only a fixed event enum and short opaque identifiers from the
/// desktop Web renderer. Text is selected by the Host, not supplied by the
/// renderer, and duplicates are bounded by thread + turn + event type.
#[tauri::command]
pub fn notify_task_event(
    event: TaskNotificationEvent,
    thread_id: String,
    turn_id: String,
    app: AppHandle,
    state: State<'_, SharedHostState>,
) -> Result<bool, String> {
    if !valid_event_identifier(&thread_id) || !valid_event_identifier(&turn_id) {
        return Err("notification identifiers are invalid".into());
    }
    let enabled = state
        .inner
        .lock()
        .expect("host state mutex poisoned")
        .settings()?
        .notifications_enabled;
    if !enabled {
        return Ok(false);
    }
    if !state
        .notification_deduper
        .lock()
        .expect("notification deduper mutex poisoned")
        .first_for(event, &thread_id, &turn_id)
    {
        return Ok(false);
    }
    let (title, body) = event.copy();
    Ok(app
        .notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .is_ok())
}

pub fn restart_delay(attempt: usize) -> Option<Duration> {
    [1_u64, 2, 5].get(attempt).copied().map(Duration::from_secs)
}

fn compatible_identity(info: &HostInfo, expected_build_id: &str) -> bool {
    info.protocol == GATEWAY_PROTOCOL
        && info.build_id == expected_build_id
        && !info.instance_id.is_empty()
}

fn unmanaged_gateway_detail() -> String {
    "unmanaged_gateway: a compatible Gateway is already listening. Fangcun will not silently adopt or stop a process it does not own; stop it explicitly, then restart Fangcun.".into()
}

fn port_accepts_connections() -> bool {
    TcpStream::connect_timeout(
        &"127.0.0.1:43127".parse().expect("fixed address"),
        Duration::from_millis(250),
    )
    .is_ok()
}

fn host_info(token: &str) -> Result<HostInfo, String> {
    request_json("GET", "/api/v1/host-info", token, None)
}
fn bootstrap(token: &str) -> Result<Bootstrap, String> {
    request_json("POST", "/api/v1/admin/desktop/bootstrap", token, Some("{}"))
}

fn request_json<T: for<'de> Deserialize<'de>>(
    method: &str,
    path: &str,
    token: &str,
    body: Option<&str>,
) -> Result<T, String> {
    let mut stream = TcpStream::connect_timeout(
        &"127.0.0.1:43127".parse().expect("fixed address"),
        Duration::from_secs(2),
    )
    .map_err(|error| format!("Gateway is unavailable: {error}"))?;
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .map_err(|error| format!("cannot set Gateway read timeout: {error}"))?;
    let body = body.unwrap_or("");
    let request = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:43127\r\nAuthorization: Bearer {token}\r\nConnection: keep-alive\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len());
    stream
        .write_all(request.as_bytes())
        .map_err(|error| format!("cannot call protected Gateway endpoint: {error}"))?;
    let (status, response_body) = read_http_response(&mut stream)?;
    if status != 200 {
        return Err("Gateway rejected the protected host request".into());
    }
    serde_json::from_slice::<Envelope<T>>(&response_body)
        .map(|envelope| envelope.data)
        .map_err(|_| "Gateway returned an invalid protected response".into())
}

const MAX_HTTP_HEADER_BYTES: usize = 32 * 1024;

fn read_http_response<R: Read>(reader: &mut R) -> Result<(u16, Vec<u8>), String> {
    let mut bytes = Vec::with_capacity(2048);
    let mut chunk = [0_u8; 2048];
    let header_end = loop {
        if let Some(position) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
            break position + 4;
        }
        if bytes.len() >= MAX_HTTP_HEADER_BYTES {
            return Err("Gateway returned HTTP headers that are too large".into());
        }
        let count = reader
            .read(&mut chunk)
            .map_err(|error| format!("cannot read protected Gateway endpoint: {error}"))?;
        if count == 0 {
            return Err("Gateway closed the protected response before headers completed".into());
        }
        bytes.extend_from_slice(&chunk[..count]);
    };
    let header = std::str::from_utf8(&bytes[..header_end - 4])
        .map_err(|_| "Gateway returned invalid HTTP headers".to_string())?;
    let mut lines = header.split("\r\n");
    let status = lines
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| "Gateway returned an invalid HTTP status line".to_string())?;
    let content_length = lines
        .filter_map(|line| line.split_once(':'))
        .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, value)| value.trim().parse::<usize>().ok())
        .ok_or_else(|| "Gateway response is missing a valid Content-Length".to_string())?;
    let target_len = header_end
        .checked_add(content_length)
        .ok_or_else(|| "Gateway response length is invalid".to_string())?;
    while bytes.len() < target_len {
        let remaining = target_len - bytes.len();
        let read_limit = remaining.min(chunk.len());
        let count = reader
            .read(&mut chunk[..read_limit])
            .map_err(|error| format!("cannot read protected Gateway endpoint: {error}"))?;
        if count == 0 {
            return Err(
                "Gateway closed the protected response before Content-Length bytes arrived".into(),
            );
        }
        bytes.extend_from_slice(&chunk[..count]);
    }
    Ok((status, bytes[header_end..target_len].to_vec()))
}

fn repository_root() -> Result<PathBuf, String> {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(3)
        .map(Path::to_path_buf)
        .ok_or_else(|| "cannot locate the development repository root".into())
}

fn env_overrides() -> ResourceOverrides {
    if !allow_dev_resource_fallback() {
        return ResourceOverrides::default();
    }
    ResourceOverrides {
        node_path: env::var_os("FANGCUN_DESKTOP_NODE_PATH").map(PathBuf::from),
        gateway_entry: env::var_os("FANGCUN_DESKTOP_GATEWAY_ENTRY").map(PathBuf::from),
        web_root: env::var_os("FANGCUN_DESKTOP_WEB_ROOT").map(PathBuf::from),
    }
}

fn allow_dev_resource_fallback() -> bool {
    cfg!(debug_assertions)
        || env::var("FANGCUN_DESKTOP_ALLOW_DEV_OVERRIDES").as_deref() == Ok("1")
}

#[derive(Default)]
struct ResourceOverrides {
    node_path: Option<PathBuf>,
    gateway_entry: Option<PathBuf>,
    web_root: Option<PathBuf>,
}

fn resolve_resources(
    resource_dir: Option<&Path>,
    repo_root: &Path,
    overrides: &ResourceOverrides,
    allow_dev_fallback: bool,
) -> Result<GatewayResources, String> {
    let bundled = resource_dir
        .into_iter()
        .flat_map(|root| [root.join("node\\node.exe"), root.join("node.exe")])
        .collect::<Vec<_>>();
    let node_path = overrides
        .node_path
        .clone()
        .or_else(|| first_existing(&bundled))
        .or_else(|| {
            allow_dev_fallback
                .then(|| {
                    first_existing(&[repo_root.join("node\\node.exe"), repo_root.join("node.exe")])
                })
                .flatten()
        })
        .or_else(|| allow_dev_fallback.then(node_on_path).flatten())
        .ok_or_else(|| "Gateway Node runtime was not found in bundled resources".to_string())?;
    let gateway_entry = overrides
        .gateway_entry
        .clone()
        .or_else(|| {
            resource_dir.and_then(|root| {
                first_existing(&[
                    root.join("gateway\\dist\\index.js"),
                    root.join("gateway\\index.js"),
                ])
            })
        })
        .or_else(|| {
            allow_dev_fallback
                .then(|| first_existing(&[repo_root.join("apps\\gateway\\dist\\index.js")]))
                .flatten()
        })
        .ok_or_else(|| "Gateway entrypoint was not found".to_string())?;
    let web_root = overrides
        .web_root
        .clone()
        .or_else(|| {
            resource_dir
                .and_then(|root| first_directory(&[root.join("web"), root.join("web\\dist")]))
        })
        .or_else(|| {
            allow_dev_fallback
                .then(|| first_directory(&[repo_root.join("apps\\web\\dist")]))
                .flatten()
        })
        .ok_or_else(|| "Web dist resources were not found".to_string())?;
    Ok(GatewayResources {
        node_path,
        gateway_entry,
        web_root,
        build_id: env!("CARGO_PKG_VERSION").into(),
    })
}

fn first_existing(candidates: &[PathBuf]) -> Option<PathBuf> {
    candidates
        .iter()
        .find(|candidate| candidate.is_file())
        .cloned()
}
fn first_directory(candidates: &[PathBuf]) -> Option<PathBuf> {
    candidates
        .iter()
        .find(|candidate| candidate.is_dir())
        .cloned()
}
fn node_on_path() -> Option<PathBuf> {
    env::var_os("PATH")?
        .to_string_lossy()
        .split(';')
        .map(PathBuf::from)
        .map(|dir| dir.join("node.exe"))
        .find(|path| path.is_file())
}
fn codex_is_available(settings: &DesktopSettings) -> bool {
    if settings.codex_path != "codex" {
        return Path::new(&settings.codex_path).is_file();
    }
    let executable_names: &[&str] = if cfg!(windows) {
        &["codex.exe", "codex.cmd", "codex"]
    } else {
        &["codex"]
    };
    env::var_os("PATH").is_some_and(|value| {
        value
            .to_string_lossy()
            .split(if cfg!(windows) { ';' } else { ':' })
            .map(Path::new)
            .any(|dir| {
                executable_names
                    .iter()
                    .map(|name| dir.join(name))
                    .any(|path| path.is_file())
            })
    })
}

#[cfg(windows)]
struct JobObject(*mut std::ffi::c_void);
#[cfg(windows)]
unsafe impl Send for JobObject {}
#[cfg(windows)]
impl JobObject {
    fn new() -> Result<Self, String> {
        let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if handle.is_null() {
            return Err(last_error("CreateJobObjectW"));
        }
        let job = Self(handle);
        let mut info = JobObjectExtendedLimitInformation::default();
        info.basic_limit_information.limit_flags = 0x0000_2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        let ok = unsafe {
            SetInformationJobObject(
                job.0,
                9,
                &info as *const _ as *const _,
                std::mem::size_of_val(&info) as u32,
            )
        };
        if ok == 0 {
            return Err(last_error("SetInformationJobObject"));
        }
        Ok(job)
    }
    fn assign(&self, child: &Child) -> Result<(), String> {
        use std::os::windows::io::AsRawHandle;
        let ok = unsafe { AssignProcessToJobObject(self.0, child.as_raw_handle() as *mut _) };
        if ok == 0 {
            return Err(last_error("AssignProcessToJobObject"));
        }
        Ok(())
    }
}
#[cfg(windows)]
impl Drop for JobObject {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}
#[cfg(windows)]
fn last_error(operation: &str) -> String {
    format!("{operation} failed with Windows error {}", unsafe {
        GetLastError()
    })
}
#[cfg(windows)]
#[repr(C)]
#[derive(Default)]
struct IoCounters {
    read_operation_count: u64,
    write_operation_count: u64,
    other_operation_count: u64,
    read_transfer_count: u64,
    write_transfer_count: u64,
    other_transfer_count: u64,
}
#[cfg(windows)]
#[repr(C)]
#[derive(Default)]
struct JobObjectBasicLimitInformation {
    per_process_user_time_limit: i64,
    per_job_user_time_limit: i64,
    limit_flags: u32,
    minimum_working_set_size: usize,
    maximum_working_set_size: usize,
    active_process_limit: u32,
    affinity: usize,
    priority_class: u32,
    scheduling_class: u32,
}
#[cfg(windows)]
#[repr(C)]
#[derive(Default)]
struct JobObjectExtendedLimitInformation {
    basic_limit_information: JobObjectBasicLimitInformation,
    io_info: IoCounters,
    process_memory_limit: usize,
    job_memory_limit: usize,
    peak_process_memory_used: usize,
    peak_job_memory_used: usize,
}
#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn CreateJobObjectW(
        attributes: *const std::ffi::c_void,
        name: *const u16,
    ) -> *mut std::ffi::c_void;
    fn SetInformationJobObject(
        job: *mut std::ffi::c_void,
        class: u32,
        info: *const std::ffi::c_void,
        length: u32,
    ) -> i32;
    fn AssignProcessToJobObject(job: *mut std::ffi::c_void, process: *mut std::ffi::c_void) -> i32;
    fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
    fn GetLastError() -> u32;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identity_requires_protocol_build_and_instance() {
        let info = HostInfo {
            protocol: "gateway.v1".into(),
            build_id: "a".into(),
            instance_id: "id".into(),
        };
        assert!(compatible_identity(&info, "a"));
        assert!(!compatible_identity(&info, "b"));
        assert!(!compatible_identity(
            &HostInfo {
                instance_id: String::new(),
                ..info
            },
            "a"
        ));
    }

    #[test]
    fn compatible_external_gateway_is_never_treated_as_host_owned() {
        let mut host = HostState::default();
        assert_eq!(host.ownership, GatewayOwnership::None);
        host.gateway_state = GatewayState::Error;
        host.detail = Some(unmanaged_gateway_detail());
        assert!(host
            .detail
            .as_deref()
            .unwrap()
            .starts_with("unmanaged_gateway:"));
        assert_eq!(host.gateway_state, GatewayState::Error);
        assert_eq!(host.ownership, GatewayOwnership::None);
    }

    #[test]
    fn legacy_migration_requires_current_managed_ownership() {
        let root = env::temp_dir().join(format!(
            "fangcun-migration-gate-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&root).unwrap();
        let mut host = HostState::default();
        host.data_dir = Some(root.clone());
        host.settings = Some(DesktopSettings::defaults(root.clone()));

        assert!(!host.legacy_autostart_migration_needed().unwrap());
        host.ownership = GatewayOwnership::Managed;
        assert!(host.legacy_autostart_migration_needed().unwrap());
        host.settings
            .as_mut()
            .unwrap()
            .legacy_autostart_migration_completed = true;
        assert!(!host.legacy_autostart_migration_needed().unwrap());

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn explicit_exit_marker_does_not_wait_for_host_mutex() {
        let state: SharedHostState = Arc::new(SharedHostStateInner::default());
        let guard = state.inner.lock().unwrap();
        request_explicit_shutdown(&state);
        assert!(explicit_shutdown_requested(&state));
        drop(guard);
    }

    #[test]
    fn restart_schedule_is_bounded() {
        assert_eq!(restart_delay(0), Some(Duration::from_secs(1)));
        assert_eq!(restart_delay(1), Some(Duration::from_secs(2)));
        assert_eq!(restart_delay(2), Some(Duration::from_secs(5)));
        assert_eq!(restart_delay(3), None);
    }

    #[test]
    fn resolver_prefers_bundled_resources() {
        let root = env::temp_dir().join(format!("fangcun-resources-{}", std::process::id()));
        let bundled = root.join("bundle");
        let repo = root.join("repo");
        fs::create_dir_all(bundled.join("node")).unwrap();
        fs::create_dir_all(bundled.join("gateway\\dist")).unwrap();
        fs::create_dir_all(bundled.join("web")).unwrap();
        fs::write(bundled.join("node\\node.exe"), []).unwrap();
        fs::write(bundled.join("gateway\\dist\\index.js"), []).unwrap();
        let resources =
            resolve_resources(Some(&bundled), &repo, &ResourceOverrides::default(), false).unwrap();
        assert_eq!(resources.node_path, bundled.join("node\\node.exe"));
        assert_eq!(
            resources.gateway_entry,
            bundled.join("gateway\\dist\\index.js")
        );
        assert_eq!(resources.web_root, bundled.join("web"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn release_resource_resolution_never_uses_repository_fallback() {
        let root = env::temp_dir().join(format!(
            "fangcun-release-resources-{}",
            std::process::id()
        ));
        let repo = root.join("repo");
        fs::create_dir_all(repo.join("node")).unwrap();
        fs::create_dir_all(repo.join("apps\\gateway\\dist")).unwrap();
        fs::create_dir_all(repo.join("apps\\web\\dist")).unwrap();
        fs::write(repo.join("node\\node.exe"), []).unwrap();
        fs::write(repo.join("apps\\gateway\\dist\\index.js"), []).unwrap();
        let result = resolve_resources(None, &repo, &ResourceOverrides::default(), false);
        assert!(result.is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reads_exact_content_length_without_waiting_for_connection_close() {
        let response = b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\nConnection: keep-alive\r\n\r\n{\"data\":42}next";
        let (status, body) = read_http_response(&mut std::io::Cursor::new(response)).unwrap();
        assert_eq!(status, 200);
        assert_eq!(body, br#"{"data":42}"#);
    }

    #[test]
    fn rejects_http_response_without_content_length() {
        let response = b"HTTP/1.1 200 OK\r\nConnection: keep-alive\r\n\r\n{}";
        assert!(read_http_response(&mut std::io::Cursor::new(response)).is_err());
    }

    #[test]
    fn external_browser_urls_accept_only_http_without_embedded_credentials() {
        assert_eq!(
            validated_external_web_url("https://support.apple.com/zh-cn/111830").unwrap(),
            "https://support.apple.com/zh-cn/111830"
        );
        assert!(validated_external_web_url("file:///C:/private.txt").is_err());
        assert!(validated_external_web_url("javascript:alert(1)").is_err());
        assert!(validated_external_web_url("https://user:secret@example.com/").is_err());
    }
}
