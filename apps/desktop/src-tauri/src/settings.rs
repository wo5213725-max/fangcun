use std::{
    collections::BTreeMap,
    env,
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    process,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};

use crate::window::GATEWAY_ORIGIN;

pub const GATEWAY_PORT: u16 = 43_127;
pub const DEFAULT_CODEX_COMMAND: &str = "codex";
pub const DATA_DIRECTORY_NAME: &str = "Fangcun";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettings {
    pub schema_version: u32,
    pub gateway_port: u16,
    pub close_behavior: CloseBehavior,
    pub startup_enabled: bool,
    pub legacy_autostart_migration_completed: bool,
    pub notifications_enabled: bool,
    pub public_origin: Option<String>,
    pub lan_origin: Option<String>,
    pub workspace_root: PathBuf,
    pub codex_path: String,
}

/// The deliberately small renderer-facing settings shape. It contains only
/// user-editable desktop configuration, never the data directory, control
/// token, gateway process details, or any authentication material.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettingsDto {
    pub startup_enabled: bool,
    pub notifications_enabled: bool,
    pub public_origin: Option<String>,
    pub lan_origin: Option<String>,
    pub workspace_root: PathBuf,
    pub codex_path: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettingsUpdate {
    pub notifications_enabled: bool,
    pub public_origin: Option<String>,
    pub lan_origin: Option<String>,
    pub workspace_root: PathBuf,
    pub codex_path: String,
}

