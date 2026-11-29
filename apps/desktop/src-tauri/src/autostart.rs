//! Per-user Windows login registration owned directly by Fangcun.

use std::path::Path;

/// The one stable Run value that this application creates and removes.
pub const RUN_VALUE_NAME: &str = "Fangcun";

const RUN_KEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";

/// Enables or clears this application's login registration.
///
/// On Windows the value is always the executable path wrapped in quotes, so an
/// installation below a path containing spaces remains executable by Explorer.
/// Other platforms intentionally have no equivalent registration to update.
pub fn set_enabled(enabled: bool) -> Result<(), String> {
    set_enabled_for_executable(
        enabled,
        &std::env::current_exe().map_err(|error| {
            format!("cannot determine the desktop executable for startup registration: {error}")
        })?,
    )
}

fn command_for_executable(executable: &Path) -> Result<String, String> {
    if !executable.is_absolute() {
        return Err("startup executable path must be absolute".to_string());
    }
    let executable = executable.to_string_lossy();
    if executable.contains('"') {
        return Err("startup executable path contains an unsupported quote".to_string());
    }
    Ok(format!("\"{executable}\""))
}

#[cfg(windows)]
fn set_enabled_for_executable(enabled: bool, executable: &Path) -> Result<(), String> {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (run_key, _) = hkcu
        .create_subkey(RUN_KEY)
        .map_err(|error| format!("cannot open the current-user Run key: {error}"))?;
    if enabled {
        let command = command_for_executable(executable)?;
        run_key
            .set_value(RUN_VALUE_NAME, &command)
            .map_err(|error| format!("cannot set the current-user startup value: {error}"))
    } else {
        match run_key.delete_value(RUN_VALUE_NAME) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!(
                "cannot clear the current-user startup value: {error}"
            )),
        }
    }
}

#[cfg(not(windows))]
fn set_enabled_for_executable(_enabled: bool, _executable: &Path) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn run_value_command_quotes_an_executable_with_spaces() {
        let command =
            command_for_executable(Path::new(r"C:\Users\Codex User\App\Fangcun.exe")).unwrap();
        assert_eq!(command, r#""C:\Users\Codex User\App\Fangcun.exe""#);
    }

    #[test]
    fn run_value_command_rejects_a_relative_executable() {
        assert!(command_for_executable(Path::new("Fangcun.exe")).is_err());
    }
}
