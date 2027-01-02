//! Real WSL command executor - calls actual wsl.exe

use std::process::Stdio;
use std::time::Duration;
use log::{debug, error};
use wsl_core::decode_wsl_output;

use super::{CommandOutput, WslCommandExecutor};
use crate::keepalive::{capture_epoch, running_guard, Epoch};
use crate::settings::{get_executable_paths, get_timeout_config};
use crate::utils::{redact_argv_for_log, wsl_command};
use crate::wsl::executor::supports_distribution_id;
use crate::wsl::types::{WslError, WslPreflightStatus};

/// Extract WSL version from `wsl --version` output
/// The output format is like:
/// WSL version: 2.3.26.0
/// Kernel version: 5.15.167.4-1
/// ...
fn extract_wsl_version(output: &str) -> Option<String> {
    // Strip BOM that appears when decoding UTF-16 LE WSL output on non-English locales.
    // Without this, the first line starts with '\u{FEFF}' and starts_with("wsl") fails.
    let output = output.trim_start_matches('\u{FEFF}');
    for line in output.lines() {
        let line = line.trim();
        // Handle both "WSL version:" and "WSL バージョン:" (Japanese) etc.
        if line.to_lowercase().starts_with("wsl") && line.contains(':') {
            if let Some(version) = line.split(':').nth(1) {
                let version = version.trim();
                if !version.is_empty() {
                    return Some(version.to_string());
                }
            }
        }
    }
    None
}

/// Secret masking for the debug log lives in `crate::utils`
/// (`redact_secrets_for_log`, `redact_argv_for_log`) so the Docker create path
/// and the command logger cannot drift apart.

fn with_distro_ip_fallback<F>(
    system_result: Result<CommandOutput, WslError>,
    fallback: F,
) -> Result<CommandOutput, WslError>
where
    F: FnOnce() -> Result<CommandOutput, WslError>,
{
    match system_result {
        Ok(output) if output.success && !output.stdout.trim().is_empty() => Ok(output),
        _ => fallback(),
    }
}

/// Locale-independent check that the configured WSL executable exists on disk.
/// Bare command names (the default setting is just "wsl") are resolved against
/// PATH the way CreateProcess does; explicit paths are checked directly.
fn executable_exists_on_disk(configured: &str) -> bool {
    let path = std::path::Path::new(configured);
    let has_extension = path.extension().is_some();

    if configured.contains('\\') || configured.contains('/') {
        return path.is_file() || (!has_extension && path.with_extension("exe").is_file());
    }

    // Bare command name: search PATH. wsl.exe lives in System32 or the
    // WindowsApps alias directory, both of which are on PATH.
    let file_name = if has_extension {
        configured.to_string()
    } else {
        format!("{}.exe", configured)
    };
    std::env::var_os("PATH")
        .map(|dirs| std::env::split_paths(&dirs).any(|dir| dir.join(&file_name).is_file()))
        .unwrap_or(false)
}

/// Classify a preflight command failure (spawn/wait error) into a preflight
/// status. GH #102: the human-readable part of a spawn failure comes from
/// FormatMessageW and is localized (e.g. "系统找不到指定的文件。" on zh-CN), so
/// English phrases alone misfire on non-English Windows. Locale-independent
/// signals are checked first: WSL hex error codes, the stable "(os error N)"
/// suffix Rust appends to io::Error text (2 = ERROR_FILE_NOT_FOUND,
/// 3 = ERROR_PATH_NOT_FOUND), and whether the executable exists on disk.
fn classify_preflight_command_failure(
    msg: &str,
    wsl_exists_on_disk: bool,
    configured_path: &str,
) -> WslPreflightStatus {
    let msg_lower = msg.to_lowercase();

    // WSL hex error codes are locale-independent; if present, wsl.exe ran.
    if msg_lower.contains("0x8007019e") {
        return WslPreflightStatus::FeatureDisabled {
            error_code: "0x8007019e".to_string(),
        };
    }
    if msg_lower.contains("0x80370102") {
        return WslPreflightStatus::VirtualizationDisabled {
            error_code: "0x80370102".to_string(),
        };
    }

    let not_found_by_os_code =
        msg_lower.contains("(os error 2)") || msg_lower.contains("(os error 3)");

    // English phrases kept as a fallback for messages that did not come from
    // io::Error (e.g. shell-produced text).
    let not_found_by_english_text = msg_lower.contains("not found")
        || msg_lower.contains("not recognized")
        || msg_lower.contains("cannot find")
        || msg_lower.contains("no such file")
        || msg_lower.contains("system cannot find");

    // Final locale-independent net: a spawn failure while the configured
    // executable is absent from disk means WSL is not installed, whatever the
    // localized message says.
    if not_found_by_os_code || not_found_by_english_text || !wsl_exists_on_disk {
        return WslPreflightStatus::NotInstalled {
            configured_path: configured_path.to_string(),
        };
    }

    WslPreflightStatus::Unknown {
        message: msg.to_string(),
    }
}

