//! Hidden keep-alive sessions for distributions the user marked "Keep running".
//!
//! WSL stops a distribution a short time after its last session ends
//! (`instanceIdleTimeout`, about 15 seconds by default). `start_distribution`
//! only runs `echo started`, which exits immediately, so a distribution started
//! from the app drops back to Stopped almost at once unless a session is held.
//!
//! For each opted-in WSL registration, one hidden
//! `wsl.exe` client is held open until the user clears the flag, stops the
//! distribution in WSL UI, or the app exits.

use std::collections::HashMap;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, TryLockError, Weak};
use std::time::Duration;

use lazy_static::lazy_static;

use crate::settings::{self, get_executable_paths, get_settings, AppSettings};
use crate::utils::{is_mock_mode, wsl_command};
use crate::wsl::executor::supports_distribution_id;
use crate::wsl::{Distribution, DistroState, WslError};

/// POSIX loop instead of `sleep infinity`, so BusyBox-based distributions work.
const KEEP_ALIVE_SCRIPT: &str = "while sleep 3600; do :; done";

/// Time to wait before checking whether the `wsl.exe` client exited immediately.
const EARLY_EXIT_CHECK: Duration = Duration::from_millis(700);

lazy_static! {
    /// Keep-alive clients, keyed by distribution name.
    static ref KEEP_ALIVE: Mutex<HashMap<String, Child>> = Mutex::new(HashMap::new());
    static ref OBSERVERS: Mutex<Vec<Observer>> = Mutex::new(Vec::new());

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

/// Discard output from a query cancelled by Stop even if the client exited
/// with a regular non-zero status, such as the status used for a missing file.
pub(crate) fn check_observer(name: &str, epoch: Epoch) -> Result<(), WslError> {
    if epoch_matches(name, epoch) {
        Ok(())
    } else {
        Err(WslError::CommandFailed(format!(
            "The query for '{name}' was cancelled because the distribution changed."
        )))
    }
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

fn contains(list: &[String], value: &str) -> bool {
    list.iter().any(|s| s.eq_ignore_ascii_case(value))
}

fn enabled_for(settings: &AppSettings, name: &str, id: Option<&str>) -> bool {
    contains(&settings.keep_alive_distros, name)
        || id.is_some_and(|id| contains(&settings.keep_alive_distro_ids, id))
}

fn change_choice(settings: &mut AppSettings, name: &str, id: &str, enabled: bool) {
    settings
        .keep_alive_distros
        .retain(|n| !n.eq_ignore_ascii_case(name));
    settings
        .keep_alive_distro_ids
        .retain(|i| !i.eq_ignore_ascii_case(id));
    if enabled {
        settings.keep_alive_distro_ids.push(id.to_string());
    }
}

/// Pin choices from early, name-only settings before changing the registration.
/// A failed migration must leave the original registration intact.
pub(crate) fn pin_before_change(name: &str, id: &str) -> Result<(), WslError> {
    let saved = settings::try_get_settings().map_err(WslError::CommandFailed)?;
    if !contains(&saved.keep_alive_distros, name) {
        return Ok(());
    }
    settings::mutate_settings(|s| change_choice(s, name, id, true))
        .map(|_| ())
        .map_err(|e| {
            WslError::CommandFailed(format!("Could not save the Keep running choice: {e}"))
        })
}

/// An orphaned ID can never select a new registration with the same name.
/// Report a cleanup failure even though the unregistration already succeeded.
pub(crate) fn forget_registration(name: &str, id: &str) -> Result<(), WslError> {
    if !contains(&get_settings().keep_alive_distro_ids, id) {
        return Ok(());
    }
    settings::mutate_settings(|s| change_choice(s, name, id, false))
        .map(|_| ())
        .map_err(|e| {
            WslError::CommandFailed(format!(
                "'{name}' was deleted, but its saved Keep running entry could not be removed: {e}"
            ))
        })
}

/// Query WSL outside the lifecycle lock. If another operation took the lock
/// while the query ran, discard stale results rather than queueing a launch
/// behind it. No process output is awaited while holding the gate.
fn checked_state(
    name: &str,
    epoch: Epoch,
    mut query: impl FnMut() -> Result<bool, WslError>,
) -> Result<(MutexGuard<'static, ()>, bool), WslError> {
    loop {
        if !epoch_matches(name, epoch) {
            return Err(WslError::CommandFailed(cancelled(name)));
        }
        let running = query()?;
        let guard = match LIFECYCLE.try_lock() {
            Ok(guard) => guard,
            Err(TryLockError::Poisoned(err)) => err.into_inner(),
            Err(TryLockError::WouldBlock) => {
                drop(lock_lifecycle());
                continue;
            }
        };
        if !epoch_matches(name, epoch) {
            return Err(WslError::CommandFailed(cancelled(name)));
        }
        return Ok((guard, running));
    }
}

fn verify_registration(name: &str, id: &str) -> Result<(), WslError> {
    if crate::metadata::get_distro_id_by_name(name)
        .is_some_and(|actual| actual.eq_ignore_ascii_case(id))
    {
        Ok(())
    } else {
        Err(WslError::DistroNotFound(name.to_string()))
    }
}

/// Hold only through spawning the guest process. A query based solely on a
/// previous inventory can inadvertently restart a distribution.
pub(crate) fn running_guard(
    name: &str,
    id: Option<&str>,
    epoch: Epoch,
) -> Result<MutexGuard<'static, ()>, WslError> {
    let (guard, running) =
        checked_state(name, epoch, || crate::wsl::distribution_is_running(name))?;
    if !running {
        return Err(WslError::CommandFailed(format!(
            "Distribution '{name}' is stopped"
        )));
    }
    if let Some(id) = id {
        verify_registration(name, id)?;
    }
    Ok(guard)
}

fn prepare_client(name: &str, id: Option<&str>) -> Command {
    let mut command = wsl_command(&get_executable_paths().wsl);
    command
        .args(keep_alive_args(name, id))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    command
}

/// Preparing the client may probe WSL's version. Neither this nor the running
/// check may block Stop, Force Shutdown, or an unrelated switch change.
fn prepare_hold(
    name: &str,
    id: Option<&str>,
    epoch: Epoch,
    prepare: impl FnOnce() -> Command,
) -> Result<(MutexGuard<'static, ()>, Option<Command>), WslError> {
    let command = prepare();
    let (guard, running) =
        checked_state(name, epoch, || crate::wsl::distribution_is_running(name))?;
    if let Some(id) = id {
        verify_registration(name, id)?;
    }
    Ok((guard, running.then_some(command)))
}

/// Save once, only after successful preparation and attachment. If saving
/// fails, release only a client created by this request. A failed disable
/// must leave both the old setting and its client intact.
fn apply_toggle(
    name: &str,
    enabled: bool,
    save: impl FnOnce(bool) -> Result<(), String>,
    attach_if_running: impl FnOnce() -> Result<bool, String>,
) -> Result<(), String> {
    let attached = enabled && attach_if_running()?;
    if let Err(error) = save(enabled) {
        if attached {
            release(name);
        }
        return Err(error);
    }
    if !enabled {
        release(name);
    }
    Ok(())
}

/// Use the ID from the displayed card. Looking it up solely by name here
/// could opt a replacement registration in from an obsolete dashboard.
pub fn set_enabled(name: &str, id: Option<&str>, enabled: bool) -> Result<(), String> {
    let id = id.ok_or_else(|| format!(
        "Could not verify the registration of '{name}'. Refresh the distribution list and try again."
    ))?;
    let epoch = capture_epoch(name);
    let (_guard, command) = if enabled {
        // Always ask --running, even if the localized inventory said Unknown.
        // A failed running-state query must not persist a preference.
        prepare_hold(name, Some(id), epoch, || prepare_client(name, Some(id)))?
    } else {
        let guard = lock_lifecycle();
        if !epoch_matches(name, epoch) {
            return Err(cancelled(name));
        }
        verify_registration(name, id)?;
        (guard, None)
    };
    apply_toggle(
        name,
        enabled,
        |value| settings::mutate_settings(|s| change_choice(s, name, id, value)).map(|_| ()),
        || match command {
            Some(command) if !is_mock_mode() => attach(name, command, epoch),
            _ => Ok(false),
        },
    )
}

pub struct InventoryEpochs {
    global: u64,
    local: HashMap<String, u64>,
}

impl InventoryEpochs {
    fn for_name(&self, name: &str) -> Epoch {
        Epoch {
            global: self.global,
            local: self.local.get(&name_key(name)).copied().unwrap_or(0),
        }
    }
}

/// Snapshot before listing, including distributions without a saved switch.
/// A slow first attachment can make any later row stale.
pub fn capture_inventory_epochs() -> InventoryEpochs {
    InventoryEpochs {
        global: GLOBAL_EPOCH.load(Ordering::SeqCst),
        local: LOCAL_EPOCH
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone(),
    }
}

fn held(name: &str) -> bool {
    let mut sessions = KEEP_ALIVE.lock().unwrap_or_else(|e| e.into_inner());
    reap_finished(&mut sessions);
    sessions.contains_key(&name_key(name))
}

pub fn reconcile(distros: &mut [Distribution], epochs: &InventoryEpochs) {
    if is_mock_mode() {
        return;
    }
    let settings = get_settings();
    reconcile_with(
        distros,
        epochs,
        |d, epoch| {
            if !enabled_for(&settings, &d.name, d.id.as_deref()) || held(&d.name) {
                return Ok(Hold::Skipped);
            }
            hold_running(&d.name, d.id.as_deref(), epoch)
        },
        crate::wsl::list_running_distribution_names,
    );
}

enum Hold {
    Skipped,
    Running,
    Stopped,
}

/// A fresh negative result must reach the caller. After a slow attachment
/// other rows can also be out of date, even those without a saved switch.
/// Normal polls with no new holds do not run another WSL command.
fn reconcile_with(
    distros: &mut [Distribution],
    epochs: &InventoryEpochs,
    mut check: impl FnMut(&Distribution, Epoch) -> Result<Hold, String>,
    refresh: impl FnOnce() -> Result<Vec<String>, WslError>,
) {
    let mut changed = false;
    for distro in distros
        .iter_mut()
        .filter(|d| d.state == DistroState::Running)
    {
        let epoch = epochs.for_name(&distro.name);
        if !epoch_matches(&distro.name, epoch) {
            changed = true;
            continue;
        }
        match check(distro, epoch) {
            Ok(Hold::Skipped) => continue,
            Ok(Hold::Running) => {}
            Ok(Hold::Stopped) => distro.state = DistroState::Stopped,
            Err(e) => log::debug!("Keep-alive reconcile for '{}': {}", distro.name, e),
        }
        changed = true;
    }
    let running = changed.then(refresh).and_then(Result::ok);
    for distro in distros
        .iter_mut()
        .filter(|d| d.state == DistroState::Running)
    {
        if running
            .as_ref()
            .is_some_and(|names| !contains(names, &distro.name))
        {
            distro.state = DistroState::Stopped;
        } else if !epoch_matches(&distro.name, epochs.for_name(&distro.name)) {
            // A stop and a disabled switch both invalidate work. Neither
            // proves a successful shutdown without the running list.
            distro.state = DistroState::Unknown;
        }
    }
}

/// Called after an explicit start. Resolve missing IDs from the registry for
/// launch paths (including tray actions) that only know a name.
pub fn keep_alive(name: &str, id: Option<&str>, epoch: Epoch) -> Result<(), String> {
    if is_mock_mode() {
        return Ok(());
    }
    let settings = get_settings();
    let resolved = if id.is_none() && !settings.keep_alive_distro_ids.is_empty() {
        crate::metadata::get_distro_id_by_name(name)
    } else {
        None
    };
    let id = id.or(resolved.as_deref());
    if enabled_for(&settings, name, id) && !held(name) {
        hold_running(name, id, epoch)?;
    }
    Ok(())
}

fn hold_running(name: &str, id: Option<&str>, epoch: Epoch) -> Result<Hold, String> {
    let (_guard, command) = prepare_hold(name, id, epoch, || prepare_client(name, id))?;
    let Some(command) = command else {
        return Ok(Hold::Stopped);
    };
    if !enabled_for(&get_settings(), name, id) {
        return Err(cancelled(name));
    }
    attach(name, command, epoch)?;
    Ok(Hold::Running)
}

/// Caller holds LIFECYCLE. Return whether we created a new client.
fn attach(distro: &str, mut command: Command, epoch: Epoch) -> Result<bool, String> {
    let key = name_key(distro);
    if !epoch_matches(distro, epoch) {
        return Err(cancelled(distro));
    }
    if held(distro) {
        return Ok(false);
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("failed to start keep-alive for '{}': {}", distro, e))?;
    #[cfg(windows)]
    if let Err(error) = job_object::attach(&child) {
        terminate_client(child);
        return Err(error);
    }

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
            Ok(true)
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

struct Observer {
    key: String,
    child: Weak<Mutex<Child>>,
}

/// Register only read-only guest probes while the launch guard is still held.
/// A spawned wsl.exe may not yet have submitted its request to the service.
/// Stop must reap it before terminating the guest, without waiting for the
/// normal command timeout or interrupting an explicit user command.
pub(crate) fn register_observer(
    name: &str,
    epoch: Epoch,
    child: &Arc<Mutex<Child>>,
) -> Result<(), WslError> {
    let mut observers = OBSERVERS.lock().unwrap_or_else(|e| e.into_inner());
    if !epoch_matches(name, epoch) {
        terminate_process(&mut child.lock().unwrap_or_else(|e| e.into_inner()));
        return Err(WslError::CommandFailed(cancelled(name)));
    }
    observers.retain(|observer| observer.child.strong_count() > 0);
    observers.push(Observer {
        key: name_key(name),
        child: Arc::downgrade(child),
    });
    Ok(())
}

fn cancel_observers(distro: Option<&str>) {
    let key = distro.map(name_key);
    let mut observers = OBSERVERS.lock().unwrap_or_else(|e| e.into_inner());
    observers.retain(|observer| {
        let Some(child) = observer.child.upgrade() else {
            return false;
        };
        if key.as_ref().is_some_and(|key| key != &observer.key) {
            return true;
        }
        terminate_process(&mut child.lock().unwrap_or_else(|e| e.into_inner()));
        false
    });
}

fn terminate_client(mut child: Child) {
    terminate_process(&mut child);
}

fn terminate_process(child: &mut Child) {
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
    cancel_observers(Some(distro));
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
    cancel_observers(None);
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
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::process::Child;

    use lazy_static::lazy_static;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    fn create() -> Result<OwnedHandle, String> {
        // SAFETY: CreateJobObjectW returns a new handle, owned here until
        // process exit. The information buffer is valid for the entire call.
        unsafe {
            let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if raw.is_null() {
                return Err(format!(
                    "Could not create keep-alive job object: {}",
                    std::io::Error::last_os_error()
                ));
            }
            let handle = OwnedHandle::from_raw_handle(raw);
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                handle.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const core::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) == 0
            {
                return Err(format!(
                    "Could not configure keep-alive job object: {}",
                    std::io::Error::last_os_error()
                ));
            }
            Ok(handle)
        }
    }

    lazy_static! {
        static ref KEEP_ALIVE_JOB: Result<OwnedHandle, String> = create();
    }

    pub(super) fn attach(child: &Child) -> Result<(), String> {
        let job = KEEP_ALIVE_JOB.as_ref().map_err(Clone::clone)?;
        // SAFETY: both handles are valid for the duration of the call.
        let ok = unsafe { AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) };
        if ok == 0 {
            return Err(format!(
                "Could not attach keep-alive client to job object: {}",
                std::io::Error::last_os_error()
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unreadable_choices_block_changes_even_when_the_dashboard_uses_defaults() {
        // Settings are cached for the process lifetime. Run this startup
        // scenario separately without changing the other tests' profile.
        const CHILD: &str = "WSL_UI_TEST_UNREADABLE_CHOICES";
        if std::env::var_os(CHILD).is_some() {
            assert!(get_settings().keep_alive_distros.is_empty());
            let error = pin_before_change("Debian", "{mock}").unwrap_err();
            assert!(error.to_string().contains("settings.json"));
            return;
        }
        let profile = tempfile::tempdir().unwrap();
        let folder = profile.path().join(crate::constants::APP_NAME);
        std::fs::create_dir(&folder).unwrap();
        let path = folder.join(crate::constants::CONFIG_FILE_SETTINGS);
        let incomplete = br#"{"keepAliveDistros":["Debian"]"#;
        std::fs::write(&path, incomplete).unwrap();
        let output = Command::new(std::env::current_exe().unwrap())
            .env("LOCALAPPDATA", profile.path())
            .env(CHILD, "1")
            .arg("--exact")
            .arg(std::thread::current().name().unwrap())
            .output()
            .unwrap();
        let report = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && report.contains("1 passed"),
            "{report}"
        );
        assert_eq!(std::fs::read(path).unwrap(), incomplete);
    }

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
    fn a_failed_probe_must_never_expose_an_enabled_preference() {
        let mut writes = Vec::new();
        let result = apply_toggle(
            "No-Provisional-Preference",
            true,
            |value| {
                writes.push(value);
                Ok(())
            },
            || Err("Inventory timeout".into()),
        );
        assert_eq!(result.unwrap_err(), "Inventory timeout");
        assert!(
            writes.is_empty(),
            "transient choices reached disk: {writes:?}"
        );
    }

    #[test]
    fn save_failure_releases_only_a_new_client() {
        for (name, enabled, created) in [
            ("Failed-Write", true, true),
            ("Existing-Client", true, false),
            ("Failed-Disable", false, false),
        ] {
            let before = capture_epoch(name).local;
            let error = apply_toggle(
                name,
                enabled,
                |_| Err("Disk full".into()),
                || {
                    assert!(enabled);
                    Ok(created)
                },
            )
            .unwrap_err();
            assert_eq!(error, "Disk full");
            assert_eq!(capture_epoch(name).local != before, created);
        }
    }

    #[test]
    fn saved_registration_follows_rename_but_not_a_replacement() {
        let mut settings: AppSettings =
            serde_json::from_str(include_str!("../resources/default-settings.json")).unwrap();
        settings.keep_alive_distros = vec!["Debian".into(), "Old".into()];
        change_choice(&mut settings, "OLD", "{A}", true);
        change_choice(&mut settings, "Old", "{a}", true);
        assert_eq!(settings.keep_alive_distros, ["Debian"]);
        assert_eq!(settings.keep_alive_distro_ids.len(), 1);
        assert!(enabled_for(&settings, "New", Some("{A}")));
        assert!(!enabled_for(&settings, "Old", Some("{B}")));
        assert!(!enabled_for(&settings, "Old", None));
        change_choice(&mut settings, "New", "{A}", false);
        assert!(!enabled_for(&settings, "New", Some("{A}")));
        assert!(enabled_for(&settings, "debian", None));
    }

    fn running(name: &str) -> Distribution {
        Distribution {
            name: name.into(),
            id: None,
            state: DistroState::Running,
            version: 2,
            is_default: false,
            location: None,
        }
    }

    #[test]
    fn slow_first_hold_does_not_return_a_stale_running_row() {
        let epochs = capture_inventory_epochs();
        let mut distros = [
            running("First"),
            running("External"),
            running("Stopped-In-App"),
            running("Unmarked"),
        ];
        let mut visited = Vec::new();
        reconcile_with(
            &mut distros,
            &epochs,
            |distro, _| {
                visited.push(distro.name.clone());
                match distro.name.as_str() {
                    "First" => {
                        release("Stopped-In-App");
                        Ok(Hold::Running)
                    }
                    "External" => {
                        release("First"); // a stop can invalidate a previously checked row
                        Ok(Hold::Stopped)
                    }
                    _ => Ok(Hold::Skipped),
                }
            },
            || Ok(vec![]),
        );
        assert_eq!(visited, ["First", "External", "Unmarked"]);
        assert!(distros.iter().all(|d| d.state == DistroState::Stopped));
    }

    #[test]
    fn an_unchanged_poll_does_not_query_wsl_a_second_time() {
        let mut rows = [running("Already-Held")];
        reconcile_with(
            &mut rows,
            &capture_inventory_epochs(),
            |_, _| Ok(Hold::Skipped),
            || panic!("no extra WSL call expected"),
        );
        assert_eq!(rows[0].state, DistroState::Running);
    }

    #[test]
    fn slow_version_probe_does_not_own_the_shutdown_lock() {
        use std::sync::mpsc;
        let name = "Version-Probe";
        let before = capture_epoch(name);
        let (entered, wait_for_probe) = mpsc::channel();
        let (resume, wait_for_release) = mpsc::channel();
        let pending = std::thread::spawn(move || {
            prepare_hold(name, Some("{id}"), before, || {
                entered.send(()).unwrap();
                wait_for_release
                    .recv_timeout(Duration::from_secs(5))
                    .unwrap();
                Command::new("never-spawned")
            })
            .is_err()
        });
        wait_for_probe.recv_timeout(Duration::from_secs(5)).unwrap();
        {
            let _gate = lock_lifecycle();
            release(name);
        }
        resume.send(()).unwrap();
        assert!(pending.join().unwrap());
    }

    #[test]
    fn a_stop_during_a_running_check_cancels_guest_launch() {
        let name = "Queued-Guest";
        let result = checked_state(name, capture_epoch(name), || {
            let _gate = lock_lifecycle();
            release(name);
            Ok(true)
        });
        assert!(result.is_err());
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
        let registration = crate::metadata::get_distro_id_by_name(&name).unwrap();
        assert!(
            commands::set_keep_alive_distro(name.clone(), Some("{stale}".into()), true)
                .await
                .is_err()
        );
        assert!(get_settings().keep_alive_distro_ids.is_empty());
        commands::set_keep_alive_distro(name.clone(), Some(registration.clone()), true)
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
        let enabled = || enabled_for(&get_settings(), &name, Some(&registration));
        assert!(enabled(), "an old settings form erased the switch");

        WslService::start_distribution(&name, None).unwrap();
        tokio::time::sleep(Duration::from_secs(25)).await;
        assert!(
            running(),
            "the session must outlive the default idle timeout"
        );
        let os = WslService::get_distribution_os_info(&name, None).unwrap();
        assert!(os.contains("Alpine"), "unexpected disposable rootfs: {os}");
        let stats =
            crate::wsl::resources::get_distro_resource_usage(&name, Some(&registration)).unwrap();
        assert!(stats.memory_used_bytes > 0);
        let epochs = capture_inventory_epochs();
        let mut before_stop = WslService::list_distributions().unwrap();
        let query_name = name.clone();
        let query = tokio::task::spawn_blocking(move || {
            crate::wsl::executor::wsl_executor().exec_if_running(&query_name, None, "sleep 12", 15)
        });
        let deadline = std::time::Instant::now() + Duration::from_secs(6);
        while !OBSERVERS
            .lock()
            .unwrap()
            .iter()
            .any(|observer| observer.key == name_key(&name) && observer.child.strong_count() > 0)
        {
            assert!(
                std::time::Instant::now() < deadline,
                "guest query did not start"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        WslService::stop_distribution(&name).unwrap();
        assert!(
            matches!(query.await.unwrap(), Err(WslError::CommandFailed(e)) if e.contains("cancelled"))
        );
        reconcile(&mut before_stop, &epochs);
        assert!(!running(), "a stale poll revived the stopped distribution");
        assert!(before_stop
            .iter()
            .any(|d| d.name == name && d.state != DistroState::Running));
        assert!(WslService::get_distribution_os_info(&name, None).is_err());
        assert!(
            crate::wsl::resources::get_distro_resource_usage(&name, Some(&registration)).is_err()
        );
        assert!(
            !running(),
            "a delayed background query revived the stopped distribution"
        );

        let id = before_stop
            .iter()
            .find(|d| d.name == name)
            .unwrap()
            .id
            .as_deref();
        WslService::start_distribution(&name, id).unwrap();
        assert!(KEEP_ALIVE.lock().unwrap().contains_key(&name_key(&name)));
        commands::set_keep_alive_distro(name.to_lowercase(), Some(registration.clone()), false)
            .await
            .unwrap();
        assert!(!enabled());
        assert!(KEEP_ALIVE.lock().unwrap().is_empty());

        // A write failure after attaching must release the real client and
        // leave no choice for a later inventory to re-attach.
        let epoch = capture_epoch(&name);
        let (guard, command) =
            prepare_hold(&name, id, epoch, || prepare_client(&name, id)).unwrap();
        let failed = apply_toggle(
            &name,
            true,
            |_| Err("Disk full".into()),
            || attach(&name, command.unwrap(), epoch),
        );
        drop(guard);
        assert_eq!(failed.unwrap_err(), "Disk full");
        assert!(!enabled());
        assert!(KEEP_ALIVE.lock().unwrap().is_empty());
        commands::list_distributions().await.unwrap();
        tokio::time::sleep(Duration::from_secs(25)).await;
        assert!(!running(), "the failed write must let WSL idle again");

        // Keep our own handle to the process so removal from the map alone
        // cannot satisfy the exit assertion.
        use std::os::windows::io::{AsHandle, AsRawHandle};
        use windows_sys::Win32::{
            Foundation::WAIT_OBJECT_0, System::Threading::WaitForSingleObject,
        };
        commands::set_keep_alive_distro(name.clone(), Some(registration), true)
            .await
            .unwrap();
        WslService::start_distribution(&name, id).unwrap();
        let client = KEEP_ALIVE.lock().unwrap()[&name_key(&name)]
            .as_handle()
            .try_clone_to_owned()
            .unwrap();
        release_all();
        // SAFETY: the cloned process handle remains open until after the wait.
        assert_eq!(
            unsafe { WaitForSingleObject(client.as_raw_handle(), 1000) },
            WAIT_OBJECT_0
        );
        tokio::time::sleep(Duration::from_secs(25)).await;
        assert!(!running(), "the exit path must let WSL idle again");
    }

    #[cfg(windows)]
    #[test]
    fn stop_cancels_only_in_flight_probes_for_that_distribution() {
        let name = "Delayed-Probe";
        let child = crate::utils::hidden_command("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Start-Sleep -Seconds 5",
            ])
            .spawn()
            .unwrap();
        let probe = Arc::new(Mutex::new(child));
        let epoch = capture_epoch(name);
        register_observer(name, epoch, &probe).unwrap();
        release("Unrelated-Stop");
        assert!(check_observer(name, epoch).is_ok());
        assert!(probe.lock().unwrap().try_wait().unwrap().is_none());
        release("delayed-probe");
        assert!(check_observer(name, epoch).is_err());
        assert!(probe.lock().unwrap().try_wait().unwrap().is_some());
    }

    #[test]
    fn epoch_is_scoped_per_distro_then_invalidated_globally() {
        let a = capture_epoch("Epoch-Scope-A");
        let b = capture_epoch("Epoch-Scope-B");
        bump_local("epoch-scope-a");
        assert!(!epoch_matches("Epoch-Scope-A", a));
        assert!(epoch_matches("Epoch-Scope-B", b));
        // Simulate a snapshot taken before a global shutdown without
        // invalidating other tests' concurrently captured epochs.
        let stale = Epoch {
            global: b.global.wrapping_sub(1),
            ..b
        };
        assert!(!epoch_matches("Epoch-Scope-B", stale));
    }
}
