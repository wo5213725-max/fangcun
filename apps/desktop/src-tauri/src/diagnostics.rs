use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};

use serde::Serialize;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

use crate::{gateway::HostStatus, settings::DesktopSettingsDto};

pub const LOG_MAX_BYTES: u64 = 3 * 1024 * 1024;
pub const LOG_GENERATIONS: usize = 3;
const DIAGNOSTIC_LOG_TAIL_BYTES: u64 = 64 * 1024;
const DIAGNOSTIC_ERROR_TAIL_BYTES: u64 = 8 * 1024;

pub fn log_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("logs")
}

pub fn prepare_gateway_logs(data_dir: &Path) -> Result<(PathBuf, PathBuf), String> {
    let directory = log_dir(data_dir);
    fs::create_dir_all(&directory)
        .map_err(|error| format!("cannot create Gateway log directory: {error}"))?;
    let stdout = directory.join("gateway-stdout.log");
    let stderr = directory.join("gateway-stderr.log");
    rotate_if_needed(&stdout, LOG_MAX_BYTES, LOG_GENERATIONS)?;
    rotate_if_needed(&stderr, LOG_MAX_BYTES, LOG_GENERATIONS)?;
    Ok((stdout, stderr))
}

pub fn rotate_if_needed(path: &Path, max_bytes: u64, generations: usize) -> Result<(), String> {
    if generations == 0
        || fs::metadata(path)
            .map(|metadata| metadata.len())
            .unwrap_or(0)
            < max_bytes
    {
        return Ok(());
    }
    let oldest = rotated_path(path, generations);
    let _ = fs::remove_file(oldest);
    for index in (1..generations).rev() {
        let source = rotated_path(path, index);
        if source.exists() {
            fs::rename(&source, rotated_path(path, index + 1))
                .map_err(|error| format!("cannot rotate Gateway log: {error}"))?;
        }
    }
    fs::rename(path, rotated_path(path, 1))
        .map_err(|error| format!("cannot rotate Gateway log: {error}"))
}

fn rotated_path(path: &Path, index: usize) -> PathBuf {
    PathBuf::from(format!("{}.{}", path.display(), index))
}

fn write_sanitized_log_entry(
    output: &mut Option<File>,
    written_bytes: &mut u64,
    path: &Path,
    raw_entry: &str,
) -> bool {
    let sanitized = redact_sensitive_text(raw_entry);
    let bytes = sanitized.as_bytes();
    let Some(file) = output.as_mut() else {
        return false;
    };
    if file.write_all(bytes).is_err() {
        return true;
    }
    *written_bytes += bytes.len() as u64;
    if *written_bytes < LOG_MAX_BYTES {
        return true;
    }
    let _ = file.flush();
    // Release the active Windows file handle before renaming for log rotation.
    drop(output.take());
    let _ = rotate_if_needed(path, LOG_MAX_BYTES, LOG_GENERATIONS);
    match OpenOptions::new().create(true).append(true).open(path) {
        Ok(reopened) => {
            *written_bytes = reopened.metadata().map(|metadata| metadata.len()).unwrap_or(0);
            *output = Some(reopened);
            true
        }
        Err(_) => false,
    }
}

pub fn append_sanitized_log<R: Read>(mut reader: R, path: PathBuf) {
    let initial = match OpenOptions::new().create(true).append(true).open(&path) {
        Ok(file) => file,
        Err(_) => return,
    };
    let mut written_bytes = initial.metadata().map(|metadata| metadata.len()).unwrap_or(0);
    let mut output = Some(initial);
    let mut buffer = [0_u8; 4096];
    let mut pending = String::new();
    while let Ok(count) = reader.read(&mut buffer) {
        if count == 0 {
            break;
        }
        pending.push_str(&String::from_utf8_lossy(&buffer[..count]));
        while let Some(end) = pending.find('\n') {
            let line = pending.drain(..=end).collect::<String>();
            if !write_sanitized_log_entry(&mut output, &mut written_bytes, &path, &line) {
                return;
            }
        }
        // Avoid retaining an unbounded non-newline log entry.
        if pending.len() > 16 * 1024 {
            let line = std::mem::take(&mut pending);
            if !write_sanitized_log_entry(&mut output, &mut written_bytes, &path, &line) {
                return;
            }
        }
    }
    if !pending.is_empty() {
        let _ = write_sanitized_log_entry(&mut output, &mut written_bytes, &path, &pending);
    }
}

