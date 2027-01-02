//! Common utility functions for WSL2 Manager
//!
//! This module provides shared utilities used across the application,
//! following the DRY principle.

use crate::constants::APP_NAME;
use std::path::PathBuf;
use std::process::Command;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

/// Windows flag to prevent console window from appearing
#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// Create a Command that runs without showing a console window on Windows.
///
/// This is essential for production builds to prevent console window flashing
/// when the app executes background commands like `wsl --list`.
///
/// On non-Windows platforms, this returns a normal Command.
pub fn hidden_command(program: &str) -> Command {
    let mut cmd = Command::new(program);

    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    cmd
}

/// Build a background WSL command with deterministic output encoding.
pub fn wsl_command(program: &str) -> Command {
    let mut command = hidden_command(program);
    command.env("WSL_UTF8", "1");
    command
}

/// Check if we're running in mock mode for development
///
/// Mock mode is enabled when:
/// - WSL_MOCK environment variable is set
/// - Running on non-Windows platforms (for development on Linux/Mac)
pub fn is_mock_mode() -> bool {
    std::env::var("WSL_MOCK").is_ok() || cfg!(not(target_os = "windows"))
}

/// Get the application config directory
///
/// Returns the path to the application's config directory, creating it if necessary.
/// On Windows: %LOCALAPPDATA%/wsl-ui
/// On other platforms (mock mode): $HOME/wsl-ui or ./wsl-ui
pub fn get_config_dir() -> PathBuf {
    let base_dir = std::env::var("LOCALAPPDATA")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_else(|_| ".".to_string());

    let config_dir = PathBuf::from(base_dir).join(APP_NAME);

    // Ensure directory exists (ignore errors)
    let _ = std::fs::create_dir_all(&config_dir);

    config_dir
}

/// Get path for a specific config file
///
/// # Arguments
/// * `filename` - The name of the config file (e.g., "settings.json")
pub fn get_config_file(filename: &str) -> PathBuf {
    get_config_dir().join(filename)
}

/// Get the user profile directory (USERPROFILE on Windows, HOME elsewhere)
pub fn get_user_profile() -> PathBuf {
    let profile = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(profile)
}

/// Names that usually hold a credential.
///
/// Two places need this judgement and must not drift: the Docker create dialog
/// masks such values in its command preview, and the command logger masks them
/// before writing a debug line to the log file (which users attach to bug
/// reports). Over-masking is acceptable — the cost is a `***` in a preview, the
/// alternative is a token on disk.
pub fn looks_secret(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    [
        "PASSWORD",
        "PASSWD",
        "PASSPHRASE",
        "PWD",
        "SECRET",
        "TOKEN",
        "KEY",
        "CRED",
        "CREDENTIAL",
        "PRIVATE",
        "CERT",
        "AUTH",
        "SESSION",
    ]
    .iter()
    .any(|needle| upper.contains(needle))
}

/// Mask secrets in a `wsl.exe` argv before it is logged.
///
/// Custom actions build `echo <password> | sudo -S bash -c <cmd>`, and Docker
/// create carries `-e KEY=value` pairs, so the value position depends on the
/// preceding flag — a per-argument filter cannot see that. Only the *value* is
/// masked: the key stays visible, because knowing that `DB_PASSWORD` was set is
/// not a secret and it is what makes a bug report diagnosable.
pub fn redact_argv_for_log(args: &[&str]) -> Vec<String> {
    let mut out = Vec::with_capacity(args.len());
    let mut masks_next = false;
    for arg in args {
        if masks_next {
            masks_next = false;
            out.push(match arg.split_once('=') {
                Some((key, value)) if !value.is_empty() && looks_secret(key) => {
                    format!("{}=***", key)
                }
                _ => redact_secrets_for_log(arg),
            });
            continue;
        }
        // `-e KEY=VALUE` and `--env=KEY=VALUE` are the same option to the CLI.
        // Masking has to recognise every spelling, because the point of this
        // helper is that no secret reaches the log whatever the argv builder
        // happens to emit today.
        if let Some(assignment) = env_assignment(arg) {
            let prefix = &arg[..arg.len() - assignment.len()];
            match assignment.split_once('=') {
                Some((key, value)) if !value.is_empty() && looks_secret(key) => {
                    out.push(format!("{}{}=***", prefix, key));
                }
                _ => out.push(redact_secrets_for_log(arg)),
            }
            continue;
        }
        masks_next = matches!(*arg, "-e" | "--env");
        out.push(redact_secrets_for_log(arg));
    }
    out
}

/// The `KEY=VALUE` part of a combined env argument, in any of the spellings the CLI
/// accepts: `--env=K=V`, `-e=K=V` and the concatenated shorthand `-eK=V` (where, per
/// pflag, the value is everything after the letter — including a leading `-`).
/// Without an `=` it is not an assignment and is left alone.
fn env_assignment(arg: &str) -> Option<&str> {
    if let Some(rest) = arg.strip_prefix("--env=").or_else(|| arg.strip_prefix("-e=")) {
        return Some(rest);
    }
    let rest = arg.strip_prefix("-e")?;
    (!rest.is_empty() && rest.contains('=')).then_some(rest)
}

