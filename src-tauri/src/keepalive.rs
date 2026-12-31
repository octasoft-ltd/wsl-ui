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
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use lazy_static::lazy_static;

use crate::settings::{get_executable_paths, get_settings};
use crate::utils::{is_mock_mode, wsl_command};
use crate::wsl::executor::supports_distribution_id;
use crate::wsl::{Distribution, DistroState};

/// POSIX loop instead of `sleep infinity`, so BusyBox-based distributions work.
const KEEP_ALIVE_SCRIPT: &str = "while sleep 3600; do :; done";

/// Time to wait before checking whether the `wsl.exe` client exited immediately.
const EARLY_EXIT_CHECK: Duration = Duration::from_millis(700);

lazy_static! {
    /// Keep-alive clients, keyed by distribution name.
    static ref KEEP_ALIVE: Mutex<HashMap<String, Child>> = Mutex::new(HashMap::new());

    /// Per-distribution invalidation counters. Stopping one distribution only
    /// cancels a keep-alive that was started before that stop.
    static ref LOCAL_EPOCH: Mutex<HashMap<String, u64>> = Mutex::new(HashMap::new());

    /// Serializes a whole stop/delete/shutdown sequence with keep-alive
    /// creation. A stop holds this from release until the distribution is
    /// verified stopped, so a poll that started during termination cannot
    /// attach a new hold when the stop finishes.
    static ref LIFECYCLE: Mutex<()> = Mutex::new(());
}

/// Hold this guard for the whole stop/delete/shutdown operation. `keep_alive`
/// takes the same lock, so no session can be created in the middle of a stop.
pub fn lock_lifecycle() -> std::sync::MutexGuard<'static, ()> {
    LIFECYCLE.lock().unwrap_or_else(|e| e.into_inner())
}

/// Bumped by a global shutdown; cancels every in-flight keep-alive.
static GLOBAL_EPOCH: AtomicU64 = AtomicU64::new(0);

/// Lifecycle snapshot captured before starting a distribution. Pass it to
/// [`keep_alive`]; if a stop/delete/shutdown happened since, the keep-alive is
/// refused instead of booting the distribution again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Epoch {
    global: u64,
    local: u64,
}

fn name_key(name: &str) -> String {
    name.to_lowercase()
}

/// Capture the current lifecycle epoch for `distro`.
pub fn capture_epoch(distro: &str) -> Epoch {
    let local = LOCAL_EPOCH
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&name_key(distro))
        .copied()
        .unwrap_or(0);
    Epoch {
        global: GLOBAL_EPOCH.load(Ordering::SeqCst),
        local,
    }
}

fn epoch_matches(distro: &str, epoch: Epoch) -> bool {
    if GLOBAL_EPOCH.load(Ordering::SeqCst) != epoch.global {
        return false;
    }
    let current = LOCAL_EPOCH
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&name_key(distro))
        .copied()
        .unwrap_or(0);
    current == epoch.local
}

fn bump_local(distro: &str) {
    let mut map = LOCAL_EPOCH.lock().unwrap_or_else(|e| e.into_inner());
    *map.entry(name_key(distro)).or_insert(0) += 1;
}

fn bump_global() {
    GLOBAL_EPOCH.fetch_add(1, Ordering::SeqCst);
}