pub fn redact_sensitive_text(value: &str) -> String {
    value
        .lines()
        .map(redact_line)
        .collect::<Vec<_>>()
        .join("\n")
        + if value.ends_with('\n') { "\n" } else { "" }
}

fn redact_line(line: &str) -> String {
    let lower = line.to_ascii_lowercase();
    for marker in [
        "authorization:",
        "cookie:",
        "set-cookie:",
        "control-token",
        "control_token",
    ] {
        if let Some(position) = lower.find(marker) {
            return format!("{}[redacted]", &line[..position]);
        }
    }
    line.to_owned()
}

pub fn safe_error_summary(value: &str) -> String {
    redact_sensitive_text(value).chars().take(360).collect()
}

/// Diagnostics never export raw Gateway lines that can carry a task, turn, or
/// session payload. The retained tail is operational diagnostics only, not a
/// second copy of the user's conversation.
fn restricted_log_tail(value: &str) -> String {
    redact_sensitive_text(value)
        .lines()
        .filter(|line| {
            let lower = line.to_ascii_lowercase();
            ![
                "threadid",
                "turnid",
                "session",
                "cookie",
                "authorization",
                "control-token",
                "control_token",
                "\"content\"",
                "\"message\"",
                "\"text\"",
            ]
            .iter()
            .any(|marker| lower.contains(marker))
        })
        .map(str::to_owned)
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn export_diagnostics(
    data_dir: &Path,
    settings: &DesktopSettingsDto,
    status: &HostStatus,
    resource_summary: &str,
) -> Result<PathBuf, String> {
    let directory = data_dir.join("diagnostics");
    fs::create_dir_all(&directory)
        .map_err(|error| format!("cannot create diagnostics directory: {error}"))?;
    let destination = directory.join(format!(
        "fangcun-diagnostics-{}.zip",
        timestamp_millis()
    ));
    let file = File::create(&destination)
        .map_err(|error| format!("cannot create diagnostics archive: {error}"))?;
    let mut archive = ZipWriter::new(file);
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let sanitized = SanitizedDesktopSettings::from(settings);
    write_entry(
        &mut archive,
        "desktop.sanitized.json",
        &serde_json::to_vec_pretty(&sanitized).map_err(|error| error.to_string())?,
        options,
    )?;
    let mut sanitized_status = status.clone();
    sanitized_status.detail = sanitized_status.detail.as_deref().map(safe_error_summary);
    write_entry(
        &mut archive,
        "host-status.json",
        &serde_json::to_vec_pretty(&sanitized_status).map_err(|error| error.to_string())?,
        options,
    )?;
    write_entry(
        &mut archive,
        "resources.txt",
        resource_summary.as_bytes(),
        options,
    )?;
    if let Some(startup_error) = read_tail(
        &data_dir.join("desktop-startup-error.txt"),
        DIAGNOSTIC_ERROR_TAIL_BYTES,
    ) {
        write_entry(
            &mut archive,
            "startup-error.txt",
            redact_sensitive_text(&startup_error).as_bytes(),
            options,
        )?;
    }
    for name in [
        "gateway-stdout.log",
        "gateway-stderr.log",
        "gateway-stdout.log.1",
        "gateway-stderr.log.1",
    ] {
        if let Some(tail) = read_tail(&log_dir(data_dir).join(name), DIAGNOSTIC_LOG_TAIL_BYTES) {
            write_entry(
                &mut archive,
                &format!("logs/{name}.tail.txt"),
                restricted_log_tail(&tail).as_bytes(),
                options,
            )?;
        }
    }
    archive
        .finish()
        .map_err(|error| format!("cannot finalize diagnostics archive: {error}"))?;
    Ok(destination)
}

fn write_entry(
    writer: &mut ZipWriter<File>,
    name: &str,
    contents: &[u8],
    options: SimpleFileOptions,
) -> Result<(), String> {
    writer
        .start_file(name, options)
        .map_err(|error| format!("cannot write diagnostics archive: {error}"))?;
    writer
        .write_all(contents)
        .map_err(|error| format!("cannot write diagnostics archive: {error}"))
}

fn read_tail(path: &Path, limit: u64) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    file.seek(SeekFrom::Start(size.saturating_sub(limit)))
        .ok()?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

fn timestamp_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis())
        .unwrap_or_default()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SanitizedDesktopSettings {
    startup_enabled: bool,
    notifications_enabled: bool,
    public_origin_configured: bool,
    lan_origin_configured: bool,
    workspace_root_configured: bool,
    custom_codex_path_configured: bool,
}