/// Mask the sudo password in a custom action command line (GH #150).
pub fn redact_secrets_for_log(arg: &str) -> String {
    if let (Some(echo_pos), Some(sudo_pos)) = (arg.find("echo "), arg.find(" | sudo -S")) {
        if echo_pos + "echo ".len() <= sudo_pos {
            return format!("{}echo '***'{}", &arg[..echo_pos], &arg[sudo_pos..]);
        }
    }
    arg.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redact_argv_masks_credential_env_values_but_keeps_the_key() {
        let args = [
            "-d",
            "Ubuntu",
            "--exec",
            "docker",
            "run",
            "-e",
            "DB_PASSWORD=hunter2",
            "-e",
            "APP_MODE=prod",
            "-l",
            "token=visible-label-value",
        ];
        let redacted = redact_argv_for_log(&args);

        assert_eq!(redacted[5], "-e");
        assert_eq!(redacted[6], "DB_PASSWORD=***");
        assert_eq!(redacted[7], "-e");
        assert_eq!(redacted[8], "APP_MODE=prod");
        // Only the value position of an env flag is a credential candidate: a
        // label that happens to be named `token` is not part of a K=V env pair.
        assert_eq!(redacted[10], "token=visible-label-value");
        assert!(!redact_argv_for_log(&args).join(" ").contains("hunter2"));
    }

    #[test]
    fn redact_argv_masks_combined_env_assignments_too() {
        // `--env=KEY=VALUE`, `-e=KEY=VALUE` and the concatenated `-eKEY=VALUE` are
        // all the same option to pflag as `--env KEY=VALUE`. Masking must not
        // depend on which spelling the argv builder happens to emit.
        let args = [
            "--env=DB_PASSWORD=hunter2",
            "-e=AUTH_TOKEN=abc",
            "-eREGISTRY_SECRET=hunter3",
            "-e-PROFILE_PASSWORD=hunter4",
            "--env=APP_MODE=prod",
            "-e=PORT=8080",
            "-env-file=secrets.env",
            "-e",
            "run",
        ];
        let redacted = redact_argv_for_log(&args);

        assert_eq!(redacted[0], "--env=DB_PASSWORD=***");
        assert_eq!(redacted[1], "-e=AUTH_TOKEN=***");
        assert_eq!(redacted[2], "-eREGISTRY_SECRET=***");
        // pflag reads `-e-PROFILE_PASSWORD=hunter4` as `-e` with the value
        // `-PROFILE_PASSWORD=hunter4`, so the leading dash is part of the name.
        assert_eq!(redacted[3], "-e-PROFILE_PASSWORD=***");
        assert_eq!(redacted[4], "--env=APP_MODE=prod");
        assert_eq!(redacted[5], "-e=PORT=8080");
        // Parsed as an env pair whose key is `nv-file`, which is not a credential
        // name, so nothing is masked either way.
        assert_eq!(redacted[6], "-env-file=secrets.env");
        // The bare flag is handled by the split-form branch, not here.
        assert_eq!(redacted[7], "-e");
        let joined = redacted.join(" ");
        assert!(!joined.contains("hunter2"));
        assert!(!joined.contains("abc"));
        assert!(!joined.contains("hunter3"));
        assert!(!joined.contains("hunter4"));
    }

    #[test]
    fn redact_argv_still_masks_the_sudo_password_shape() {
        let args = ["-c", "echo 'pw' | sudo -S bash -c 'id -u'"];
        let redacted = redact_argv_for_log(&args);

        assert_eq!(redacted[1], "echo '***' | sudo -S bash -c 'id -u'");
        assert!(!redacted.join(" ").contains("'pw'"));
    }

    #[test]
    fn looks_secret_covers_the_common_spellings() {
        assert!(looks_secret("DB_PASSWORD"));
        assert!(looks_secret("api_key"));
        assert!(looks_secret("SSH_PRIVATE_KEY"));
        assert!(looks_secret("GITHUB_TOKEN"));
        assert!(!looks_secret("PORT"));
        assert!(!looks_secret("LOG_LEVEL"));
    }

    #[test]
    fn test_wsl_command_requests_utf8_output() {
        let command = wsl_command("custom-wsl.exe");
        assert!(command.get_envs().any(|(name, value)| {
            name == "WSL_UTF8" && value == Some(std::ffi::OsStr::new("1"))
        }));
        assert_eq!(command.get_program(), "custom-wsl.exe");
    }

    #[test]
    fn test_app_name() {
        assert_eq!(APP_NAME, "wsl-ui");
    }

    #[test]
    fn test_get_config_dir_returns_path() {
        let dir = get_config_dir();
        assert!(dir.to_string_lossy().contains(APP_NAME));
    }

    #[test]
    fn test_get_config_file() {
        let file = get_config_file("test.json");
        assert!(file.to_string_lossy().ends_with("test.json"));
        assert!(file.to_string_lossy().contains(APP_NAME));
    }

    #[test]
    fn test_is_mock_mode_on_non_windows() {
        // On non-Windows, should always return true
        #[cfg(not(target_os = "windows"))]
        assert!(is_mock_mode());
    }
}