impl From<&DesktopSettings> for DesktopSettingsDto {
    fn from(settings: &DesktopSettings) -> Self {
        Self {
            startup_enabled: settings.startup_enabled,
            notifications_enabled: settings.notifications_enabled,
            public_origin: settings.public_origin.clone(),
            lan_origin: settings.lan_origin.clone(),
            workspace_root: settings.workspace_root.clone(),
            codex_path: settings.codex_path.clone(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CloseBehavior {
    HideToTray,
}

impl DesktopSettings {
    pub fn defaults(home_dir: PathBuf) -> Self {
        Self {
            schema_version: 1,
            gateway_port: GATEWAY_PORT,
            close_behavior: CloseBehavior::HideToTray,
            startup_enabled: true,
            legacy_autostart_migration_completed: false,
            notifications_enabled: true,
            public_origin: None,
            lan_origin: None,
            workspace_root: home_dir,
            codex_path: DEFAULT_CODEX_COMMAND.into(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct StoredSettings {
    startup_enabled: Option<bool>,
    legacy_autostart_migration_completed: Option<bool>,
    notifications_enabled: Option<bool>,
    public_origin: Option<String>,
    lan_origin: Option<String>,
    workspace_root: Option<PathBuf>,
    codex_path: Option<String>,
}

pub fn data_dir() -> Result<PathBuf, String> {
    if let Some(path) = packaged_sibling_data_dir(env::current_exe().ok().as_deref()) {
        return Ok(path);
    }
    let base = env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .or_else(|| {
            env::var_os("USERPROFILE").map(|home| PathBuf::from(home).join("AppData\\Local"))
        })
        .ok_or_else(|| {
            "LOCALAPPDATA is unavailable; cannot select the desktop data directory".to_string()
        })?;
    Ok(base.join(DATA_DIRECTORY_NAME))
}

/// A Codex-hosted copy can be launched from the package cache at
/// `...\\Packages\\<package>\\LocalCache\\Local\\Fangcun`. In that case
/// The ordinary `%LOCALAPPDATA%` spelling resolves differently when launched
/// by packaged Codex and by Explorer. Reuse the physical sibling only when it is already a
/// complete Desktop/Gateway store. Ordinary NSIS installs retain the standard
/// `%LOCALAPPDATA%\\Fangcun` location.
fn packaged_sibling_data_dir(executable: Option<&Path>) -> Option<PathBuf> {
    let install_dir = executable?.parent()?;
    if !path_name_is(install_dir, "Fangcun") {
        return None;
    }
    let local_dir = install_dir.parent()?;
    let local_cache_dir = local_dir.parent()?;
    let package_dir = local_cache_dir.parent()?;
    if !path_name_is(local_dir, "Local")
        || !path_name_is(local_cache_dir, "LocalCache")
        || !path_name_is(package_dir.parent()?, "Packages")
    {
        return None;
    }
    let data_dir = local_dir.join(DATA_DIRECTORY_NAME);
    (data_dir.join("desktop.json").is_file() && data_dir.join("control-token.txt").is_file())
        .then_some(data_dir)
}

fn path_name_is(path: &Path, expected: &str) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case(expected))
}

pub fn user_home_dir() -> Result<PathBuf, String> {
    env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| {
            "USERPROFILE is unavailable; cannot choose the default workspace".to_string()
        })
}

pub fn load_or_create(data_dir: &Path, home_dir: PathBuf) -> Result<DesktopSettings, String> {
    fs::create_dir_all(data_dir)
        .map_err(|error| format!("cannot create desktop data directory: {error}"))?;
    let path = data_dir.join("desktop.json");
    let defaults = DesktopSettings::defaults(home_dir);
    let stored = match fs::read_to_string(&path) {
        Ok(text) => match serde_json::from_str::<StoredSettings>(&text) {
            Ok(parsed) => parsed,
            Err(_) => {
                let suffix = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|duration| duration.as_nanos())
                    .unwrap_or_default();
                let backup = data_dir.join(format!("desktop.json.corrupt-{suffix}"));
                let _ = fs::rename(&path, &backup);
                StoredSettings::default()
            }
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => StoredSettings::default(),
        Err(error) => return Err(format!("cannot read desktop settings: {error}")),
    };
    let workspace_root = stored
        .workspace_root
        .filter(|path| workspace_is_writable(path))
        .unwrap_or_else(|| defaults.workspace_root.clone());
    if !workspace_is_writable(&workspace_root) {
        return Err("the default workspace is not an existing writable directory".into());
    }
    let codex_path = stored
        .codex_path
        .filter(|path| valid_codex_path(path))
        .unwrap_or_else(|| DEFAULT_CODEX_COMMAND.into());
    let settings = DesktopSettings {
        schema_version: 1,
        gateway_port: GATEWAY_PORT,
        close_behavior: CloseBehavior::HideToTray,
        startup_enabled: stored.startup_enabled.unwrap_or(defaults.startup_enabled),
        legacy_autostart_migration_completed: stored
            .legacy_autostart_migration_completed
            .unwrap_or(defaults.legacy_autostart_migration_completed),
        notifications_enabled: stored
            .notifications_enabled
            .unwrap_or(defaults.notifications_enabled),
        public_origin: stored
            .public_origin
            .and_then(|value| valid_public_origin(&value)),
        lan_origin: stored.lan_origin.and_then(|value| valid_lan_origin(&value)),
        workspace_root,
        codex_path,
    };
    // Rewriting commits a migration, fixes malformed files, and pins the V1 port.
    atomic_write_json(&path, &settings)?;
    Ok(settings)
}

fn workspace_is_writable(path: &Path) -> bool {
    if !path.is_absolute() || !path.is_dir() {
        return false;
    }
    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    let probe = path.join(format!(
        ".fangcun-write-check-{}-{suffix}",
        process::id()
    ));
    match OpenOptions::new().write(true).create_new(true).open(&probe) {
        Ok(_) => fs::remove_file(probe).is_ok(),
        Err(_) => false,
    }
}

fn valid_codex_path(value: &str) -> bool {
    if value == DEFAULT_CODEX_COMMAND {
        return true;
    }
    let path = Path::new(value);
    let executable_extension = path
        .extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| matches!(value.to_ascii_lowercase().as_str(), "exe" | "cmd" | "bat"));
    path.is_absolute() && path.is_file() && executable_extension
}

/// Applies the only P3 settings that affect the managed Gateway launch
/// contract. Paths are validated by the Host before they are persisted.
pub fn update_desktop_settings(
    settings: &mut DesktopSettings,
    data_dir: &Path,
    update: DesktopSettingsUpdate,
) -> Result<DesktopSettingsDto, String> {
    let public_origin = update
        .public_origin
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| {
            valid_public_origin(value).ok_or_else(|| {
                "publicOrigin must be a single HTTPS origin without a path, query, or fragment"
                    .to_string()
            })
        })
        .transpose()?;
    let lan_origin = update
        .lan_origin
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| {
            valid_lan_origin(value).ok_or_else(|| {
                "lanOrigin must be http:// followed by a private IPv4 address and port 43127"
                    .to_string()
            })
        })
        .transpose()?;
    if !workspace_is_writable(&update.workspace_root) {
        return Err("workspaceRoot must be an existing writable absolute directory".into());
    }
    if !valid_codex_path(&update.codex_path) {
        return Err("codexPath must be 'codex' or an existing absolute executable path".into());
    }
    settings.public_origin = public_origin;
    settings.lan_origin = lan_origin;
    settings.notifications_enabled = update.notifications_enabled;
    settings.workspace_root = update.workspace_root;
    settings.codex_path = update.codex_path;
    atomic_write_json(&data_dir.join("desktop.json"), settings)?;
    Ok(DesktopSettingsDto::from(&*settings))
}

static TEMP_SETTINGS_SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub fn atomic_write_json(path: &Path, settings: &DesktopSettings) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "desktop settings path has no parent directory".to_string())?;
    let text = serde_json::to_string_pretty(settings)
        .map_err(|error| format!("cannot encode desktop settings: {error}"))?;
    let sequence = TEMP_SETTINGS_SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let temp = parent.join(format!(".desktop.json.{}.{sequence}.tmp", process::id()));
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .map_err(|error| format!("cannot create temporary desktop settings: {error}"))?;
        file.write_all(text.as_bytes())
            .and_then(|_| file.write_all(b"\n"))
            .and_then(|_| file.sync_all())
            .map_err(|error| format!("cannot write desktop settings: {error}"))?;
        fs::rename(&temp, path)
            .map_err(|error| format!("cannot atomically replace desktop settings: {error}"))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GatewayPaths {
    pub data_dir: PathBuf,
    pub web_root: PathBuf,
    pub build_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GatewayEnvironment {
    pub variables: BTreeMap<String, String>,
}

impl GatewayEnvironment {
    pub fn get(&self, key: &str) -> Option<&str> {
        self.variables.get(key).map(String::as_str)
    }
}

/// Converts validated settings to the complete process environment without
/// passing the local control token through command-line arguments or the UI.
pub fn gateway_environment(settings: &DesktopSettings, paths: &GatewayPaths) -> GatewayEnvironment {
    let mut variables = BTreeMap::from([
        (
            "FANGCUN_DATA_DIR".into(),
            paths.data_dir.to_string_lossy().into_owned(),
        ),
        (
            "FANGCUN_WEB_ROOT".into(),
            paths.web_root.to_string_lossy().into_owned(),
        ),
        (
            "FANGCUN_WORKSPACE_ROOT".into(),
            settings.workspace_root.to_string_lossy().into_owned(),
        ),
        ("FANGCUN_PORT".into(), GATEWAY_PORT.to_string()),
        ("FANGCUN_BUILD_ID".into(), paths.build_id.clone()),
    ]);
    let mut origins = vec![GATEWAY_ORIGIN.to_string()];
    if let Some(public_origin) = settings
        .public_origin
        .as_deref()
        .and_then(valid_public_origin)
    {
        origins.push(public_origin);
    }
    if let Some(lan_origin) = settings.lan_origin.as_deref().and_then(valid_lan_origin) {
        variables.insert("FANGCUN_LAN_ORIGIN".into(), lan_origin);
    }
    variables.insert("FANGCUN_ALLOWED_ORIGINS".into(), origins.join(","));
    if settings.codex_path != DEFAULT_CODEX_COMMAND && Path::new(&settings.codex_path).is_absolute()
    {
        variables.insert(
            "FANGCUN_CODEX_PATH".into(),
            settings.codex_path.clone(),
        );
    }
    GatewayEnvironment { variables }
}

pub fn valid_public_origin(value: &str) -> Option<String> {
    let url = url::Url::parse(value).ok()?;
    (url.scheme() == "https"
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none())
    .then(|| url.origin().ascii_serialization())
}

pub fn valid_lan_origin(value: &str) -> Option<String> {
    let url = url::Url::parse(value).ok()?;
    let host = url.host_str()?.parse::<std::net::Ipv4Addr>().ok()?;
    let octets = host.octets();
    let private = octets[0] == 10
        || (octets[0] == 172 && (16..=31).contains(&octets[1]))
        || (octets[0] == 192 && octets[1] == 168);
    (url.scheme() == "http"
        && private
        && url.port() == Some(GATEWAY_PORT)
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none()
        && url.username().is_empty()
        && url.password().is_none())
    .then(|| url.origin().ascii_serialization())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reuses_complete_package_cache_sibling_data() {
        let directory =
            env::temp_dir().join(format!("fangcun-packaged-data-{}", process::id()));
        let executable = directory
            .join("Packages")
            .join("OpenAI.Codex_test")
            .join("LocalCache")
            .join("Local")
            .join("Fangcun")
            .join("fangcun-desktop.exe");
        let data_dir = executable
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join(DATA_DIRECTORY_NAME);
        fs::create_dir_all(executable.parent().unwrap()).unwrap();
        fs::create_dir_all(&data_dir).unwrap();

        assert_eq!(packaged_sibling_data_dir(Some(&executable)), None);
        fs::write(data_dir.join("desktop.json"), "{}").unwrap();
        assert_eq!(packaged_sibling_data_dir(Some(&executable)), None);
        fs::write(data_dir.join("control-token.txt"), "test-token").unwrap();
        assert_eq!(packaged_sibling_data_dir(Some(&executable)), Some(data_dir));

        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn does_not_select_siblings_for_an_ordinary_install_path() {
        let executable = PathBuf::from(
            r"C:\\Users\\demo\\AppData\\Local\\Fangcun\\fangcun-desktop.exe",
        );
        assert_eq!(packaged_sibling_data_dir(Some(&executable)), None);
    }

    fn paths() -> GatewayPaths {
        GatewayPaths {
            data_dir: PathBuf::from(r"C:\\Users\\demo\\AppData\\Local\\Fangcun"),
            web_root: PathBuf::from(r"C:\\Program Files\\Fangcun\\resources\\web"),
            build_id: "desktop-p1-test".into(),
        }
    }

    #[test]
    fn default_settings_produce_the_gateway_contract() {
        let settings = DesktopSettings::defaults(PathBuf::from(r"C:\\Users\\demo"));
        let environment = gateway_environment(&settings, &paths());
        assert_eq!(environment.get("FANGCUN_PORT"), Some("43127"));
        assert_eq!(environment.get("FANGCUN_CODEX_PATH"), None);
        assert_eq!(
            environment.get("FANGCUN_BUILD_ID"),
            Some("desktop-p1-test")
        );
    }

    #[test]
    fn adds_only_a_valid_https_public_origin_and_an_absolute_codex_path() {
        let mut settings = DesktopSettings::defaults(PathBuf::from(r"D:\\Workspaces\\relay"));
        settings.public_origin = Some("https://relay.example.test".into());
        settings.lan_origin = Some("http://192.168.1.2:43127".into());
        settings.codex_path = r"C:\\Tools\\codex.exe".into();
        let environment = gateway_environment(&settings, &paths());
        assert_eq!(
            environment.get("FANGCUN_ALLOWED_ORIGINS"),
            Some("http://127.0.0.1:43127,https://relay.example.test")
        );
        assert_eq!(
            environment.get("FANGCUN_CODEX_PATH"),
            Some(r"C:\\Tools\\codex.exe")
        );
        assert_eq!(
            environment.get("FANGCUN_LAN_ORIGIN"),
            Some("http://192.168.1.2:43127")
        );
    }

    #[test]
    fn invalid_public_origins_do_not_expand_gateway_access() {
        assert_eq!(valid_public_origin("http://relay.example.test"), None);
        assert_eq!(valid_public_origin("https://relay.example.test/path"), None);
    }

    #[test]
    fn lan_origin_requires_private_ipv4_and_the_fixed_port() {
        assert_eq!(
            valid_lan_origin("http://192.168.1.2:43127"),
            Some("http://192.168.1.2:43127".into())
        );
        assert_eq!(valid_lan_origin("http://8.8.8.8:43127"), None);
        assert_eq!(valid_lan_origin("http://192.168.1.2:9999"), None);
        assert_eq!(valid_lan_origin("http://relay.local:43127"), None);
        assert_eq!(valid_lan_origin("http://192.168.1.2:43127/path"), None);
    }

    #[test]
    fn update_rejects_untrusted_origins_and_relative_paths() {
        let directory =
            env::temp_dir().join(format!("fangcun-settings-update-{}", process::id()));
        fs::create_dir_all(&directory).unwrap();
        let mut settings = DesktopSettings::defaults(directory.clone());
        let error = update_desktop_settings(
            &mut settings,
            &directory,
            DesktopSettingsUpdate {
                notifications_enabled: true,
                public_origin: Some("http://relay.example.test".into()),
                lan_origin: None,
                workspace_root: directory.clone(),
                codex_path: "relative-codex".into(),
            },
        )
        .unwrap_err();
        assert!(error.contains("publicOrigin"));
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn atomic_settings_write_round_trips() {
        let directory = env::temp_dir().join(format!("fangcun-settings-{}", process::id()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("desktop.json");
        let settings = DesktopSettings::defaults(directory.clone());
        atomic_write_json(&path, &settings).unwrap();
        let parsed: DesktopSettings =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(parsed, settings);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn atomic_settings_write_replaces_an_existing_file() {
        let directory =
            env::temp_dir().join(format!("fangcun-settings-replace-{}", process::id()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("desktop.json");
        let mut settings = DesktopSettings::defaults(directory.clone());
        atomic_write_json(&path, &settings).unwrap();
        settings.startup_enabled = false;
        atomic_write_json(&path, &settings).unwrap();
        let parsed: DesktopSettings =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert!(!parsed.startup_enabled);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn legacy_or_invalid_values_migrate_to_safe_v1_defaults() {
        let directory =
            env::temp_dir().join(format!("fangcun-settings-migrate-{}", process::id()));
        fs::create_dir_all(&directory).unwrap();
        fs::write(
            directory.join("desktop.json"),
            serde_json::json!({
                "gatewayPort": 9999,
                "workspaceRoot": directory.clone(),
                "publicOrigin": "http://not-https.example",
                "codexPath": "relative-codex"
            })
            .to_string(),
        )
        .unwrap();
        let settings = load_or_create(&directory, directory.clone()).unwrap();
        assert_eq!(settings.gateway_port, GATEWAY_PORT);
        assert_eq!(settings.public_origin, None);
        assert_eq!(settings.lan_origin, None);
        assert_eq!(settings.codex_path, DEFAULT_CODEX_COMMAND);
        assert_eq!(settings.workspace_root, directory);
        fs::remove_dir_all(settings.workspace_root).unwrap();
    }
}