fn cancelled(distro: &str) -> String {
    format!(
        "keep-alive for '{}' cancelled: the distribution was stopped or shut down",
        distro
    )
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

/// Apply one switch change. Saving first lets the poll and the explicit
/// attach share the same enabled check.
pub(crate) fn apply_toggle(
    distro: &str,
    enabled: bool,
    mut save: impl FnMut(bool) -> Result<(), String>,
    attach_if_running: impl FnOnce(Epoch) -> Result<(), String>,
) -> Result<(), String> {
    save(enabled)?;
    if !enabled {
        release(distro);
        return Ok(());
    }
    if let Err(err) = attach_if_running(capture_epoch(distro)) {
        // A poll could have attached while the command was listing WSL
        // distributions. Remove its session and invalidate in-flight polls,
        // even if the preference could not be reverted on disk.
        let rollback = save(false);
        release(distro);
        if let Err(save_err) = rollback {
            return Err(format!(
                "{err}. Could not turn off Keep running in settings: {save_err}"
            ));
        }
        return Err(err);
    }
    Ok(())
}

/// Follow a successful distribution rename: the saved keep-alive choice must
/// move from the old name to the new one. A duplicate new name is collapsed.
pub(crate) fn renamed(list: Vec<String>, old_name: &str, new_name: &str) -> Vec<String> {
    let had_old = list.iter().any(|name| name.eq_ignore_ascii_case(old_name));
    let mut next: Vec<String> = list
        .into_iter()
        .map(|name| {
            if name.eq_ignore_ascii_case(old_name) {
                new_name.to_string()
            } else {
                name
            }
        })
        .collect();
    if had_old {
        let mut seen = false;
        next.retain(|name| {
            if name.eq_ignore_ascii_case(new_name) {
                if seen {
                    return false;
                }
                seen = true;
            }
            true
        });
    }
    next
}

/// Lifecycle epochs for every enabled distribution. Call this BEFORE reading
/// distribution state, then pass the result to [`reconcile`].
pub fn capture_enabled_epochs() -> Vec<(String, Epoch)> {
    get_settings()
        .keep_alive_distros
        .iter()
        .map(|name| (name.clone(), capture_epoch(name)))
        .collect()
}

/// Re-attach keep-alive sessions for enabled distributions that are running
/// without one, e.g. because a terminal or an external `wsl` command started
/// them. Called from the existing distribution-list poll; a session that is
/// already held is detected in the in-memory map without touching WSL.
///
/// `epochs` must have been captured with [`capture_enabled_epochs`] before the
/// running state in `distros` was read. If a stop or shutdown finished in
/// between, the epoch no longer matches and the stale `Running` entry cannot
/// boot the stopped distribution again.
pub fn reconcile(distros: &[Distribution], epochs: &[(String, Epoch)]) {
    if is_mock_mode() {
        return;
    }
    for distro in distros {
        if distro.state != DistroState::Running {
            continue;
        }
        let Some((_, epoch)) = epochs
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case(&distro.name))
        else {
            continue;
        };
        if let Err(e) = keep_alive(&distro.name, distro.id.as_deref(), *epoch) {
            log::debug!("Keep-alive reconcile for '{}': {}", distro.name, e);
        }
    }
}

/// Keep a hidden session open inside `distro`.
///
/// `epoch` must be captured with [`capture_epoch`] before the distribution was
/// started. If a stop/shutdown/delete happened since then, this returns an
/// error and does not boot the distribution again.
///
/// No-ops unless the distro is marked "Keep running" or in mock mode.
pub fn keep_alive(distro: &str, id: Option<&str>, epoch: Epoch) -> Result<(), String> {
    if is_mock_mode() || !is_enabled(distro) {
        return Ok(());
    }

    // Taking the lifecycle gate first means a stop/shutdown that is in flight
    // completes (and bumps epochs) before this check-and-spawn can run.
    let _lifecycle = lock_lifecycle();

    // LIFECYCLE serializes creators. Keep the sessions lock short so closing
    // the app never waits for a WSL query or the early-exit check.
    let key = name_key(distro);
    if !epoch_matches(distro, epoch) {
        return Err(cancelled(distro));
    }
    {
        let mut sessions = KEEP_ALIVE.lock().unwrap_or_else(|e| e.into_inner());
        reap_finished(&mut sessions);
        if sessions.contains_key(&key) {
            return Ok(());
        }
    }

    let paths = get_executable_paths();
    let mut command = wsl_command(&paths.wsl);
    command
        .args(keep_alive_args(distro, id))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    // A terminal or another WSL client can stop the distro without advancing
    // our epochs. Check again just before spawning, only for a new session.
    let running = crate::wsl::list_running_distribution_names().map_err(|e| e.to_string())?;
    if !running.iter().any(|name| name.eq_ignore_ascii_case(distro)) {
        return Ok(());
    }
    if !epoch_matches(distro, epoch) || !is_enabled(distro) {
        return Err(cancelled(distro));
    }

    let mut child = command
        .spawn()
        .map_err(|e| format!("failed to start keep-alive for '{}': {}", distro, e))?;
    #[cfg(windows)]
    job_object::attach(&child);

    std::thread::sleep(EARLY_EXIT_CHECK);
    match child.try_wait() {
        Ok(None) => {
            let mut sessions = KEEP_ALIVE.lock().unwrap_or_else(|e| e.into_inner());
            if !epoch_matches(distro, epoch) {
                drop(sessions);
                terminate_client(child);
                return Err(cancelled(distro));
            }
            sessions.insert(key, child);
            Ok(())
        }
        Ok(Some(status)) => Err(format!(
            "keep-alive for '{}' exited immediately ({})",
            distro, status
        )),
        Err(e) => {
            terminate_client(child);
            Err(format!(
                "failed to inspect keep-alive for '{}': {}",
                distro, e
            ))
        }
    }
}