fn mount_disk_args(
    disk: &str, vhd: bool, bare: bool, name: Option<&str>,
    fs_type: Option<&str>, options: Option<&str>, partition: Option<u32>,
) -> Vec<String> {
    let mut args = vec!["--mount", disk];
    if vhd {
        args.push("--vhd");
    }
    if bare {
        args.push("--bare");
    }
    for (flag, value) in [("--name", name), ("--type", fs_type), ("--options", options)] {
        if let Some(value) = value {
            args.extend([flag, value]);
        }
    }
    let partition = partition.map(|value| value.to_string());
    if let Some(ref partition) = partition {
        args.extend(["--partition", partition.as_str()]);
    }
    args.into_iter().map(String::from).collect()
}

/// Real implementation that calls wsl.exe
pub struct RealWslExecutor;

/// Killing a client while WSL is writing a VHD or archive can interrupt or
/// orphan the operation. These commands must be allowed to finish naturally.
fn command_timeout(args: &[&str], requested: Duration) -> Option<Duration> {
    match args.first().copied() {
        Some("--install" | "--import" | "--import-in-place" | "--export" | "--set-version") => None,
        Some("--manage") if args.get(2).is_some_and(|flag|
            matches!(*flag, "--move" | "--resize" | "--set-sparse")) => None,
        _ => Some(requested),
    }
}

impl RealWslExecutor {
    pub fn new() -> Self {
        Self
    }

    /// Get the default timeout from settings
    fn default_timeout(&self) -> Duration {
        Duration::from_secs(get_timeout_config().default_secs)
    }

    /// Get the quick timeout from settings
    fn quick_timeout(&self) -> Duration {
        Duration::from_secs(get_timeout_config().quick_secs)
    }

    /// Get the long timeout from settings
    fn long_timeout(&self) -> Duration {
        Duration::from_secs(get_timeout_config().long_secs)
    }

    /// Execute a WSL command with default timeout
    fn execute(&self, args: &[&str]) -> Result<CommandOutput, WslError> {
        self.execute_with_timeout(args, self.default_timeout())
    }

    /// Execute a WSL command with custom timeout
    fn execute_with_timeout(&self, args: &[&str], timeout: Duration) -> Result<CommandOutput, WslError> {
        self.execute_checked(args, timeout, None)
    }

    fn execute_checked(
        &self,
        args: &[&str],
        timeout: Duration,
        observe: Option<(&str, Option<&str>, Epoch)>,
    ) -> Result<CommandOutput, WslError> {
        let deadline = command_timeout(args, timeout);
        debug!(
            "Executing WSL command: {:?}",
            redact_argv_for_log(args)
        );

        let paths = get_executable_paths();
        let mut command = wsl_command(&paths.wsl);
        command.args(args).stdout(Stdio::piped()).stderr(Stdio::piped());
        let guard = observe.map(|(name, id, epoch)| running_guard(name, id, epoch)).transpose()?;
        let child = command.spawn()
            .map_err(|e| {
                error!("Failed to spawn WSL command: {}", e);
                WslError::CommandFailed(e.to_string())
            })?;
        let child = std::sync::Arc::new(std::sync::Mutex::new(child));
        if let Some((name, _, epoch)) = observe {
            crate::keepalive::register_observer(name, epoch, &child)?;
        }
        drop(guard);

        let (status, stdout, stderr) = Self::collect_child(child, deadline, timeout)?;

        if let Some((name, _, epoch)) = observe {
            crate::keepalive::check_observer(name, epoch)?;
        }

        if !status.success() {
            debug!("WSL command returned non-zero: {}", stderr);
        }

        Ok(CommandOutput {
            stdout,
            stderr,
            success: status.success(),
        })
    }

