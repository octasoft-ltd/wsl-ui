//! Hidden keep-alive sessions for distributions the user marked "Keep running".
//!
//! WSL stops a distribution a short time after its last session ends
//! (`instanceIdleTimeout`, about 15 seconds by default). `start_distribution`
//! only runs `echo started`, which exits immediately, so a distribution started
//! from the app drops back to Stopped almost at once unless a session is held.
//!
//! For distributions listed in the `keepAliveDistros` setting, one hidden
//! `wsl.exe` client is held open until the user clears the flag, stops the
//! distribution in WSL UI, or the app exits.

use std::collections::HashMap;
use std::process::{Child, Stdio};
use std::sync::Mutex;
use std::time::Duration;

use lazy_static::lazy_static;

use crate::settings::{get_executable_paths, get_settings};
use crate::utils::{get_user_profile, is_mock_mode, wsl_command};
use crate::wsl::executor::supports_distribution_id;

/// POSIX loop instead of `sleep infinity`, so BusyBox-based distributions work.
const KEEP_ALIVE_SCRIPT: &str = "while :; do sleep 3600; done";

/// Time to wait before checking whether the `wsl.exe` client exited immediately.
const EARLY_EXIT_CHECK: Duration = Duration::from_millis(700);

lazy_static! {
    /// Keep-alive clients, keyed by distribution name.
    static ref KEEP_ALIVE: Mutex<HashMap<String, Child>> = Mutex::new(HashMap::new());
}

/// Whether `.wslconfig` already disables WSL's idle timeouts. When it does, no
/// session has to be held open.
fn idle_timeouts_disabled() -> bool {
    let content =
        std::fs::read_to_string(get_user_profile().join(".wslconfig")).unwrap_or_default();
    crate::commands::parse_wsl_config_timeouts(&content).timeouts_configured
}

/// Arguments for the keep-alive client: target the distribution by id when the
/// installed WSL supports it (same fallback as `start`), then hold a shell loop.
fn keep_alive_args(distro: &str, id: Option<&str>) -> Vec<String> {
    let mut args: Vec<String> = match id.filter(|_| supports_distribution_id()) {
        Some(guid) => vec!["--distribution-id".to_string(), guid.to_string()],
        None => vec!["-d".to_string(), distro.to_string()],
    };
    args.extend([
        "--exec".to_string(),
        "/bin/sh".to_string(),
        "-c".to_string(),
        KEEP_ALIVE_SCRIPT.to_string(),
    ]);
    args
}

/// Whether the user marked `distro` as "Keep running".
pub fn is_enabled(distro: &str) -> bool {
    get_settings()
        .keep_alive_distros
        .iter()
        .any(|name| name.eq_ignore_ascii_case(distro))
}

/// Add or remove `distro` from a keep-alive list, returning the new list.
/// Names are compared case-insensitively so repeated toggles cannot duplicate.
pub(crate) fn with_enabled(mut list: Vec<String>, distro: &str, enabled: bool) -> Vec<String> {
    list.retain(|name| !name.eq_ignore_ascii_case(distro));
    if enabled {
        list.push(distro.to_string());
    }
    list
}

/// Keep a hidden session open inside `distro`.
///
/// Best-effort: errors are returned for logging and never fail the start the
/// caller already completed. No-ops unless the distro is marked "Keep running",
/// in mock mode, or when `.wslconfig` already disables idle timeouts.
pub fn keep_alive(distro: &str, id: Option<&str>) -> Result<(), String> {
    if is_mock_mode() || idle_timeouts_disabled() || !is_enabled(distro) {
        return Ok(());
    }

    let mut sessions = KEEP_ALIVE.lock().unwrap_or_else(|e| e.into_inner());
    reap_finished(&mut sessions);
    if sessions.contains_key(distro) {
        return Ok(());
    }

    let paths = get_executable_paths();
    let mut command = wsl_command(&paths.wsl);
    command
        .args(keep_alive_args(distro, id))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    let mut child = command
        .spawn()
        .map_err(|e| format!("failed to start keep-alive for '{}': {}", distro, e))?;

    std::thread::sleep(EARLY_EXIT_CHECK);
    match child.try_wait() {
        Ok(None) => {
            sessions.insert(distro.to_string(), child);
            Ok(())
        }
        Ok(Some(status)) => Err(format!(
            "keep-alive for '{}' exited immediately ({})",
            distro, status
        )),
        Err(e) => Err(format!(
            "failed to inspect keep-alive for '{}': {}",
            distro, e
        )),
    }
}

/// Drop the keep-alive session for `distro`. The caller terminates the distribution.
pub fn release(distro: &str) {
    let child = {
        let mut sessions = KEEP_ALIVE.lock().unwrap_or_else(|e| e.into_inner());
        sessions.remove(distro)
    };
    if let Some(mut child) = child {
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Drop every keep-alive session. Used before a global WSL shutdown and when
/// the app exits, so no hidden `wsl.exe` client outlives the app.
pub fn release_all() {
    let drained: Vec<(String, Child)> = {
        let mut sessions = KEEP_ALIVE.lock().unwrap_or_else(|e| e.into_inner());
        sessions.drain().collect()
    };
    for (_, mut child) in drained {
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Drop and reap sessions whose client has already exited.
fn reap_finished(sessions: &mut HashMap<String, Child>) {
    let finished: Vec<String> = sessions
        .iter_mut()
        .filter_map(|(name, child)| match child.try_wait() {
            Ok(Some(_)) | Err(_) => Some(name.clone()),
            Ok(None) => None,
        })
        .collect();
    for name in finished {
        sessions.remove(&name);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keep_alive_script_uses_a_posix_loop() {
        assert!(KEEP_ALIVE_SCRIPT.contains("sleep 3600"));
        assert!(!KEEP_ALIVE_SCRIPT.contains("infinity"));
    }

    #[test]
    fn keep_alive_args_target_distro_by_name_without_gui() {
        let args = keep_alive_args("Ubuntu", None);
        assert_eq!(
            args.join(" "),
            format!("-d Ubuntu --exec /bin/sh -c {}", KEEP_ALIVE_SCRIPT)
        );
    }

    #[test]
    fn with_enabled_adds_without_duplicates() {
        let list = with_enabled(vec![], "Ubuntu", true);
        assert_eq!(list, vec!["Ubuntu"]);

        // Toggling on again, with a different case, must not duplicate.
        let list = with_enabled(list, "ubuntu", true);
        assert_eq!(list, vec!["ubuntu"]);

        // Toggling off removes the entry case-insensitively.
        let list = with_enabled(list, "UBUNTU", false);
        assert!(list.is_empty());
    }
}