fn terminate_client(mut child: Child) {
    // Never wait indefinitely for a live client if termination itself failed.
    if child.kill().is_ok() {
        let _ = child.wait();
    } else {
        let _ = child.try_wait();
    }
}

/// Drop the keep-alive session for `distro`. The caller terminates the distribution.
pub fn release(distro: &str) {
    bump_local(distro);
    let child = {
        let mut sessions = KEEP_ALIVE.lock().unwrap_or_else(|e| e.into_inner());
        sessions.remove(&name_key(distro))
    };
    if let Some(child) = child {
        terminate_client(child);
    }
}

/// Drop every keep-alive session. Used before a global WSL shutdown and when
/// the app exits, so no hidden `wsl.exe` client outlives the app.
pub fn release_all() {
    bump_global();
    let drained: Vec<(String, Child)> = {
        let mut sessions = KEEP_ALIVE.lock().unwrap_or_else(|e| e.into_inner());
        sessions.drain().collect()
    };
    for (_, child) in drained {
        terminate_client(child);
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

/// Put every keep-alive client in a Job Object with `KILL_ON_JOB_CLOSE`, so a
/// crashed or force-killed app cannot leave hidden `wsl.exe` clients behind.
#[cfg(windows)]
mod job_object {
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;

    use lazy_static::lazy_static;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    struct Job(HANDLE);

    // The job handle is an owned kernel handle used from multiple threads;
    // Job Object APIs accept it concurrently.
    unsafe impl Send for Job {}
    unsafe impl Sync for Job {}

    impl Job {
        fn create() -> Self {
            // SAFETY: plain Win32 creation + set-information call; no pointers
            // outlive this scope.
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if handle.is_null() {
                    log::warn!(
                        "Could not create keep-alive job object: {}",
                        std::io::Error::last_os_error()
                    );
                    return Job(handle);
                }
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                if SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const core::ffi::c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                ) == 0
                {
                    log::warn!(
                        "Could not configure keep-alive job object: {}",
                        std::io::Error::last_os_error()
                    );
                }
                Job(handle)
            }
        }

        fn assign(&self, child: &Child) {
            if self.0.is_null() {
                return;
            }
            // SAFETY: both handles are valid for the duration of the call.
            let ok = unsafe { AssignProcessToJobObject(self.0, child.as_raw_handle() as HANDLE) };
            if ok == 0 {
                log::warn!(
                    "Could not attach keep-alive client to job object: {}",
                    std::io::Error::last_os_error()
                );
            }
        }
    }

    lazy_static! {
        static ref KEEP_ALIVE_JOB: Job = Job::create();
    }

    pub(super) fn attach(child: &Child) {
        KEEP_ALIVE_JOB.assign(child);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keep_alive_script_uses_a_posix_loop() {
        // If sleep is missing or fails, a minimal rootfs must not spin on a
        // failing command. A failed loop condition terminates the session.
        assert!(KEEP_ALIVE_SCRIPT.starts_with("while sleep 3600;"));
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
    fn failed_enable_cancels_the_concurrent_poll_and_preserves_other_switches() {
        let name = "Failed-Enable";
        let mut saved = vec!["Debian".to_owned()];
        let mut poll = None;
        let error = apply_toggle(
            name,
            true,
            |enabled| {
                saved = with_enabled(std::mem::take(&mut saved), name, enabled);
                Ok(())
            },
            |_| {
                poll = Some(capture_epoch("failed-enable"));
                Err("List timed out".into())
            },
        )
        .unwrap_err();
        assert_eq!(error, "List timed out");
        assert_eq!(saved, ["Debian"]);
        assert_ne!(capture_epoch(name).local, poll.unwrap().local);
    }

    #[test]
    fn rollback_write_failure_still_invalidates_the_pending_attach() {
        let name = "Failed-Rollback";
        let before = capture_epoch(name);
        let error = apply_toggle(
            name,
            true,
            |enabled| enabled.then_some(()).ok_or_else(|| "Disk full".into()),
            |_| Err("Cannot start session".into()),
        )
        .unwrap_err();
        assert!(error.contains("Cannot start session"));
        assert!(error.contains("Disk full"));
        assert_ne!(capture_epoch(name).local, before.local);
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

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "requires a disposable, stopped WSLUI-ReleaseCheck-* distro and isolated LOCALAPPDATA"]
    async fn native_idle_lifecycle() {
        use crate::{commands, settings, wsl::WslService};

        let name = std::env::var("WSL_UI_TEST_DISTRO").unwrap();
        assert!(name.starts_with("WSLUI-ReleaseCheck-"));
        assert!(
            std::path::Path::new(&std::env::var_os("LOCALAPPDATA").unwrap())
                .ends_with("wsl-ui-test-profile")
        );
        assert!(!is_mock_mode());
        let running = || {
            crate::wsl::list_running_distribution_names()
                .unwrap()
                .contains(&name)
        };
        assert!(!running(), "start with a stopped disposable distribution");
        let stale = settings::get_settings();
        commands::set_keep_alive_distro(name.clone(), true)
            .await
            .unwrap();
        assert!(
            !running(),
            "enabling the switch must not boot a stopped distro"
        );

        // A terminal can close between taking a list snapshot and attaching.
        // No WSL UI stop (and therefore no epoch change) is involved.
        keep_alive(&name, None, capture_epoch(&name)).unwrap();
        assert!(
            !running(),
            "a stale list must not resurrect an externally stopped distro"
        );
        settings::save_settings(stale).unwrap();
        assert!(is_enabled(&name), "an old settings form erased the switch");

        WslService::start_distribution(&name, None).unwrap();
        tokio::time::sleep(Duration::from_secs(25)).await;
        assert!(
            running(),
            "the session must outlive the default idle timeout"
        );
        let epochs = capture_enabled_epochs();
        let before_stop = WslService::list_distributions().unwrap();
        WslService::stop_distribution(&name).unwrap();
        reconcile(&before_stop, &epochs);
        assert!(!running(), "a stale poll revived the stopped distribution");

        let id = before_stop
            .iter()
            .find(|d| d.name == name)
            .unwrap()
            .id
            .as_deref();
        WslService::start_distribution(&name, id).unwrap();
        assert!(KEEP_ALIVE.lock().unwrap().contains_key(&name_key(&name)));
        commands::set_keep_alive_distro(name.to_lowercase(), false)
            .await
            .unwrap();
        assert!(!is_enabled(&name));
        assert!(KEEP_ALIVE.lock().unwrap().is_empty());

        // Emulate a poll completing during an enable whose own query
        // subsequently fails. Exercise the actual WSL client and rollback.
        let failed = apply_toggle(
            &name,
            true,
            |enabled| {
                settings::mutate_settings(|s| {
                    s.keep_alive_distros = with_enabled(Vec::new(), &name, enabled);
                })
                .map(|_| ())
            },
            |_| {
                reconcile(&before_stop, &capture_enabled_epochs());
                assert!(KEEP_ALIVE.lock().unwrap().contains_key(&name_key(&name)));
                Err("List timed out".into())
            },
        );
        assert_eq!(failed.unwrap_err(), "List timed out");
        assert!(!is_enabled(&name));
        assert!(KEEP_ALIVE.lock().unwrap().is_empty());
        tokio::time::sleep(Duration::from_secs(25)).await;
        assert!(!running(), "rollback must let WSL idle again");
    }

    #[test]
    fn renamed_moves_the_saved_choice() {
        let list = renamed(
            vec!["Ubuntu".to_string(), "Debian".to_string()],
            "ubuntu",
            "Noble",
        );
        assert_eq!(list, vec!["Noble", "Debian"]);

        // Renaming an unmarked distro leaves the list unchanged.
        let list = renamed(list, "Arch", "Arch2");
        assert_eq!(list, vec!["Noble", "Debian"]);

        // A collision with an existing entry keeps only one copy.
        let list = renamed(
            vec!["Noble".to_string(), "Debian".to_string()],
            "Debian",
            "Noble",
        );
        assert_eq!(list, vec!["Noble"]);
    }

    #[test]
    fn epoch_is_scoped_per_distro_then_invalidated_globally() {
        let a = capture_epoch("Epoch-Scope-A");
        let b = capture_epoch("Epoch-Scope-B");
        bump_local("epoch-scope-a");
        assert!(!epoch_matches("Epoch-Scope-A", a));
        assert!(epoch_matches("Epoch-Scope-B", b));
        bump_global();
        assert!(!epoch_matches("Epoch-Scope-B", b));
    }
}