impl From<&DesktopSettingsDto> for SanitizedDesktopSettings {
    fn from(value: &DesktopSettingsDto) -> Self {
        Self {
            startup_enabled: value.startup_enabled,
            notifications_enabled: value.notifications_enabled,
            public_origin_configured: value.public_origin.is_some(),
            lan_origin_configured: value.lan_origin.is_some(),
            workspace_root_configured: !value.workspace_root.as_os_str().is_empty(),
            custom_codex_path_configured: value.codex_path != "codex",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gateway::{GatewayState, HostStatus};
    use zip::ZipArchive;

    #[test]
    fn rotates_only_when_the_bound_is_reached() {
        let root = std::env::temp_dir().join(format!("fangcun-log-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let log = root.join("gateway.log");
        fs::write(&log, b"1234").unwrap();
        rotate_if_needed(&log, 4, 3).unwrap();
        assert!(!log.exists());
        assert_eq!(fs::read(rotated_path(&log, 1)).unwrap(), b"1234");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn redaction_removes_authentication_material() {
        let text = "Authorization: Bearer secret\nCookie: session=secret\nordinary line\n";
        let sanitized = redact_sensitive_text(text);
        assert!(!sanitized.contains("secret"));
        assert!(sanitized.contains("ordinary line"));
    }

    #[test]
    fn restricted_log_tail_omits_session_payload_markers() {
        let tail = restricted_log_tail(
            "Gateway restart failed\n{\"threadId\":\"t\",\"message\":\"private\"}\n",
        );
        assert!(tail.contains("Gateway restart failed"));
        assert!(!tail.contains("private"));
    }

    #[test]
    fn diagnostics_archive_has_an_allow_list_and_excludes_local_secrets() {
        let root = std::env::temp_dir().join(format!("fangcun-diag-{}", timestamp_millis()));
        fs::create_dir_all(log_dir(&root)).unwrap();
        fs::write(root.join("control-token.txt"), "must-not-export").unwrap();
        fs::write(root.join("gateway.sqlite"), "must-not-export").unwrap();
        fs::write(
            log_dir(&root).join("gateway-stderr.log"),
            "Cookie: session=must-not-export\n",
        )
        .unwrap();
        let settings = DesktopSettingsDto {
            startup_enabled: true,
            notifications_enabled: true,
            public_origin: Some("https://private.example.test".into()),
            lan_origin: Some("http://192.168.1.2:43127".into()),
            workspace_root: PathBuf::from("C:\\private-workspace"),
            codex_path: "C:\\private-codex.exe".into(),
        };
        let status = HostStatus {
            version: "0.1.0".into(),
            gateway_state: GatewayState::Error,
            gateway_address: "http://127.0.0.1:43127".into(),
            startup_enabled: true,
            codex_available: false,
            detail: Some("Authorization: Bearer must-not-export".into()),
        };
        let archive_path = export_diagnostics(&root, &settings, &status, "resources").unwrap();
        let mut archive = ZipArchive::new(File::open(archive_path).unwrap()).unwrap();
        let names = (0..archive.len())
            .map(|index| archive.by_index(index).unwrap().name().to_owned())
            .collect::<Vec<_>>();
        assert!(!names.iter().any(|name| name.contains("token")
            || name.contains("sqlite")
            || name.contains("upload")));
        let mut contents = String::new();
        for index in 0..archive.len() {
            archive
                .by_index(index)
                .unwrap()
                .read_to_string(&mut contents)
                .unwrap();
        }
        assert!(!contents.contains("must-not-export"));
        fs::remove_dir_all(root).unwrap();
    }
}