    /// Same as `execute_with_timeout`, but the child's stdin is piped and fed
    /// `input` on a helper thread (so a large payload cannot deadlock against
    /// the stdout/stderr drains). The writer half is dropped afterwards, which
    /// makes the child see EOF.
    fn execute_with_stdin(
        &self,
        args: &[&str],
        input: &[u8],
        timeout: Duration,
    ) -> Result<CommandOutput, WslError> {
        let deadline = command_timeout(args, timeout);
        debug!(
            "Executing WSL command with stdin: {:?}",
            redact_argv_for_log(args)
        );

        let paths = get_executable_paths();
        let mut child = wsl_command(&paths.wsl)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| {
                error!("Failed to spawn WSL command: {}", e);
                WslError::CommandFailed(e.to_string())
            })?;
        if let Some(mut stdin) = child.stdin.take() {
            if input.is_empty() {
                // Closing the writer here is what gives the child EOF. A helper
                // thread only matters for a payload large enough to fill the pipe
                // buffer while the output drains, and `exec_program_with_stdin` is
                // most often called with no input at all.
                drop(stdin);
            } else {
                let data = input.to_vec();
                std::thread::spawn(move || {
                    use std::io::Write;
                    let _ = stdin.write_all(&data);
                    let _ = stdin.flush();
                });
            }
        }
        let child = std::sync::Arc::new(std::sync::Mutex::new(child));
        let (status, stdout, stderr) = Self::collect_child(child, deadline, timeout)?;
        if !status.success() {
            debug!("WSL command returned non-zero: {}", stderr);
        }
        Ok(CommandOutput {
            stdout,
            stderr,
            success: status.success(),
        })
    }

    /// Drain both pipes on helper threads and wait for the child, killing it
    /// when the deadline passes. Shared by every spawn path so the pipe-drain
    /// and timeout rules stay in one place.
    fn collect_child(
        child: std::sync::Arc<std::sync::Mutex<std::process::Child>>,
        deadline: Option<Duration>,
        timeout: Duration,
    ) -> Result<(std::process::ExitStatus, String, String), WslError> {
        // Drain stdout and stderr in background threads to prevent pipe buffer
        // deadlock: if the child writes more than the OS pipe buffer (~4 KB) and
        // the parent is not reading, the child blocks indefinitely and never exits.
        let mut stdout_pipe = child.lock().unwrap_or_else(|e| e.into_inner()).stdout.take();
        let mut stderr_pipe = child.lock().unwrap_or_else(|e| e.into_inner()).stderr.take();

        let stdout_thread = std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(ref mut pipe) = stdout_pipe {
                use std::io::Read;
                let _ = pipe.read_to_end(&mut buf);
            }
            buf
        });

        let stderr_thread = std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(ref mut pipe) = stderr_pipe {
                use std::io::Read;
                let _ = pipe.read_to_end(&mut buf);
            }
            buf
        });

        let start = std::time::Instant::now();

        let status = loop {
            let status = child.lock().unwrap_or_else(|e| e.into_inner()).try_wait();
            match status {
                Ok(Some(status)) => break status,
                Ok(None) => {
                    if deadline.is_some_and(|limit| start.elapsed() > limit) {
                        let _ = child.lock().unwrap_or_else(|e| e.into_inner()).kill();
                        // Join reader threads so they clean up; they should exit
                        // quickly now that the child process has been killed.
                        let _ = stdout_thread.join();
                        let _ = stderr_thread.join();
                        error!("WSL command timed out after {} seconds", timeout.as_secs());
                        return Err(WslError::Timeout(
                            "WSL did not respond before the command timeout. Check for ongoing WSL operations before restarting it.".into()
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(e) => {
                    let _ = stdout_thread.join();
                    let _ = stderr_thread.join();
                    error!("Error waiting for WSL command: {}", e);
                    return Err(WslError::CommandFailed(e.to_string()));
                }
            }
        };

        let stdout_bytes = stdout_thread.join().unwrap_or_default();
        let stderr_bytes = stderr_thread.join().unwrap_or_default();
        Ok((status, decode_wsl_output(&stdout_bytes), decode_wsl_output(&stderr_bytes)))
    }

    /// Execute a long-running command (like install, export) with extended timeout
    fn execute_long(&self, args: &[&str]) -> Result<CommandOutput, WslError> {
        self.execute_with_timeout(args, self.long_timeout())
    }
}

impl Default for RealWslExecutor {
    fn default() -> Self {
        Self::new()
    }
}

impl WslCommandExecutor for RealWslExecutor {
    fn list_verbose(&self) -> Result<CommandOutput, WslError> {
        self.execute_with_timeout(&["--list", "--verbose"], self.quick_timeout())
    }

    fn list_running(&self) -> Result<CommandOutput, WslError> {
        self.execute_with_timeout(
            &["--list", "--running", "--quiet"],
            self.quick_timeout(),
        )
    }

    fn list_quiet(&self, include_all: bool) -> Result<CommandOutput, WslError> {
        let args: &[&str] = if include_all {
            &["--list", "--all", "--quiet"]
        } else {
            &["--list", "--quiet"]
        };
        self.execute_with_timeout(args, self.quick_timeout())
    }

    fn list_online(&self) -> Result<CommandOutput, WslError> {
        self.execute(&["--list", "--online"])
    }

    fn start(&self, distro: &str, id: Option<&str>) -> Result<CommandOutput, WslError> {
        // Run a quick command to start the distro
        // Use --distribution-id if available and supported for more reliable identification
        match id.filter(|_| supports_distribution_id()) {
            Some(guid) => self.execute(&["--distribution-id", guid, "--", "echo", "started"]),
            None => self.execute(&["-d", distro, "--", "echo", "started"]),
        }
    }

    fn terminate(&self, distro: &str) -> Result<CommandOutput, WslError> {
        self.execute(&["--terminate", distro])
    }

    fn shutdown(&self) -> Result<CommandOutput, WslError> {
        self.execute(&["--shutdown"])
    }

    fn shutdown_force(&self) -> Result<CommandOutput, WslError> {
        self.execute(&["--shutdown", "--force"])
    }

    fn unregister(&self, distro: &str) -> Result<CommandOutput, WslError> {
        self.execute(&["--unregister", distro])
    }

    fn install(&self, distro: &str, name: Option<&str>, location: Option<&str>, no_launch: bool) -> Result<CommandOutput, WslError> {
        let mut args = vec!["--install", distro];

        if let Some(n) = name {
            args.push("--name");
            args.push(n);
        }
        if let Some(loc) = location {
            args.push("--location");
            args.push(loc);
        }
        if no_launch {
            args.push("--no-launch");
        }

        self.execute_long(&args)
    }

    fn import(&self, name: &str, location: &str, tarball: &str, version: Option<u8>) -> Result<CommandOutput, WslError> {
        let mut args = vec!["--import", name, location, tarball];
        let version_str;
        if let Some(v) = version {
            version_str = v.to_string();
            args.push("--version");
            args.push(&version_str);
        }
        self.execute_long(&args)
    }

    fn export(&self, distro: &str, file: &str, format: Option<&str>) -> Result<CommandOutput, WslError> {
        let mut args = vec!["--export", distro, file];
        if let Some(fmt) = format {
            args.push("--format");
            args.push(fmt);
        }
        self.execute_long(&args)
    }

    fn set_default(&self, distro: &str) -> Result<CommandOutput, WslError> {
        self.execute(&["--set-default", distro])
    }

    fn set_version(&self, distro: &str, version: u8) -> Result<CommandOutput, WslError> {
        let ver_str = version.to_string();
        // Version conversion can take several minutes (especially v1 → v2)
        self.execute_long(&["--set-version", distro, &ver_str])
    }

    fn set_sparse(&self, distro: &str, enabled: bool) -> Result<CommandOutput, WslError> {
        let val = if enabled { "true" } else { "false" };
        // Use --allow-unsafe as Microsoft has flagged sparse VHD support as potentially risky
        // The user has already been warned via the confirmation dialog before reaching here
        self.execute(&["--manage", distro, "--set-sparse", val, "--allow-unsafe"])
    }

    fn move_distro(&self, distro: &str, location: &str) -> Result<CommandOutput, WslError> {
        self.execute_long(&["--manage", distro, "--move", location])
    }

    fn resize(&self, distro: &str, size: &str) -> Result<CommandOutput, WslError> {
        self.execute(&["--manage", distro, "--resize", size])
    }

    fn set_default_user(&self, distro: &str, username: &str) -> Result<CommandOutput, WslError> {
        self.execute(&["--manage", distro, "--set-default-user", username])
    }

    fn mount_disk(&self, disk: &str, vhd: bool, bare: bool, name: Option<&str>,
                  fs_type: Option<&str>, options: Option<&str>, partition: Option<u32>) -> Result<CommandOutput, WslError> {
        let args = mount_disk_args(disk, vhd, bare, name, fs_type, options, partition);
        self.execute(&args.iter().map(String::as_str).collect::<Vec<_>>())
    }

    fn unmount_disk(&self, disk: Option<&str>) -> Result<CommandOutput, WslError> {
        match disk {
            Some(d) => self.execute(&["--unmount", d]),
            None => self.execute(&["--unmount"]),
        }
    }

    fn version(&self) -> Result<CommandOutput, WslError> {
        self.execute_with_timeout(&["--version"], self.quick_timeout())
    }

    fn status(&self) -> Result<CommandOutput, WslError> {
        self.execute_with_timeout(&["--status"], self.quick_timeout())
    }

    fn update(&self, pre_release: bool, current_version: Option<&str>) -> Result<CommandOutput, WslError> {
        use log::info;

        let paths = get_executable_paths();

        // Use provided version or fall back to fetching it
        let version_before = current_version.map(|s| s.to_string()).or_else(|| {
            self.version().ok().and_then(|v| extract_wsl_version(&v.stdout))
        });

        debug!("WSL version before update: {:?}", version_before);

        // Build the wsl update arguments
        let wsl_args = if pre_release {
            "--update --pre-release"
        } else {
            "--update"
        };

        // Use PowerShell to run wsl.exe with elevation via Start-Process -Verb RunAs
        // This brings the UAC dialog to the foreground and shows "Windows Subsystem for Linux"
        // as the program requesting elevation (clean and trustworthy looking)
        // -WindowStyle Hidden prevents the command window from flashing
        // try-catch handles UAC cancellation which throws an exception
        let ps_script = format!(
            r#"try {{ $result = Start-Process -FilePath '{}' -ArgumentList '{}' -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ErrorAction Stop; exit $result.ExitCode }} catch {{ Write-Error $_.Exception.Message; exit 1223 }}"#,
            paths.wsl.replace('\\', "\\\\"),
            wsl_args
        );

        debug!("Running WSL update via PowerShell elevation: {}", wsl_args);
        info!("WSL update requires administrator privileges - UAC dialog will appear");

        let output = wsl_command(&paths.powershell)
            .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &ps_script])
            .output()
            .map_err(|e| {
                error!("Failed to run PowerShell for WSL update: {}", e);
                WslError::CommandFailed(e.to_string())
            })?;

        let success = output.status.success();
        let stderr = String::from_utf8_lossy(&output.stderr).to_string();

        if !success {
            debug!("WSL update command failed with exit code: {:?}", output.status.code());
            // Check if user cancelled UAC - exit code 1223 is ERROR_CANCELLED
            if output.status.code() == Some(1223) {
                return Err(WslError::CommandFailed(
                    "Update cancelled - administrator approval was not granted".to_string()
                ));
            }
            return Err(WslError::CommandFailed(
                if stderr.is_empty() {
                    "WSL update failed".to_string()
                } else {
                    stderr
                }
            ));
        }

        // Get version AFTER update for comparison
        let version_after = self.version()
            .ok()
            .and_then(|v| extract_wsl_version(&v.stdout));

        debug!("WSL version after update: {:?}", version_after);

        // Build message based on version comparison
        let message = match (version_before, version_after) {
            (Some(before), Some(after)) if before != after => {
                format!("WSL updated from {} to {}", before, after)
            }
            (Some(ver), _) | (_, Some(ver)) => {
                format!("WSL is up to date (version {})", ver)
            }
            _ => {
                if pre_release {
                    "WSL update check completed (pre-release channel)".to_string()
                } else {
                    "WSL update check completed".to_string()
                }
            }
        };

        info!("{}", message);

        Ok(CommandOutput {
            stdout: message,
            stderr: String::new(),
            success: true,
        })
    }

    fn exec(&self, distro: &str, id: Option<&str>, command: &str) -> Result<CommandOutput, WslError> {
        // Use --distribution-id if available and supported for more reliable identification
        match id.filter(|_| supports_distribution_id()) {
            Some(guid) => self.execute(&["--distribution-id", guid, "--", "sh", "-c", command]),
            None => self.execute(&["-d", distro, "--", "sh", "-c", command]),
        }
    }

    fn exec_if_running(&self, distro: &str, id: Option<&str>, command: &str, timeout_secs: u64) -> Result<CommandOutput, WslError> {
        let epoch = capture_epoch(distro);
        let (flag, target) = match id.filter(|_| supports_distribution_id()) {
            Some(guid) => ("--distribution-id", guid),
            None => ("-d", distro),
        };
        self.execute_checked(
            &[flag, target, "--exec", "/bin/sh", "-c", command],
            Duration::from_secs(timeout_secs),
            Some((distro, id, epoch)),
        )
    }

    fn exec_as_root(&self, distro: &str, id: Option<&str>, command: &str) -> Result<CommandOutput, WslError> {
        // Use -u root to run as root user for privileged operations
        match id.filter(|_| supports_distribution_id()) {
            Some(guid) => self.execute(&["--distribution-id", guid, "-u", "root", "--", "sh", "-c", command]),
            None => self.execute(&["-d", distro, "-u", "root", "--", "sh", "-c", command]),
        }
    }

    fn exec_program(
        &self,
        distro: &str,
        id: Option<&str>,
        program: &str,
        args: &[&str],
    ) -> Result<CommandOutput, WslError> {
        // `-e` / `--exec` skips the distro's default shell. Note that `--` does
        // NOT: `wsl -d X -- echo 'A;B'` runs `echo` through bash and splits on
        // the semicolon. Every argument is passed as its own argv element.
        // execute() applies the configured default timeout.
        match id.filter(|_| supports_distribution_id()) {
            Some(guid) => {
                let mut argv: Vec<&str> = vec!["--distribution-id", guid, "--exec", program];
                argv.extend_from_slice(args);
                self.execute(&argv)
            }
            None => {
                let mut argv: Vec<&str> = vec!["-d", distro, "--exec", program];
                argv.extend_from_slice(args);
                self.execute(&argv)
            }
        }
    }

    fn exec_program_with_stdin(
        &self,
        distro: &str,
        id: Option<&str>,
        program: &str,
        args: &[&str],
        stdin: &[u8],
        as_root: bool,
        timeout_secs: u64,
    ) -> Result<CommandOutput, WslError> {
        let mut argv: Vec<&str> = Vec::with_capacity(args.len() + 8);
        match id.filter(|_| supports_distribution_id()) {
            Some(guid) => {
                argv.push("--distribution-id");
                argv.push(guid);
            }
            None => {
                argv.push("-d");
                argv.push(distro);
            }
        }
        if as_root {
            argv.push("-u");
            argv.push("root");
        }
        argv.push("--exec");
        argv.push(program);
        argv.extend_from_slice(args);
        self.execute_with_stdin(&argv, stdin, Duration::from_secs(timeout_secs))
    }

    fn exec_with_timeout(&self, distro: &str, id: Option<&str>, command: &str, timeout_secs: u64) -> Result<CommandOutput, WslError> {
        let timeout = Duration::from_secs(timeout_secs);
        // Use --distribution-id if available and supported for more reliable identification
        match id.filter(|_| supports_distribution_id()) {
            Some(guid) => self.execute_with_timeout(
                &["--distribution-id", guid, "--", "sh", "-c", command],
                timeout
            ),
            None => self.execute_with_timeout(
                &["-d", distro, "--", "sh", "-c", command],
                timeout
            ),
        }
    }

    fn get_ip(&self, distro: &str) -> Result<CommandOutput, WslError> {
        // Use the system distro of an already-running distribution for reliable
        // IP detection. Uses 'ip route get 1' to find the source IP for outbound
        // traffic, which works with both NAT and mirrored networking modes.
        let command = "ip route get 1 2>/dev/null | head -1 | sed 's/.*src \\([0-9.]*\\).*/\\1/'";
        let timeout_secs = self.quick_timeout().as_secs();
        let system_result = self.exec_system_with_timeout(
            distro,
            command,
            timeout_secs,
        );

        // WSL's system distro is unavailable when GUI applications are disabled.
        // The caller only selects an already-running distro, so this fallback does
        // not boot a stopped/default distribution as a side effect.
        with_distro_ip_fallback(system_result, || {
            debug!("System-distro IP probe unavailable for {}; using running distro", distro);
            self.exec_if_running(distro, None, command, timeout_secs)
        })
    }

    fn exec_system(&self, distro: &str, command: &str) -> Result<CommandOutput, WslError> {
        self.exec_system_with_timeout(distro, command, self.default_timeout().as_secs())
    }

    fn exec_system_with_timeout(&self, distro: &str, command: &str, timeout_secs: u64) -> Result<CommandOutput, WslError> {
        let timeout = std::time::Duration::from_secs(timeout_secs);
        // Run in the WSL2 system distro (CBL-Mariner/Azure Linux) scoped to the
        // given distribution. A bare `wsl --system` would target the default
        // distribution and boot it as a side effect (GH #157).
        self.execute_checked(
            &["--system", "-d", distro, "--", "sh", "-c", command],
            timeout,
            Some((distro, None, capture_epoch(distro))),
        )
    }

    fn check_preflight(&self) -> WslPreflightStatus {
        let paths = get_executable_paths();

        debug!("Running WSL preflight check with executable: {}", paths.wsl);

        // Step 1: Check if wsl.exe exists and is executable
        // Try to run wsl --status with a short timeout
        let result = self.status();

        match result {
            Ok(output) => {
                // Log raw output for debugging
                debug!("Preflight stdout ({} bytes): {:?}", output.stdout.len(), output.stdout.chars().take(200).collect::<String>());
                debug!("Preflight stderr ({} bytes): {:?}", output.stderr.len(), output.stderr.chars().take(200).collect::<String>());
                debug!("Preflight exit success: {}", output.success);

                // WSL responded - check if there are any error indicators in the output
                let combined = format!("{}\n{}", output.stdout, output.stderr).to_lowercase();

                // Check for error patterns even if exit code is 0 (WSL sometimes returns 0 with error messages)
                // Note: "WSL1 is not supported" is NOT an error - it just means WSL1 mode isn't available
                // We only care if WSL2 is not supported (which indicates virtualization issues)
                let has_virtualization_error = combined.contains("0x80370102")
                    || combined.contains("virtual machine platform")
                    || (combined.contains("wsl2") && combined.contains("not supported"));

                let has_feature_disabled_error = combined.contains("0x8007019e")
                    || (combined.contains("windows subsystem for linux") && combined.contains("not enabled"));

                let has_kernel_update_error = combined.contains("0x1bc")
                    || (combined.contains("kernel") && combined.contains("update"));

                // Check for errors first, even if exit code was 0
                if has_virtualization_error {
                    return WslPreflightStatus::VirtualizationDisabled {
                        error_code: if combined.contains("0x80370102") {
                            "0x80370102".to_string()
                        } else {
                            "VM Platform required".to_string()
                        },
                    };
                }

                if has_feature_disabled_error {
                    return WslPreflightStatus::FeatureDisabled {
                        error_code: "0x8007019e".to_string(),
                    };
                }

                if has_kernel_update_error {
                    return WslPreflightStatus::KernelUpdateRequired;
                }

                if output.success {
                    debug!("WSL preflight check passed");
                    WslPreflightStatus::Ready
                } else {
                    // Command failed - get the full message for diagnosis
                    let full_msg = if output.stderr.trim().is_empty() {
                        output.stdout.trim().to_string()
                    } else {
                        output.stderr.trim().to_string()
                    };
                    debug!("WSL preflight failed with message: {}", full_msg);

                    // Return unknown error with the actual message
                    WslPreflightStatus::Unknown {
                        message: if full_msg.is_empty() { "Command failed with no output".to_string() } else { full_msg }
                    }
                }
            }
            Err(WslError::Timeout(_)) => {
                debug!("WSL preflight check timed out");
                WslPreflightStatus::Unknown {
                    message: "WSL is not responding (timeout)".to_string(),
                }
            }
            Err(WslError::CommandFailed(msg)) => {
                debug!("WSL preflight check failed: {}", msg);
                classify_preflight_command_failure(
                    &msg,
                    executable_exists_on_disk(&paths.wsl),
                    &paths.wsl,
                )
            }
            Err(e) => {
                debug!("WSL preflight check error: {}", e);
                WslPreflightStatus::Unknown {
                    message: e.to_string(),
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn disk_writing_commands_have_no_kill_deadline() {
        let limit = std::time::Duration::from_secs(1);
        for args in [
            vec!["--install", "Ubuntu"], vec!["--import", "clone", "D:\\WSL", "archive.tar"],
            vec!["--import-in-place", "disk", "disk.vhdx"], vec!["--export", "Ubuntu", "archive.tar"],
            vec!["--set-version", "Ubuntu", "2"], vec!["--manage", "Ubuntu", "--move", "D:\\WSL"],
            vec!["--manage", "Ubuntu", "--resize", "100GB"], vec!["--manage", "Ubuntu", "--set-sparse", "true"],
        ] {
            assert_eq!(super::command_timeout(&args, limit), None, "{:?}", args);
        }
        for args in [vec!["--list", "--verbose"], vec!["--shutdown"], vec!["-d", "Ubuntu", "--", "echo", "--export"]] {
            assert_eq!(super::command_timeout(&args, limit), Some(limit));
        }
    }

    #[test]
    fn test_mount_disk_without_partition_preserves_options() {
        assert_eq!(super::mount_disk_args(
            r"D:\data.vhdx", true, false, Some("data"), Some("ext4"), Some("ro"), None,
        ), ["--mount", r"D:\data.vhdx", "--vhd", "--name", "data", "--type", "ext4", "--options", "ro"]);
    }

    #[test]
    fn test_mount_disk_partition_preserves_all_options() {
        assert_eq!(super::mount_disk_args(
            r"\\.\PHYSICALDRIVE2", false, false, Some("my disk"), Some("ntfs"), Some("ro"), Some(3),
        ), ["--mount", r"\\.\PHYSICALDRIVE2", "--name", "my disk", "--type", "ntfs", "--options", "ro", "--partition", "3"]);
    }

    #[test]
    fn test_mount_disk_partition_preserves_vhd_and_bare_flags() {
        assert_eq!(super::mount_disk_args(
            r"D:\My Disks\data.vhdx", true, true, None, None, None, Some(2),
        ), ["--mount", r"D:\My Disks\data.vhdx", "--vhd", "--bare", "--partition", "2"]);
    }

    use super::{
        classify_preflight_command_failure, with_distro_ip_fallback,
        CommandOutput,
    };
    use crate::utils::redact_secrets_for_log;
    use crate::wsl::types::{WslError, WslPreflightStatus};

    #[test]
    fn test_get_ip_falls_back_when_system_distro_is_unavailable() {
        let system_result = Ok(CommandOutput {
            stdout: String::new(),
            stderr: "WSL_E_GUI_APPLICATIONS_DISABLED".to_string(),
            success: false,
        });
        let fallback_output = CommandOutput {
            stdout: "192.168.0.31\n".to_string(),
            stderr: String::new(),
            success: true,
        };

        let result = with_distro_ip_fallback(system_result, || {
            Ok::<_, WslError>(fallback_output.clone())
        })
        .expect("the running distro fallback should supply the IP");

        assert_eq!(result.stdout.trim(), "192.168.0.31");
        assert!(result.success);
    }

    // GH #150: the sudo password must never appear in the debug log.
    #[test]
    fn test_redact_sudo_password_from_log() {
        let arg = "echo 'hunter2' | sudo -S bash -c 'apt update'";
        let redacted = redact_secrets_for_log(arg);
        assert!(!redacted.contains("hunter2"));
        assert_eq!(redacted, "echo '***' | sudo -S bash -c 'apt update'");
    }

    #[test]
    fn test_redact_handles_shell_wrapped_command() {
        let arg = "cd ~ 2>/dev/null; echo 'p@ss word' | sudo -S bash -c 'systemctl restart nginx'";
        let redacted = redact_secrets_for_log(arg);
        assert!(!redacted.contains("p@ss word"));
        assert!(redacted.contains("sudo -S bash -c 'systemctl restart nginx'"));
    }

    #[test]
    fn test_redact_leaves_ordinary_args_alone() {
        assert_eq!(redact_secrets_for_log("-d"), "-d");
        assert_eq!(redact_secrets_for_log("echo hello"), "echo hello");
        assert_eq!(
            redact_secrets_for_log("grep sudo -S file"),
            "grep sudo -S file"
        );
    }

    // GH #102: a missing wsl.exe on zh-CN Windows produces a localized spawn
    // message; only the "(os error 2)" suffix Rust appends is stable.
    #[test]
    fn test_preflight_not_installed_zh_cn_os_error_2() {
        let status = classify_preflight_command_failure(
            "系统找不到指定的文件。 (os error 2)",
            false,
            "wsl",
        );
        assert!(matches!(status, WslPreflightStatus::NotInstalled { .. }));
    }

    #[test]
    fn test_preflight_not_installed_german_os_error_3() {
        let status = classify_preflight_command_failure(
            "Das System kann den angegebenen Pfad nicht finden. (os error 3)",
            false,
            r"C:\missing\wsl.exe",
        );
        assert!(matches!(
            status,
            WslPreflightStatus::NotInstalled { configured_path } if configured_path == r"C:\missing\wsl.exe"
        ));
    }

    // GH #102: even without a recognizable message, a spawn failure while the
    // configured executable is absent from disk means WSL is not installed.
    #[test]
    fn test_preflight_not_installed_by_missing_executable() {
        let status = classify_preflight_command_failure(
            "アクセスが拒否されました。",
            false,
            "wsl",
        );
        assert!(matches!(status, WslPreflightStatus::NotInstalled { .. }));
    }

    #[test]
    fn test_preflight_english_not_found_still_detected() {
        let status = classify_preflight_command_failure(
            "The system cannot find the file specified. (os error 2)",
            false,
            "wsl",
        );
        assert!(matches!(status, WslPreflightStatus::NotInstalled { .. }));
    }

    // Hex error codes are locale-independent and mean wsl.exe actually ran, so
    // they must win over the not-found heuristics.
    #[test]
    fn test_preflight_feature_disabled_wins_on_localized_message() {
        let status = classify_preflight_command_failure(
            "适用于 Linux 的 Windows 子系统没有已安装的分发版。错误: 0x8007019e",
            true,
            "wsl",
        );
        assert!(matches!(status, WslPreflightStatus::FeatureDisabled { .. }));
    }

    #[test]
    fn test_preflight_virtualization_disabled_hex_code() {
        let status = classify_preflight_command_failure(
            "請啟用虛擬機器平台... 錯誤: 0x80370102",
            true,
            "wsl",
        );
        assert!(matches!(status, WslPreflightStatus::VirtualizationDisabled { .. }));
    }

    // An unrelated localized failure with wsl.exe present on disk must stay
    // Unknown and preserve the original message for diagnosis.
    #[test]
    fn test_preflight_unrelated_localized_error_stays_unknown() {
        let msg = "拒绝访问。 (os error 5)";
        let status = classify_preflight_command_failure(msg, true, "wsl");
        assert!(matches!(
            status,
            WslPreflightStatus::Unknown { message } if message == msg
        ));
    }
}
