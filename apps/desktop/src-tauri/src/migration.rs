//! One-way retirement of the two exact legacy auto-start entries used before
//! the Tauri Host owned the Gateway lifecycle. Nothing here deletes a task,
//! script, shortcut, or user data; the only file change is a reversible rename.

use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};

use crate::gateway::SharedHostState;

const LEGACY_SHORTCUT_NAME: &str = "Fangcun Gateway.lnk";

/// Retires legacy entry points only after the Host has successfully started a
/// Gateway process it owns. Completion is persisted last, so any error remains
/// retryable on the next successful managed start.
pub fn retire_legacy_autostarts_after_managed_start(state: &SharedHostState) -> Result<(), String> {
    let should_migrate = state
        .inner
        .lock()
        .expect("host state mutex poisoned")
        .legacy_autostart_migration_needed()?;
    if !should_migrate {
        return Ok(());
    }

    disable_legacy_scheduled_task()?;
    retire_legacy_startup_shortcut(&legacy_startup_shortcut_path()?)?;

    state
        .inner
        .lock()
        .expect("host state mutex poisoned")
        .mark_legacy_autostart_migration_completed()
}

fn disable_legacy_scheduled_task() -> Result<(), String> {
    // The Task Scheduler COM API gives a stable HRESULT for an absent exact
    // task. Do not treat any other lookup failure (including access denied) as
    // a completed migration. The path/name are constants, never renderer input.
    let command = "$ErrorActionPreference='Stop'; $service=New-Object -ComObject 'Schedule.Service'; $service.Connect(); $folder=$service.GetFolder('\\'); try { $task=$folder.GetTask('Codex Remote Personal Gateway') } catch { if ($_.Exception.HResult -eq -2147024894) { exit 0 }; throw }; $task.Enabled=$false";
    let output = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", command])
        .output()
        .map_err(|error| format!("cannot query the legacy scheduled task: {error}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "cannot disable the legacy scheduled task: {}",
            command_message(&output.stderr, &output.stdout, &output.status.to_string())
        ))
    }
}

fn command_message(stderr: &[u8], stdout: &[u8], status: &str) -> String {
    let text = format!(
        "{} {}",
        String::from_utf8_lossy(stderr).trim(),
        String::from_utf8_lossy(stdout).trim()
    );
    let text = text.trim();
    if text.is_empty() {
        format!("exit status {status}")
    } else {
        text.chars().take(240).collect()
    }
}

fn legacy_startup_shortcut_path() -> Result<PathBuf, String> {
    let appdata = env::var_os("APPDATA")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| {
            "APPDATA is unavailable; cannot locate the legacy Startup shortcut".to_string()
        })?;
    Ok(appdata
        .join("Microsoft\\Windows\\Start Menu\\Programs\\Startup")
        .join(LEGACY_SHORTCUT_NAME))
}

fn retire_legacy_startup_shortcut(source: &Path) -> Result<(), String> {
    if !source.exists() {
        return Ok(());
    }
    let file_name = source
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| "legacy Startup shortcut has no valid file name".to_string())?;
    let destination = source.with_file_name(format!("{file_name}.disabled"));
    if destination.exists() {
        return Err(format!(
            "legacy Startup shortcut was not renamed because {} already exists",
            destination.display()
        ));
    }
    fs::rename(source, &destination)
        .map_err(|error| format!("cannot retire the legacy Startup shortcut: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn shortcut_is_renamed_reversibly_once() {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory = env::temp_dir().join(format!("fangcun-migration-{suffix}"));
        fs::create_dir_all(&directory).unwrap();
        let shortcut = directory.join(LEGACY_SHORTCUT_NAME);
        fs::write(&shortcut, []).unwrap();
        retire_legacy_startup_shortcut(&shortcut).unwrap();
        assert!(!shortcut.exists());
        assert!(directory.join("Fangcun Gateway.lnk.disabled").is_file());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn existing_disabled_shortcut_prevents_overwrite() {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory = env::temp_dir().join(format!("fangcun-migration-conflict-{suffix}"));
        fs::create_dir_all(&directory).unwrap();
        let shortcut = directory.join(LEGACY_SHORTCUT_NAME);
        fs::write(&shortcut, []).unwrap();
        fs::write(directory.join("Fangcun Gateway.lnk.disabled"), []).unwrap();
        assert!(retire_legacy_startup_shortcut(&shortcut).is_err());
        assert!(shortcut.exists());
        fs::remove_dir_all(directory).unwrap();
    }
}
