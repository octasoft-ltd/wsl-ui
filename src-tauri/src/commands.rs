use crate::actions::{self, ActionResult, CustomAction};
use crate::distro_catalog::{self, ContainerImage, DistroCatalog, DownloadDistro, MsStoreDistroInfo};
use crate::download;
use crate::error::AppError;
use crate::metadata::{self, DistroMetadata};
use crate::settings::{self, AppSettings, WslConf, WslConfig};
use crate::temp_file_guard::TempFileGuard;
use crate::utils::{self, is_mock_mode};
use crate::validation::{
    validate_action_id, validate_disk_path, validate_distro_name, validate_file_path,
    validate_new_distro_name, validate_url, validate_wsl_version,
};
use crate::wsl::resources::parse_memory_string;
use crate::wsl::{reset_mock_state, set_mock_error, clear_mock_errors, set_stubborn_shutdown, was_force_shutdown_used, MockErrorType, CompactResult, Distribution, DistroResourceUsage, VhdSizeInfo, WslResourceUsage, WslService, WslVersionInfo, WslPreflightStatus, MountedDisk, MountDiskOptions, PhysicalDisk, InstalledTerminal};
use crate::wsl::executor::{terminal_executor, wsl_executor};
use tauri::{AppHandle, Emitter, Manager};
use time::{format_description::well_known::Rfc3339, OffsetDateTime, UtcOffset};

/// Combined resource stats response
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceStats {
    pub global: WslResourceUsage,
    pub per_distro: Vec<DistroResourceUsage>,
}

/// RDP detection result
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RdpDetectionResult {
    /// Type of RDP server detected: "xrdp", "port_conflict", or "none"
    #[serde(rename = "type")]
    pub detection_type: String,
    /// Port number (for xrdp or port_conflict)
    pub port: Option<u16>,
}

/// WSL config timeout status
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WslConfigStatus {
    /// Whether both timeout settings are configured
    pub timeouts_configured: bool,
}

/// WSL config pending restart status
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WslConfigPendingStatus {
    /// Whether .wslconfig has changes that require WSL restart
    pub pending_restart: bool,
    /// When the config was last modified (ISO 8601 format)
    pub config_modified: Option<String>,
    /// When WSL was started (ISO 8601 format)
    pub wsl_started: Option<String>,
}

#[tauri::command]
pub async fn list_distributions() -> Result<Vec<Distribution>, String> {
    tokio::task::spawn_blocking(|| {
        // Capture epochs before reading state, so a stop or shutdown that
        // finishes while this list is being produced invalidates the reconcile.
        let epochs = crate::keepalive::capture_inventory_epochs();
        let mut distros = WslService::list_distributions()
            .map_err(AppError::from)
            .map_err(String::from)?;
        // Re-hold enabled distros that were started outside WSL UI (terminal,
        // external wsl), and reap sessions whose client has exited.
        crate::keepalive::reconcile(&mut distros, &epochs);
        Ok(distros)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn refresh_tray_menu(app: AppHandle, distributions: Option<Vec<Distribution>>) -> Result<(), String> {
    crate::tray::refresh(app, distributions).await
}

/// Quit the application
#[tauri::command]
pub fn quit_app(app: AppHandle) {
    app.exit(0);
}

/// Hide the main window (minimize to tray)
#[tauri::command]
pub fn hide_window(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        // A failed tray setup must not leave a hidden window the user can't reopen.
        if app.try_state::<tauri::tray::TrayIcon>().is_some() {
            window.hide().map_err(|e| format!("Failed to hide window: {e}"))
        } else {
            window.minimize().map_err(|e| format!("Failed to minimize window: {e}"))
        }
    } else {
        Err("Main window not found".to_string())
    }
}

#[tauri::command]
pub fn get_settings() -> AppSettings {
    settings::get_settings()
}

#[tauri::command]
pub fn save_settings(settings: AppSettings) -> Result<(), String> {
    settings::save_settings(settings)
}

#[tauri::command]
pub async fn start_distribution(name: String, id: Option<String>) -> Result<(), String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        WslService::start_distribution(&name, id.as_deref())
            .map_err(AppError::from)
            .map_err(String::from)
    })
    .await
    .map_err(|e| AppError::Other(format!("Task failed: {}", e)))?
}

#[tauri::command]
pub async fn stop_distribution(name: String) -> Result<(), String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        WslService::stop_distribution(&name)
            .map_err(AppError::from)
            .map_err(String::from)
    })
    .await
    .map_err(|e| AppError::Other(format!("Task failed: {}", e)))?
}

/// Toggle "Keep running" for a distribution and persist the choice.
///
/// Enabling records the preference and holds a hidden session when the
/// distribution is already running; it never starts a stopped distribution.
/// Disabling releases the session. Both paths verify the displayed registration.
#[tauri::command]
pub async fn set_keep_alive_distro(name: String, id: Option<String>, enabled: bool) -> Result<(), String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || crate::keepalive::set_enabled(&name, id.as_deref(), enabled))
        .await
        .map_err(|e| AppError::Other(format!("Task failed: {}", e)))?
}

#[tauri::command]
pub async fn force_stop_distribution(name: String) -> Result<(), String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        WslService::force_stop_distribution(&name)
            .map_err(AppError::from)
            .map_err(String::from)
    })
    .await
    .map_err(|e| AppError::Other(format!("Task failed: {}", e)))?
}

#[tauri::command]
pub async fn delete_distribution(name: String, id: Option<String>) -> Result<(), String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        WslService::delete_distribution(&name, id.as_deref())
            .map_err(AppError::from)
            .map_err(String::from)
    })
    .await
    .map_err(|e| AppError::Other(format!("Task failed: {}", e)))?
}

#[tauri::command]
pub async fn shutdown_all() -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        WslService::shutdown_all()
            .map_err(AppError::from)
            .map_err(String::from)
    })
    .await
    .map_err(|e| AppError::Other(format!("Task failed: {}", e)))?
}

#[tauri::command]
pub async fn force_kill_wsl() -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        WslService::force_kill_wsl()
            .map_err(AppError::from)
            .map_err(String::from)
    })
    .await
    .map_err(|e| AppError::Other(format!("Task failed: {}", e)))?
}

#[tauri::command]
pub async fn set_default_distribution(name: String) -> Result<(), String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        WslService::set_default_distribution(&name)
            .map_err(AppError::from)
            .map_err(String::from)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn open_terminal(name: String, id: Option<String>) -> Result<(), String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;
    let settings = settings::get_settings();
    tokio::task::spawn_blocking(move || {
        WslService::open_terminal(&name, id.as_deref(), &settings.terminal_command)
            .map_err(AppError::from)
            .map_err(String::from)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn open_system_terminal() -> Result<(), String> {
    let settings = settings::get_settings();
    tokio::task::spawn_blocking(move || {
        WslService::open_system_terminal(&settings.terminal_command)
            .map_err(AppError::from)
            .map_err(String::from)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn run_action_in_terminal(action_id: String, distro: String, id: Option<String>) -> Result<(), String> {
    validate_distro_name(&distro).map_err(|e| e.to_string())?;
    let settings = settings::get_settings();
    tokio::task::spawn_blocking(move || {
        actions::run_action_in_terminal(&action_id, &distro, id.as_deref(), &settings.terminal_command)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

// ==================== RDP Commands ====================

/// Detect RDP server availability in a distribution
#[tauri::command]
pub async fn detect_rdp(name: String, id: Option<String>) -> Result<RdpDetectionResult, String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;

    tokio::task::spawn_blocking(move || {
        log::debug!("detect_rdp: checking xrdp for distro '{}'", name);

        // Check if xrdp is running
        if let Some(port) = check_xrdp_listening(&name, id.as_deref())? {
            log::debug!("detect_rdp: xrdp running on port {}", port);
            return Ok(RdpDetectionResult {
                detection_type: "xrdp".to_string(),
                port: Some(port),
            });
        }

        log::debug!("detect_rdp: xrdp not running, checking for port conflict");

        // xrdp not running - check if it's installed and has a port conflict
        match check_xrdp_port_conflict(&name, id.as_deref()) {
            Ok(Some(port)) => {
                log::info!("detect_rdp: port conflict detected on port {}", port);
                return Ok(RdpDetectionResult {
                    detection_type: "port_conflict".to_string(),
                    port: Some(port),
                });
            }
            Ok(None) => {
                log::debug!("detect_rdp: no port conflict detected");
            }
            Err(e) => {
                log::warn!("detect_rdp: error checking port conflict: {}", e);
            }
        }

        // Nothing detected
        log::debug!("detect_rdp: returning none");
        Ok(RdpDetectionResult {
            detection_type: "none".to_string(),
            port: None,
        })
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

/// Check if xrdp is listening and return port
/// Uses only universal POSIX tools: ps, grep, cut, tr
fn check_xrdp_listening(name: &str, id: Option<&str>) -> Result<Option<u16>, String> {
    // Single command: check if xrdp process is running, if so get port from config
    // - ps aux: POSIX standard, works on all Linux
    // - grep regex: matches '/xrdp' or 'xrdp' with or without arguments
    //   (handles common service mode '/usr/bin/xrdp --nodaemon')
    // - /etc/xrdp/xrdp.ini: standardized config path for xrdp
    let output = wsl_executor()
        .exec(
            name,
            id,
            r#"ps aux 2>/dev/null | grep -v grep | grep -Eq '(^|[[:space:]]|/)xrdp([[:space:]]|$)' && grep -i '^port=' /etc/xrdp/xrdp.ini 2>/dev/null | head -1 | cut -d'=' -f2 | tr -d ' ' || echo ''"#
        )
        .map_err(|e| e.to_string())?;

    let result = output.stdout.trim();

    // Empty means xrdp not running or config not found
    if result.is_empty() {
        return Ok(None);
    }

    // Parse port from config
    if let Ok(port) = result.parse::<u16>() {
        return Ok(Some(port));
    }

    // xrdp running but couldn't parse port, use default
    Ok(Some(3389))
}

/// Check if xrdp is installed but has a port conflict with another distro
/// Returns the conflicting port if detected, None otherwise
///
/// Detection logic:
/// 1. Check if xrdp config exists (meaning xrdp is installed)
/// 2. Get the configured port from the config
/// 3. Check if that port is in use using /proc/net/tcp*
/// 4. If in use, check if this distro owns the socket (using /proc/[pid]/fd)
/// 5. If port is in use but not owned by this distro = port conflict
fn check_xrdp_port_conflict(name: &str, id: Option<&str>) -> Result<Option<u16>, String> {
    // Single compound command that:
    // 1. Reads port from xrdp config (if exists)
    // 2. Converts port to hex
    // 3. Checks if port is listening in /proc/net/tcp*
    // 4. If listening, checks if any process in this distro owns the socket
    //
    // Output format: "port_conflict:<port>" or "no_conflict" or "not_installed"
    // Build the script with the port converted to hex in Rust to avoid shell escaping issues
    // First, get the port from xrdp config
    let port_script = r#"grep -i '^port=' /etc/xrdp/xrdp.ini 2>/dev/null | head -1 | cut -d'=' -f2 | tr -d ' '"#;

    let port_output = wsl_executor()
        .exec_as_root(name, id, port_script)
        .map_err(|e| e.to_string())?;

    let port_str = port_output.stdout.trim();
    let port: u16 = if port_str.is_empty() {
        // Config doesn't exist or no port setting - check if config exists
        let config_check = wsl_executor()
            .exec(name, id, "test -f /etc/xrdp/xrdp.ini && echo exists")
            .map_err(|e| e.to_string())?;

        if config_check.stdout.trim() != "exists" {
            // xrdp not installed
            return Ok(None);
        }
        3389 // default port
    } else {
        port_str.parse().unwrap_or(3389)
    };

    // Convert port to hex in Rust
    let port_hex = format!("{:04X}", port);

    // Run each step separately to avoid shell escaping issues with complex pipelines
    // Step 1: Get the inode for the listening port
    let inode_script = format!(
        r#"cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | grep -i ':{port_hex} ' | grep ' 0A ' | head -1 | tr -s ' ' | cut -d' ' -f11"#,
        port_hex = port_hex
    );

    let inode_output = wsl_executor()
        .exec_as_root(name, id, &inode_script)
        .map_err(|e| e.to_string())?;

    let inode = inode_output.stdout.trim();
    log::debug!("check_xrdp_port_conflict: inode = '{}'", inode);

    if inode.is_empty() {
        // Port not in use
        return Ok(None);
    }

    // Step 2: Check if we own the socket
    let socket_script = format!(
        r#"ls -la /proc/[0-9]*/fd 2>/dev/null | grep 'socket:\[{inode}\]' | head -1"#,
        inode = inode
    );

    let socket_output = wsl_executor()
        .exec_as_root(name, id, &socket_script)
        .map_err(|e| e.to_string())?;

    let socket_check = socket_output.stdout.trim();
    log::debug!("check_xrdp_port_conflict: socket_check = '{}'", socket_check);

    if !socket_check.is_empty() {
        // We own this socket - no conflict
        return Ok(None);
    }

    // Port is in use but we don't own it - conflict!
    log::info!("check_xrdp_port_conflict: port {} conflict detected (inode {})", port, inode);
    return Ok(Some(port));
}


/// GPU availability status for a distribution
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuStatus {
    /// Whether DirectX GPU device (/dev/dxg) is available
    pub directx_available: bool,
    /// Whether NVIDIA CUDA libraries (/usr/lib/wsl/lib/libcuda.so.1) are available
    pub nvidia_available: bool,
    /// Whether any GPU is available
    pub has_gpu: bool,
}

/// Check GPU availability in a distribution.
/// In WSL2, NVIDIA GPU is indicated by /usr/lib/wsl/lib/libcuda.so.1 (injected by
/// the Windows NVIDIA driver), NOT by /dev/nvidia0 which is native Linux only.
#[tauri::command]
pub async fn get_distro_gpu_status(name: String, id: Option<String>) -> Result<GpuStatus, String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;

    if is_mock_mode() {
        return Ok(GpuStatus {
            directx_available: true,
            nvidia_available: false,
            has_gpu: true,
        });
    }

    tokio::task::spawn_blocking(move || {
        let output = wsl_executor()
            .exec_if_running(
                &name,
                id.as_deref(),
                r#"echo "dxg:$(test -e /dev/dxg && echo 1 || echo 0),nvidia:$(test -e /usr/lib/wsl/lib/libcuda.so.1 && echo 1 || echo 0)""#,
                crate::settings::get_timeout_config().quick_secs,
            )
            .map_err(|e| format!("Failed to check GPU status: {}", e))?;

        if !output.success {
            return Err(format!(
                "Failed to check GPU status: {}",
                output.stderr.trim()
            ));
        }

        let stdout = output.stdout.trim().to_string();
        let directx = stdout.contains("dxg:1");
        let nvidia = stdout.contains("nvidia:1");

        Ok(GpuStatus {
            directx_available: directx,
            nvidia_available: nvidia,
            has_gpu: directx || nvidia,
        })
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

/// NVIDIA Container Toolkit and CDI status for a distribution
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NvidiaContainerToolkitStatus {
    /// Whether nvidia-ctk is installed
    pub toolkit_installed: bool,
    /// Whether /etc/cdi/nvidia.yaml exists
    pub cdi_specs_exist: bool,
    /// List of CDI device names (e.g. "nvidia.com/gpu=0")
    pub cdi_devices: Vec<String>,
}

/// Check whether NVIDIA Container Toolkit and CDI specs are configured in a distribution.
/// Only meaningful when nvidia_available is true from get_distro_gpu_status.
#[tauri::command]
pub async fn check_nvidia_container_toolkit(name: String, id: Option<String>) -> Result<NvidiaContainerToolkitStatus, String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;

    if is_mock_mode() {
        return Ok(NvidiaContainerToolkitStatus {
            toolkit_installed: false,
            cdi_specs_exist: false,
            cdi_devices: vec![],
        });
    }

    tokio::task::spawn_blocking(move || {
        // Check if nvidia-ctk is installed
        let toolkit_output = wsl_executor()
            .exec_if_running(
                &name,
                id.as_deref(),
                r#"which nvidia-ctk 2>/dev/null && echo "toolkit_ok" || echo "toolkit_missing""#,
                crate::settings::get_timeout_config().quick_secs,
            )
            .map_err(|e| format!("Failed to check toolkit: {}", e))?;

        let toolkit_installed = toolkit_output.stdout.contains("toolkit_ok");

        // Check CDI spec exists
        let cdi_output = wsl_executor()
            .exec_if_running(
                &name,
                id.as_deref(),
                r#"test -f /etc/cdi/nvidia.yaml && echo "cdi_ok" || echo "cdi_missing""#,
                crate::settings::get_timeout_config().quick_secs,
            )
            .map_err(|e| format!("Failed to check CDI specs: {}", e))?;

        let cdi_specs_exist = cdi_output.stdout.contains("cdi_ok");

        // List CDI devices if toolkit installed and CDI spec exists
        let cdi_devices = if toolkit_installed && cdi_specs_exist {
            let devices_output = wsl_executor()
                .exec_if_running(
                    &name,
                    id.as_deref(),
                    r#"nvidia-ctk cdi list 2>/dev/null | grep "nvidia.com/gpu" || true"#,
                    crate::settings::get_timeout_config().quick_secs,
                )
                .map_err(|e| format!("Failed to list CDI devices: {}", e))?;

            devices_output.stdout
                .lines()
                .map(|l| l.trim().to_string())
                .filter(|l| !l.is_empty())
                .collect()
        } else {
            vec![]
        };

        Ok(NvidiaContainerToolkitStatus {
            toolkit_installed,
            cdi_specs_exist,
            cdi_devices,
        })
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

/// Parse .wslconfig content to check if timeout settings are configured for RDP use
/// This is extracted for testability
fn parse_wsl_config_timeouts(content: &str) -> WslConfigStatus {
    // Check for uncommented timeout settings with -1 value
    // Lines starting with # are comments and should be ignored
    let has_instance_timeout = content.lines().any(|line| {
        let trimmed = line.trim();
        !trimmed.starts_with('#')
            && trimmed.to_lowercase().contains("instanceidletimeout")
            && (trimmed.contains("=-1") || trimmed.contains("= -1"))
    });

    let has_vm_timeout = content.lines().any(|line| {
        let trimmed = line.trim();
        !trimmed.starts_with('#')
            && trimmed.to_lowercase().contains("vmidletimeout")
            && (trimmed.contains("=-1") || trimmed.contains("= -1"))
    });

    WslConfigStatus {
        timeouts_configured: has_instance_timeout && has_vm_timeout,
    }
}

/// Check if WSL config has timeouts set for RDP use
#[tauri::command]
pub fn check_wsl_config_timeouts() -> WslConfigStatus {
    use std::fs;

    let wslconfig_path = utils::get_user_profile().join(".wslconfig");
    let content = fs::read_to_string(&wslconfig_path).unwrap_or_default();

    parse_wsl_config_timeouts(&content)
}

fn config_pending_status(
    modified: Option<OffsetDateTime>,
    started: Option<OffsetDateTime>,
) -> WslConfigPendingStatus {
    WslConfigPendingStatus {
        pending_restart: matches!((modified, started), (Some(edit), Some(boot)) if edit > boot),
        config_modified: modified.and_then(|t| t.format(&Rfc3339).ok()),
        wsl_started: started.and_then(|t| t.format(&Rfc3339).ok()),
    }
}

/// CIM reports all utility VMs, but the script only emits WSL2 hosts verified
/// for this user and session. An ambiguous query must leave the warning alone.
fn vm_start_from_processes(output: &str) -> Result<Option<OffsetDateTime>, String> {
    let mut vm = None;
    let mut host = None;
    for line in output.lines().map(str::trim).filter(|line| !line.is_empty()) {
        let (name, timestamp) = line.split_once(' ').ok_or("Missing WSL process creation time")?;
        let oldest = match name.to_ascii_lowercase().as_str() {
            "vmmemwsl" if vm.is_some() => return Err("Multiple WSL VMs are running".into()),
            "vmmemwsl" => &mut vm,
            "wslhost.exe" => &mut host,
            _ => continue,
        };
        let time = OffsetDateTime::parse(timestamp, &Rfc3339)
            .map_err(|_| "Invalid WSL process creation time")?
            .checked_to_offset(UtcOffset::UTC)
            .ok_or("Out-of-range WSL process creation time")?;
        *oldest = Some(time.min(oldest.unwrap_or(time)));
    }
    match (vm, host) {
        // A single VM without a matching host may be idle or belong to another
        // user. A host older than the VM suggests a restart during the query.
        (Some(boot), Some(first_host)) if boot <= first_host => Ok(Some(boot)),
        (Some(_), _) => Err("Cannot attribute the WSL VM to this user".into()),
        // Older Windows versions have no named vmmemWSL. Use only verified
        // local hosts as an estimate, or report shutdown if neither was seen.
        (None, host) => Ok(host),
    }
}

/// Windows file times can exceed the range representable by RFC 3339.
/// Reject those values without panicking or clearing a pending notification.
fn config_file_time(value: std::time::SystemTime) -> Result<OffsetDateTime, String> {
    let nanos = match value.duration_since(std::time::UNIX_EPOCH) {
        Ok(delta) => delta.as_nanos() as i128,
        Err(err) => -(err.duration().as_nanos() as i128),
    };
    OffsetDateTime::from_unix_timestamp_nanos(nanos)
        .map_err(|_| "Out-of-range .wslconfig modification time".into())
}

/// Check whether .wslconfig was modified after the current WSL2 VM booted.
/// A failed query must not dismiss an existing restart notification.
#[tauri::command]
pub async fn check_wsl_config_pending() -> Result<WslConfigPendingStatus, String> {
    if is_mock_mode() {
        return Ok(config_pending_status(None, None));
    }
    let path = utils::get_user_profile().join(".wslconfig");
    let modified = match tokio::fs::metadata(path).await {
        Ok(metadata) => config_file_time(metadata.modified().map_err(|e| e.to_string())?)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(config_pending_status(None, None));
        }
        Err(e) => return Err(format!("Failed to check .wslconfig: {e}")),
    };

    let mut command = tokio::process::Command::from(utils::hidden_command("powershell"));
    command.kill_on_drop(true).args([
        "-NoProfile", "-NonInteractive", "-Command", include_str!("wsl/vm_start.ps1"),
    ]);
    let output = tokio::time::timeout(std::time::Duration::from_secs(10), command.output())
        .await
        .map_err(|_| "WSL VM start time query timed out")?
        .map_err(|e| format!("Failed to query WSL VM start time: {e}"))?;
    if !output.status.success() {
        return Err(format!("WSL VM start time query failed ({})", output.status));
    }
    let started = vm_start_from_processes(&String::from_utf8_lossy(&output.stdout))?;
    Ok(config_pending_status(Some(modified), started))
}

/// Open RDP connection using mstsc.exe
#[tauri::command]
pub async fn open_rdp(port: u16) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let connection = format!("localhost:{}", port);

        // Use a plain Command (not hidden_command) because mstsc.exe is a GUI app.
        // CREATE_NO_WINDOW is intended for console apps and can cause a brief
        // console window flash when the GUI process exits.
        std::process::Command::new("mstsc.exe")
            .arg("/v")
            .arg(&connection)
            .spawn()
            .map_err(|e| format!("Failed to open Remote Desktop: {}", e))?;

        Ok(())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

/// Open a keep-alive terminal for RDP sessions with an informational message
#[tauri::command]
pub async fn open_terminal_with_message(name: String, id: Option<String>, message: String) -> Result<(), String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;

    tokio::task::spawn_blocking(move || {
        let command = format!(
            "printf '\\n%s\\n\\n' {} && exec bash -l",
            shell_escape::unix::escape(message.into()),
        );
        WslService::open_terminal_with_command(&name, id.as_deref(), &command, "wt")
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

// ==================== End RDP Commands ====================

#[tauri::command]
pub async fn open_file_explorer(name: String) -> Result<(), String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        WslService::open_file_explorer(&name)
            .map_err(AppError::from)
            .map_err(String::from)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

/// Open a Windows folder path in Explorer
#[tauri::command]
pub async fn open_folder(path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let paths = settings::get_executable_paths();
        std::process::Command::new(&paths.explorer)
            .arg(&path)
            .spawn()
            .map_err(|e| format!("Failed to open folder: {}", e))?;
        Ok(())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn restart_distribution(name: String, id: Option<String>) -> Result<(), String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        WslService::restart_distribution(&name, id.as_deref())
            .map_err(AppError::from)
            .map_err(String::from)
    })
    .await
    .map_err(|e| AppError::Other(format!("Task failed: {}", e)))?
}

#[tauri::command]
pub async fn export_distribution(name: String, path: String) -> Result<(), String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;
    validate_file_path(&path).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        WslService::export_distribution(&name, &path)
            .map_err(AppError::from)
            .map_err(String::from)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn import_distribution(
    name: String,
    install_location: String,
    tar_path: String,
) -> Result<(), String> {
    validate_new_distro_name(&name).map_err(|e| e.to_string())?;
    validate_file_path(&install_location).map_err(|e| e.to_string())?;
    validate_file_path(&tar_path).map_err(|e| e.to_string())?;

    let tar_path_clone = tar_path.clone();
    let name_clone = name.clone();

    tokio::task::spawn_blocking(move || {
        let result = WslService::import_distribution(&name, &install_location, &tar_path);

        // Create metadata if import succeeded
        if result.is_ok() {
            use crate::wsl::executor::resource_monitor;

            let registry_info = resource_monitor().get_all_distro_registry_info();
            if let Some(info) = registry_info.get(&name_clone) {
                let distro_metadata = metadata::DistroMetadata::new_import(
                    info.id.clone(),
                    name_clone.clone(),
                    Some(tar_path_clone),
                );
                if let Err(e) = metadata::save_metadata(distro_metadata) {
                    log::warn!("Failed to save import metadata: {}", e);
                } else {
                    log::info!("Created metadata for imported distribution '{}'", name_clone);
                }
            } else {
                log::warn!("Could not find GUID for imported distribution '{}' - metadata not created", name_clone);
            }
        }

        result.map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn clone_distribution(source: String, new_name: String, install_location: Option<String>) -> Result<(), String> {
    validate_distro_name(&source).map_err(|e| e.to_string())?;
    validate_new_distro_name(&new_name).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        WslService::clone_distribution(&source, &new_name, install_location.as_deref()).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

/// Result of install path validation
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallPathValidation {
    /// Whether the path is valid for use
    pub is_valid: bool,
    /// Error message if not valid
    pub error: Option<String>,
    /// Name of existing distro using this path (if any)
    pub existing_distro: Option<String>,
}

/// Validate an install path to check if it's already in use by another distribution
#[tauri::command]
pub async fn validate_install_path(path: String, new_name: String) -> Result<InstallPathValidation, String> {
    tokio::task::spawn_blocking(move || {
        use crate::wsl::executor::resource_monitor;
        use crate::settings::get_default_distro_path;

        // Determine the actual path (if empty, use default from settings)
        let actual_path = if path.trim().is_empty() {
            get_default_distro_path(&new_name)
        } else {
            path.clone()
        };

        // Normalize path for comparison (lowercase, consistent slashes)
        let normalized_path = actual_path.to_lowercase().replace('/', r"\");

        // Get all registered distro paths
        let registry_info = resource_monitor().get_all_distro_registry_info();

        // Check if any existing distro uses this path
        for (distro_name, info) in registry_info.iter() {
            if let Some(ref base_path) = info.base_path {
                let normalized_base = base_path.to_lowercase().replace('/', r"\");
                if normalized_base == normalized_path {
                    return Ok(InstallPathValidation {
                        is_valid: false,
                        error: Some(format!(
                            "This location is already used by distribution '{}'",
                            distro_name
                        )),
                        existing_distro: Some(distro_name.clone()),
                    });
                }
            }
        }

        // Check if path exists and has files (vhdx specifically)
        let path_obj = std::path::Path::new(&actual_path);
        if path_obj.exists() {
            let vhdx_path = path_obj.join("ext4.vhdx");
            if vhdx_path.exists() {
                return Ok(InstallPathValidation {
                    is_valid: false,
                    error: Some(
                        "This location contains a WSL disk image (ext4.vhdx) from a previous installation. \
                        Please choose a different location or delete the existing files first.".to_string()
                    ),
                    existing_distro: None,
                });
            }
        }

        Ok(InstallPathValidation {
            is_valid: true,
            error: None,
            existing_distro: None,
        })
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn get_distribution_disk_size(name: String) -> Result<u64, String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        WslService::get_distribution_disk_size(&name).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn get_distribution_vhd_size(name: String) -> Result<VhdSizeInfo, String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        WslService::get_distribution_vhd_size(&name).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn get_distribution_os_info(name: String, id: Option<String>) -> Result<String, String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        WslService::get_distribution_os_info(&name, id.as_deref()).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn get_distribution_location(name: String) -> Result<Option<String>, String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        WslService::get_distribution_location(&name).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

/// Get the default install path for a new distribution (expanded)
#[tauri::command]
pub async fn get_default_distro_path(name: String) -> Result<String, String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;
    Ok(crate::settings::get_default_distro_path(&name))
}

#[tauri::command]
pub async fn get_resource_stats() -> Result<ResourceStats, String> {
    use crate::wsl::resources::get_system_total_memory;

    tokio::task::spawn_blocking(move || {
        // Get memory limit from .wslconfig, fallback to system total memory
        let wsl_config = settings::read_wsl_config().unwrap_or_default();
        let memory_limit = wsl_config
            .memory
            .as_ref()
            .and_then(|m| parse_memory_string(m))
            .or_else(get_system_total_memory);

        let (global, per_distro) =
            WslService::get_resource_usage(memory_limit).map_err(|e| e.to_string())?;

        Ok(ResourceStats { global, per_distro })
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn get_wsl_health() -> Result<crate::wsl::resources::WslHealth, String> {
    tokio::task::spawn_blocking(move || {
        Ok(crate::wsl::resources::get_wsl_health())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn open_ide(name: String) -> Result<(), String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;
    let settings = settings::get_settings();
    tokio::task::spawn_blocking(move || {
        WslService::open_ide(&name, &settings.ide_command).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

/// Response for parse_image_reference command
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageReferenceInfo {
    pub registry: String,
    pub repository: String,
    pub tag: String,
    pub suggested_name: String,
    pub full_reference: String,
}

/// Parse a container image reference and return suggested name
#[tauri::command]
pub fn parse_image_reference(image: String) -> Result<ImageReferenceInfo, String> {
    use crate::oci::ImageReference;

    let parsed = ImageReference::parse(&image).map_err(|e| e.to_string())?;

    Ok(ImageReferenceInfo {
        registry: parsed.registry.clone(),
        repository: parsed.repository.clone(),
        tag: parsed.tag.clone(),
        suggested_name: parsed.suggested_name(),
        full_reference: parsed.full_reference(),
    })
}

#[tauri::command]
pub async fn create_from_image(
    app: AppHandle,
    image: String,
    distro_name: String,
    install_location: Option<String>,
    wsl_version: Option<u8>,
) -> Result<(), String> {
    use crate::settings::{get_settings, ContainerRuntime};

    validate_distro_name(&distro_name).map_err(|e| e.to_string())?;
    if let Some(ref loc) = install_location {
        validate_file_path(loc).map_err(|e| e.to_string())?;
    }
    if let Some(v) = wsl_version {
        validate_wsl_version(v).map_err(|e| e.to_string())?;
    }

    let settings = get_settings();
    let runtime = settings.container_runtime.clone();

    let app_handle = app.clone();
    let name_for_progress = distro_name.clone();

    tokio::task::spawn_blocking(move || {
        match runtime {
            ContainerRuntime::Builtin => {
                // Use built-in OCI implementation
                WslService::create_from_oci_image(
                    &image,
                    &distro_name,
                    install_location.as_deref(),
                    wsl_version,
                    Some(Box::new(move |downloaded, total, stage| {
                        let percent = if total > 0 {
                            Some((downloaded as f64 / total as f64) * 100.0)
                        } else {
                            None
                        };

                        let stage_name = if stage.contains("layer") {
                            "downloading"
                        } else if stage.contains("rootfs") {
                            "importing"
                        } else if stage == "Complete" {
                            "complete"
                        } else {
                            "downloading"
                        };

                        let _ = app_handle.emit(
                            "download-progress",
                            serde_json::json!({
                                "distroName": name_for_progress,
                                "stage": stage_name,
                                "bytesDownloaded": downloaded,
                                "totalBytes": if total > 0 { Some(total) } else { None },
                                "percent": percent
                            }),
                        );
                    })),
                )
                .map_err(|e| e.to_string())
            }
            ContainerRuntime::Docker => {
                // Use Docker CLI
                WslService::create_from_image(
                    &image,
                    &distro_name,
                    install_location.as_deref(),
                    wsl_version,
                    Some("docker"),
                )
                .map_err(|e| e.to_string())
            }
            ContainerRuntime::Podman => {
                // Use Podman CLI
                WslService::create_from_image(
                    &image,
                    &distro_name,
                    install_location.as_deref(),
                    wsl_version,
                    Some("podman"),
                )
                .map_err(|e| e.to_string())
            }
            ContainerRuntime::Custom(ref cmd) => {
                // Use custom runtime command
                WslService::create_from_image(
                    &image,
                    &distro_name,
                    install_location.as_deref(),
                    wsl_version,
                    Some(cmd.as_str()),
                )
                .map_err(|e| e.to_string())
            }
        }
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn list_online_distributions() -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(|| {
        WslService::list_online_distributions().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn list_downloadable_distributions() -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(|| {
        WslService::list_downloadable_distributions().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn quick_install_distribution(distro_id: String) -> Result<(), String> {
    // Run in blocking thread to avoid freezing UI during long Microsoft Store download
    tokio::task::spawn_blocking(move || {
        WslService::quick_install_distribution(&distro_id).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

/// Custom install with progress events - downloads rootfs and imports with progress tracking
#[tauri::command]
pub async fn custom_install_with_progress(
    app: AppHandle,
    distro_id: String,
    custom_name: String,
    install_location: Option<String>,
    wsl_version: Option<u8>,
) -> Result<(), String> {
    validate_new_distro_name(&custom_name).map_err(|e| e.to_string())?;
    if let Some(ref loc) = install_location {
        validate_file_path(loc).map_err(|e| e.to_string())?;
    }
    if let Some(v) = wsl_version {
        validate_wsl_version(v).map_err(|e| e.to_string())?;
    }

    // In mock mode, use simulated download
    if is_mock_mode() {
        return mock_install_with_progress(&app, &custom_name, wsl_version).await;
    }

    // Get download URL from catalog
    let download_url = distro_catalog::get_download_url(&distro_id).ok_or_else(|| {
        format!(
            "No direct download available for {}. Use Quick Install or Container Image instead.",
            distro_id
        )
    })?;

    // Resolve publisher checksums before downloading built-in images.
    let expected_checksum = distro_catalog::resolve_download_checksum(&distro_id, &download_url).await?;

    // Create temp file path with RAII guard for automatic cleanup
    let temp_dir = std::env::temp_dir();
    let tar_path = temp_dir.join(format!("wsl-download-{}.tar.gz", crate::wsl::unique_temp_tag()));
    let temp_guard = TempFileGuard::new(&tar_path);

    // Download with progress events and checksum verification
    download::download_with_progress_and_checksum(&app, &download_url, &tar_path, &custom_name, expected_checksum).await?;

    // Determine install location (use settings-based default if not specified)
    let location = match install_location {
        Some(ref loc) if !loc.is_empty() => loc.clone(),
        _ => crate::settings::get_default_distro_path(&custom_name),
    };

    // Create install directory
    std::fs::create_dir_all(&location)
        .map_err(|e| format!("Failed to create install directory: {}", e))?;

    // Emit importing stage
    let _ = app.emit(
        "download-progress",
        download::DownloadProgress {
            distro_name: custom_name.clone(),
            stage: "importing".to_string(),
            bytes_downloaded: 0,
            total_bytes: None,
            percent: None,
        },
    );

    // Import the distribution
    let tar_path_str = tar_path.to_string_lossy().to_string();
    let import_result = WslService::import_distribution_with_version(
        &custom_name,
        &location,
        &tar_path_str,
        wsl_version,
    );

    // Cleanup temp file automatically via Drop (guard will clean up when this function exits)
    // If import was successful, we can explicitly drop the guard here
    // If import failed, the guard will still clean up when the function returns the error
    drop(temp_guard);

    // Create metadata if import succeeded
    if import_result.is_ok() {
        use crate::wsl::executor::resource_monitor;
        use crate::metadata::{DistroMetadata, InstallSource};

        let registry_info = resource_monitor().get_all_distro_registry_info();
        if let Some(info) = registry_info.get(&custom_name) {
            let mut distro_metadata = DistroMetadata::new(
                info.id.clone(),
                custom_name.clone(),
                InstallSource::Download,
            );
            distro_metadata.download_url = Some(download_url.clone());
            distro_metadata.catalog_entry = Some(distro_id.clone());
            if let Err(e) = metadata::save_metadata(distro_metadata) {
                log::warn!("Failed to save install metadata: {}", e);
            } else {
                log::info!("Created metadata for installed distribution '{}'", custom_name);
            }
        } else {
            log::warn!("Could not find GUID for installed distribution '{}' - metadata not created", custom_name);
        }
    }

    // Emit completion or error
    match &import_result {
        Ok(_) => {
            let _ = app.emit(
                "download-progress",
                download::DownloadProgress {
                    distro_name: custom_name.clone(),
                    stage: "complete".to_string(),
                    bytes_downloaded: 0,
                    total_bytes: None,
                    percent: Some(100.0),
                },
            );
        }
        Err(_) => {
            let _ = app.emit(
                "download-progress",
                download::DownloadProgress {
                    distro_name: custom_name.clone(),
                    stage: "error".to_string(),
                    bytes_downloaded: 0,
                    total_bytes: None,
                    percent: None,
                },
            );
        }
    }

    import_result.map_err(|e| e.to_string())
}

// WSL Configuration commands

#[tauri::command]
pub fn get_wsl_config() -> Result<WslConfig, String> {
    settings::read_wsl_config()
}

#[tauri::command]
pub fn save_wsl_config(config: WslConfig) -> Result<(), String> {
    settings::write_wsl_config(config)
}

#[tauri::command]
pub async fn get_wsl_conf(distro_name: String, id: Option<String>) -> Result<WslConf, String> {
    validate_distro_name(&distro_name).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || settings::read_wsl_conf(&distro_name, id.as_deref()))
        .await
        .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn get_wsl_conf_raw(distro_name: String, id: Option<String>) -> Result<Option<String>, String> {
    validate_distro_name(&distro_name).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || settings::read_wsl_conf_raw(&distro_name, id.as_deref()))
        .await
        .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn save_wsl_conf(distro_name: String, config: WslConf) -> Result<(), String> {
    validate_distro_name(&distro_name).map_err(|e| e.to_string())?;
    // Reject field values that could inject INI lines or escape the root heredoc used to
    // write /etc/wsl.conf (newlines / control chars). Fails fast before spawning the
    // blocking write; write_wsl_conf re-validates as a defense-in-depth chokepoint.
    settings::validate_wsl_conf(&config).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || settings::write_wsl_conf(&distro_name, config))
        .await
        .map_err(|e| format!("Task failed: {}", e))?
}

// Custom Actions commands

#[tauri::command]
pub fn get_custom_actions() -> Vec<CustomAction> {
    actions::load_actions()
}

#[tauri::command]
pub fn add_custom_action(action: CustomAction) -> Result<Vec<CustomAction>, String> {
    actions::add_action(action)
}

#[tauri::command]
pub fn update_custom_action(action: CustomAction) -> Result<Vec<CustomAction>, String> {
    actions::update_action(action)
}

#[tauri::command]
pub fn delete_custom_action(id: String) -> Result<Vec<CustomAction>, String> {
    validate_action_id(&id).map_err(|e| e.to_string())?;
    actions::delete_action(&id)
}

#[tauri::command]
pub async fn execute_custom_action(action_id: String, distro: String, id: Option<String>, password: Option<String>) -> Result<ActionResult, String> {
    validate_action_id(&action_id).map_err(|e| e.to_string())?;
    validate_distro_name(&distro).map_err(|e| e.to_string())?;
    // Run in blocking thread to avoid freezing UI during long-running commands
    tokio::task::spawn_blocking(move || {
        actions::execute_action(&action_id, &distro, id.as_deref(), password.as_deref())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub fn export_custom_actions() -> Result<String, String> {
    actions::export_actions()
}

#[tauri::command]
pub fn export_custom_actions_to_file(path: String) -> Result<(), String> {
    actions::export_actions_to_file(&path)
}

#[tauri::command]
pub fn import_custom_actions(json: String, merge: bool) -> Result<Vec<CustomAction>, String> {
    actions::import_actions(&json, merge)
}

#[tauri::command]
pub fn import_custom_actions_from_file(path: String, merge: bool) -> Result<Vec<CustomAction>, String> {
    actions::import_actions_from_file(&path, merge)
}

#[tauri::command]
pub fn check_action_applies(action_id: String, distro: String) -> bool {
    // Validation failures just return false (action doesn't apply)
    if validate_action_id(&action_id).is_err() || validate_distro_name(&distro).is_err() {
        return false;
    }
    let actions = actions::load_actions();
    actions
        .iter()
        .find(|a| a.id == action_id)
        .map(|a| actions::action_applies_to_distro(a, &distro))
        .unwrap_or(false)
}

// Startup Actions command

#[tauri::command]
pub fn get_startup_actions_for_distro(distro_name: String) -> Vec<CustomAction> {
    if validate_distro_name(&distro_name).is_err() {
        return vec![];
    }
    actions::get_startup_actions_for_distro(&distro_name)
}

/// Install from a rootfs URL with progress events
fn rootfs_download_temp_path() -> std::path::PathBuf {
    std::env::temp_dir().join(format!(
        "wsl-rootfs-{}.tar.gz",
        crate::wsl::unique_temp_tag()
    ))
}

#[tauri::command]
pub async fn install_from_rootfs_url(
    app: AppHandle,
    url: String,
    name: String,
    install_location: Option<String>,
    wsl_version: Option<u8>,
) -> Result<(), String> {
    validate_url(&url).map_err(|e| e.to_string())?;
    validate_new_distro_name(&name).map_err(|e| e.to_string())?;
    if let Some(ref loc) = install_location {
        validate_file_path(loc).map_err(|e| e.to_string())?;
    }
    if let Some(v) = wsl_version {
        validate_wsl_version(v).map_err(|e| e.to_string())?;
    }

    // In mock mode, use simulated download
    if is_mock_mode() {
        return mock_install_with_progress(&app, &name, wsl_version).await;
    }

    // Create temp file path with RAII guard for automatic cleanup
    let tar_path = rootfs_download_temp_path();
    let temp_guard = TempFileGuard::new(&tar_path);

    // Download with progress events (no checksum for custom URLs)
    download::download_with_progress_and_checksum(&app, &url, &tar_path, &name, None).await?;

    // Determine install location (use settings-based default if not specified)
    let location = match install_location {
        Some(ref loc) if !loc.is_empty() => loc.clone(),
        _ => crate::settings::get_default_distro_path(&name),
    };

    // Create install directory
    std::fs::create_dir_all(&location)
        .map_err(|e| format!("Failed to create install directory: {}", e))?;

    // Emit importing stage
    let _ = app.emit(
        "download-progress",
        download::DownloadProgress {
            distro_name: name.clone(),
            stage: "importing".to_string(),
            bytes_downloaded: 0,
            total_bytes: None,
            percent: None,
        },
    );

    // Import the distribution
    let tar_path_str = tar_path.to_string_lossy().to_string();
    let import_result = WslService::import_distribution_with_version(
        &name,
        &location,
        &tar_path_str,
        wsl_version,
    );

    // Cleanup temp file automatically via Drop
    drop(temp_guard);

    // Create metadata if import succeeded
    if import_result.is_ok() {
        use crate::wsl::executor::resource_monitor;

        let registry_info = resource_monitor().get_all_distro_registry_info();
        if let Some(info) = registry_info.get(&name) {
            let mut distro_metadata = metadata::DistroMetadata::new(
                info.id.clone(),
                name.clone(),
                metadata::InstallSource::Lxc,
            );
            distro_metadata.download_url = Some(url.clone());
            if let Err(e) = metadata::save_metadata(distro_metadata) {
                log::warn!("Failed to save install metadata: {}", e);
            } else {
                log::info!("Created metadata for installed distribution '{}'", name);
            }
        } else {
            log::warn!("Could not find GUID for installed distribution '{}' - metadata not created", name);
        }
    }

    // Emit completion or error
    match &import_result {
        Ok(_) => {
            let _ = app.emit(
                "download-progress",
                download::DownloadProgress {
                    distro_name: name.clone(),
                    stage: "complete".to_string(),
                    bytes_downloaded: 0,
                    total_bytes: None,
                    percent: Some(100.0),
                },
            );
        }
        Err(_) => {
            let _ = app.emit(
                "download-progress",
                download::DownloadProgress {
                    distro_name: name.clone(),
                    stage: "error".to_string(),
                    bytes_downloaded: 0,
                    total_bytes: None,
                    percent: None,
                },
            );
        }
    }

    import_result.map_err(|e| e.to_string())
}

#[cfg(test)]
mod rootfs_temp_path_tests {
    use super::rootfs_download_temp_path;

    #[test]
    fn concurrent_downloads_use_distinct_temp_paths() {
        assert_ne!(rootfs_download_temp_path(), rootfs_download_temp_path());
    }
}

// Distro Catalog commands

#[tauri::command]
pub fn get_distro_catalog() -> DistroCatalog {
    distro_catalog::get_catalog()
}

#[tauri::command]
pub fn reset_distro_catalog() -> Result<DistroCatalog, String> {
    distro_catalog::reset_to_defaults()
}

#[tauri::command]
pub fn reset_download_distros() -> Result<DistroCatalog, String> {
    distro_catalog::reset_download_distros()
}

#[tauri::command]
pub fn reset_container_images() -> Result<DistroCatalog, String> {
    distro_catalog::reset_container_images()
}

#[tauri::command]
pub fn reset_ms_store_distros() -> Result<DistroCatalog, String> {
    distro_catalog::reset_ms_store_distros()
}

#[tauri::command]
pub fn add_download_distro(distro: DownloadDistro) -> Result<DistroCatalog, String> {
    validate_url(&distro.url).map_err(|e| e.to_string())?;
    distro_catalog::add_download_distro(distro)
}

#[tauri::command]
pub fn update_download_distro(distro: DownloadDistro) -> Result<DistroCatalog, String> {
    validate_url(&distro.url).map_err(|e| e.to_string())?;
    distro_catalog::update_download_distro(distro)
}

#[tauri::command]
pub fn delete_download_distro(id: String) -> Result<DistroCatalog, String> {
    distro_catalog::delete_download_distro(&id)
}

#[tauri::command]
pub fn add_container_image(image: ContainerImage) -> Result<DistroCatalog, String> {
    distro_catalog::add_container_image(image)
}

#[tauri::command]
pub fn update_container_image(image: ContainerImage) -> Result<DistroCatalog, String> {
    distro_catalog::update_container_image(image)
}

#[tauri::command]
pub fn delete_container_image(id: String) -> Result<DistroCatalog, String> {
    distro_catalog::delete_container_image(&id)
}

#[tauri::command]
pub fn update_ms_store_distro(distro_id: String, info: MsStoreDistroInfo) -> Result<DistroCatalog, String> {
    distro_catalog::update_ms_store_distro(distro_id, info)
}

#[tauri::command]
pub fn delete_ms_store_distro(distro_id: String) -> Result<DistroCatalog, String> {
    distro_catalog::delete_ms_store_distro(&distro_id)
}

// WSL Preflight & Version commands

/// Check if WSL is installed and ready to use
/// Returns a WslPreflightStatus indicating readiness or specific error
#[tauri::command]
pub async fn check_wsl_preflight() -> WslPreflightStatus {
    log::debug!("check_wsl_preflight called");
    let result = tokio::task::spawn_blocking(WslService::check_preflight)
        .await
        .unwrap_or_else(|e| WslPreflightStatus::Unknown {
            message: format!("Task failed: {}", e),
        });
    log::debug!("check_wsl_preflight returning {:?}", result);
    result
}

#[tauri::command]
pub async fn get_wsl_version() -> Result<WslVersionInfo, String> {
    tokio::task::spawn_blocking(|| {
        WslService::get_wsl_version().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn get_wsl_ip() -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(|| {
        WslService::get_wsl_ip().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn get_system_distro_info() -> Result<Option<crate::wsl::SystemDistroInfo>, String> {
    tokio::task::spawn_blocking(|| {
        WslService::get_system_distro_info().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn update_wsl(pre_release: bool, current_version: Option<String>) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        WslService::update_wsl(pre_release, current_version.as_deref()).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

// Manage Distribution commands

#[tauri::command]
pub async fn move_distribution(name: String, location: String) -> Result<(), String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;
    validate_file_path(&location).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        WslService::move_distribution(&name, &location).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn set_sparse(name: String, enabled: bool) -> Result<(), String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        WslService::set_sparse(&name, enabled).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn set_distro_default_user(name: String, username: String) -> Result<(), String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;
    // Username validation is done in the core function
    tokio::task::spawn_blocking(move || {
        WslService::set_default_user(&name, &username).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn resize_distribution(name: String, size: String) -> Result<(), String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        WslService::resize_distribution(&name, &size).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn compact_distribution(name: String) -> Result<CompactResult, String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        WslService::compact_distribution(&name).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn set_distro_version(name: String, version: u8) -> Result<(), String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;
    validate_wsl_version(version).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        WslService::set_distro_version(&name, version).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn rename_distribution(
    id: String,
    new_name: String,
    update_terminal_profile: bool,
    update_shortcut: bool,
) -> Result<String, String> {
    // Validate the new name
    validate_new_distro_name(&new_name).map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        WslService::rename_distribution(&id, &new_name, update_terminal_profile, update_shortcut)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

// Disk Mount commands

#[tauri::command]
pub async fn mount_disk(options: MountDiskOptions) -> Result<(), String> {
    validate_disk_path(&options.disk_path).map_err(|e| e.to_string())?;
    if let Some(ref name) = options.mount_name {
        // Mount name should be alphanumeric + underscore/dash
        if !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
            return Err("Mount name can only contain alphanumeric characters, underscores, and dashes".to_string());
        }
    }
    tokio::task::spawn_blocking(move || {
        WslService::mount_disk(&options).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn unmount_disk(disk_path: Option<String>) -> Result<(), String> {
    if let Some(ref path) = disk_path {
        validate_file_path(path).map_err(|e| e.to_string())?;
    }
    tokio::task::spawn_blocking(move || {
        WslService::unmount_disk(disk_path.as_deref()).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn list_mounted_disks() -> Result<Vec<MountedDisk>, String> {
    tokio::task::spawn_blocking(|| {
        WslService::list_mounted_disks().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[tauri::command]
pub async fn list_physical_disks() -> Result<Vec<PhysicalDisk>, String> {
    tokio::task::spawn_blocking(|| {
        WslService::list_physical_disks().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

// E2E Testing commands

/// Mock install with progress - simulates download and import with progress events
/// This is used internally when running in mock mode to avoid network operations
async fn mock_install_with_progress(
    app: &AppHandle,
    distro_name: &str,
    wsl_version: Option<u8>,
) -> Result<(), String> {
    use crate::wsl::executor::{mock_wsl_executor, resource_monitor};
    use tauri::Emitter;

    // Simulate download with progress events
    download::simulate_download_with_progress(app, distro_name).await?;

    // Emit importing stage
    let _ = app.emit(
        "download-progress",
        download::DownloadProgress {
            distro_name: distro_name.to_string(),
            stage: "importing".to_string(),
            bytes_downloaded: 0,
            total_bytes: None,
            percent: None,
        },
    );

    // Use mock executor to simulate import (adds distro to mock state)
    if let Some(_mock) = mock_wsl_executor() {
        // Simulate import delay
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;

        // The import already happens through the mock executor's install function
        // We just need to call the WSL service which uses the mock
        let result = tokio::task::spawn_blocking({
            let name = distro_name.to_string();
            move || {
                WslService::import_distribution_with_version(
                    &name,
                    "mock-location",
                    "mock-tarball.tar",
                    wsl_version,
                )
            }
        })
        .await
        .map_err(|e| format!("Task failed: {}", e))?;

        match result {
            Ok(_) => {
                // Create mock metadata
                let registry_info = resource_monitor().get_all_distro_registry_info();
                if let Some(info) = registry_info.get(distro_name) {
                    let distro_metadata = metadata::DistroMetadata::new(
                        info.id.clone(),
                        distro_name.to_string(),
                        metadata::InstallSource::Download,
                    );
                    let _ = metadata::save_metadata(distro_metadata);
                }

                let _ = app.emit(
                    "download-progress",
                    download::DownloadProgress {
                        distro_name: distro_name.to_string(),
                        stage: "complete".to_string(),
                        bytes_downloaded: 0,
                        total_bytes: None,
                        percent: Some(100.0),
                    },
                );
                Ok(())
            }
            Err(e) => {
                let _ = app.emit(
                    "download-progress",
                    download::DownloadProgress {
                        distro_name: distro_name.to_string(),
                        stage: "error".to_string(),
                        bytes_downloaded: 0,
                        total_bytes: None,
                        percent: None,
                    },
                );
                Err(e.to_string())
            }
        }
    } else {
        Err("Mock executor not available".to_string())
    }
}

/// Configure mock download behavior (only works in mock mode)
/// delay_ms: milliseconds to simulate download
/// error: optional error message to simulate download failure
#[tauri::command]
pub fn set_mock_download_cmd(delay_ms: u64, error: Option<String>) -> Result<(), String> {
    if !is_mock_mode() {
        return Err("set_mock_download is only available in mock mode".to_string());
    }
    download::set_mock_download(true, delay_ms, error);
    Ok(())
}

/// Reset mock download state (only works in mock mode)
#[tauri::command]
pub fn reset_mock_download_cmd() -> Result<(), String> {
    if !is_mock_mode() {
        return Err("reset_mock_download is only available in mock mode".to_string());
    }
    download::reset_mock_download();
    Ok(())
}

/// Reset mock state to defaults (only works in mock mode)
/// This is used by E2E tests to ensure a clean state between tests
#[tauri::command]
pub fn reset_mock_state_cmd() -> Result<(), String> {
    if is_mock_mode() {
        reset_mock_state();
        download::reset_mock_download();
        metadata::reset_mock_metadata();
        actions::reset_mock_actions();
        Ok(())
    } else {
        Err("reset_mock_state is only available in mock mode".to_string())
    }
}

/// Check if the app is running in mock mode (for E2E tests)
#[tauri::command]
pub fn is_mock_mode_cmd() -> bool {
    is_mock_mode()
}

/// Set a mock error for a specific operation (only works in mock mode)
/// This is used by E2E tests to simulate error scenarios
/// operation: "start", "stop", "delete", "shutdown", "list", "update"
/// error_type: "timeout", "command_failed", "not_found", "cancelled"
/// delay_ms: milliseconds to wait before returning the error
#[tauri::command]
pub fn set_mock_error_cmd(operation: String, error_type: String, delay_ms: u64) -> Result<(), String> {
    if !is_mock_mode() {
        return Err("set_mock_error is only available in mock mode".to_string());
    }

    let mock_error_type = match error_type.as_str() {
        "timeout" => MockErrorType::Timeout,
        "command_failed" => MockErrorType::CommandFailed,
        "not_found" => MockErrorType::DistroNotFound,
        "cancelled" => MockErrorType::Cancelled,
        _ => return Err(format!("Unknown error type: {}. Use 'timeout', 'command_failed', 'not_found', or 'cancelled'", error_type)),
    };

    set_mock_error(&operation, mock_error_type, delay_ms);
    Ok(())
}

/// Clear all mock error configurations (only works in mock mode)
/// This is used by E2E tests to reset error simulation
#[tauri::command]
pub fn clear_mock_errors_cmd() -> Result<(), String> {
    if is_mock_mode() {
        clear_mock_errors();
        Ok(())
    } else {
        Err("clear_mock_errors is only available in mock mode".to_string())
    }
}

/// Configure stubborn shutdown simulation (only works in mock mode)
/// When enabled, graceful shutdown won't stop all distros, triggering --force escalation
/// This is used by E2E tests to test the force kill escalation path
#[tauri::command]
pub fn set_stubborn_shutdown_cmd(enabled: bool) -> Result<(), String> {
    if is_mock_mode() {
        set_stubborn_shutdown(enabled);
        Ok(())
    } else {
        Err("set_stubborn_shutdown is only available in mock mode".to_string())
    }
}

/// Check if force shutdown was used during last force_kill_wsl call (only works in mock mode)
/// This is used by E2E tests to verify the escalation path was triggered
#[tauri::command]
pub fn was_force_shutdown_used_cmd() -> Result<bool, String> {
    if is_mock_mode() {
        Ok(was_force_shutdown_used())
    } else {
        Err("was_force_shutdown_used is only available in mock mode".to_string())
    }
}

/// Set the mock update result (only works in mock mode)
/// result_type: "already_up_to_date" or "updated"
/// old_version: previous version (only used when result_type is "updated")
/// new_version: new version (only used when result_type is "updated")
#[tauri::command]
pub fn set_mock_update_result_cmd(
    result_type: String,
    old_version: Option<String>,
    new_version: Option<String>,
) -> Result<(), String> {
    if !is_mock_mode() {
        return Err("set_mock_update_result is only available in mock mode".to_string());
    }

    use crate::wsl::set_mock_update_result;
    use crate::wsl::MockUpdateResult;

    let result = match result_type.as_str() {
        "already_up_to_date" => MockUpdateResult::AlreadyUpToDate,
        "updated" => {
            let old = old_version.ok_or("old_version is required for 'updated' result")?;
            let new = new_version.ok_or("new_version is required for 'updated' result")?;
            MockUpdateResult::Updated { old_version: old, new_version: new }
        }
        _ => return Err(format!("Unknown result type: {}. Use 'already_up_to_date' or 'updated'", result_type)),
    };

    set_mock_update_result(result);
    Ok(())
}

// Terminal Detection commands

/// Get installed Windows Store terminal applications
/// Returns a list of detected terminals with their installation status
#[tauri::command]
pub fn get_installed_terminals() -> Vec<InstalledTerminal> {
    terminal_executor()
        .detect_store_terminals()
        .into_values()
        .collect()
}

// Distro Metadata commands

/// Get all distro metadata (installation source information)
/// Returns HashMap keyed by GUID (distro_id)
#[tauri::command]
pub fn get_all_distro_metadata() -> std::collections::HashMap<String, DistroMetadata> {
    metadata::get_all_metadata()
}

/// Get metadata for a specific distribution by ID (GUID)
#[tauri::command]
pub fn get_distro_metadata(id: String) -> Option<DistroMetadata> {
    metadata::get_metadata(&id)
}

/// Get metadata for a specific distribution by name (for backwards compatibility)
#[tauri::command]
pub fn get_distro_metadata_by_name(name: String) -> Option<DistroMetadata> {
    if validate_distro_name(&name).is_err() {
        return None;
    }
    metadata::get_metadata_by_name(&name)
}

/// Save metadata for a distribution (uses distro_id as key)
/// Note: Backend now manages metadata creation for most operations.
/// This command is kept for manual metadata correction if needed.
#[tauri::command]
pub fn save_distro_metadata(metadata_entry: DistroMetadata) -> Result<(), String> {
    validate_distro_name(&metadata_entry.distro_name).map_err(|e| e.to_string())?;
    metadata::save_metadata(metadata_entry)
}

/// Delete metadata for a distribution by ID (GUID)
#[tauri::command]
pub fn delete_distro_metadata(id: String) -> Result<(), String> {
    metadata::delete_metadata(&id)
}

/// Delete metadata for a distribution by name (for backwards compatibility)
#[tauri::command]
pub fn delete_distro_metadata_by_name(name: String) -> Result<(), String> {
    validate_distro_name(&name).map_err(|e| e.to_string())?;
    metadata::delete_metadata_by_name(&name)
}

/// Open the Windows Subsystem for Linux Settings app
#[tauri::command]
pub async fn open_wsl_settings() -> Result<(), String> {
    use crate::utils::hidden_command;

    tokio::task::spawn_blocking(|| {
        // WSL Settings app is installed at C:\Program Files\WSL\wslsettings\wslsettings.exe
        let wsl_settings_path = r"C:\Program Files\WSL\wslsettings\wslsettings.exe";

        hidden_command(wsl_settings_path)
            .spawn()
            .map_err(|e| format!("Failed to open WSL Settings: {}. Is WSL installed?", e))?;

        Ok(())
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

// Logging commands

/// Set the log level at runtime (true = debug, false = info)
#[tauri::command]
pub fn set_debug_logging(enabled: bool) {
    let level = if enabled {
        log::LevelFilter::Debug
    } else {
        log::LevelFilter::Info
    };
    log::set_max_level(level);
    log::info!("Log level changed to {:?}", level);
}

/// Get the path to the log file directory for support/troubleshooting
#[tauri::command]
pub fn get_log_path() -> String {
    utils::get_config_dir().join("logs").to_string_lossy().to_string()
}

/// Microsoft Store Product ID for WSL UI
const STORE_PRODUCT_ID: &str = "9p8548knj2m9";

/// Open the Microsoft Store review page for WSL UI
///
/// This is a dedicated command for opening the Store review page because
/// Tauri's shell plugin only allows http(s)://, mailto:, and tel:// protocols.
/// The ms-windows-store:// protocol requires using the Windows shell directly.
#[tauri::command]
pub fn open_store_review() -> Result<(), String> {
    let url = format!("ms-windows-store://review/?ProductId={}", STORE_PRODUCT_ID);

    log::info!("Opening Microsoft Store review page");

    utils::hidden_command("cmd")
        .args(["/c", "start", "", &url])
        .spawn()
        .map_err(|e| format!("Failed to open Store review page: {}", e))?;

    Ok(())
}

// ===========================================================================
// WSL Distribution Sources commands (DistributionListUrl / Append)
// ===========================================================================

use crate::wsl::distro_sources::{
    self, DistroSource, ManifestPreview,
};

/// Read the currently registered WSL distribution source from HKLM.
#[tauri::command]
pub async fn get_distro_source() -> Result<Option<DistroSource>, String> {
    tokio::task::spawn_blocking(|| {
        distro_sources::read_current_source()
            .map_err(AppError::from)
            .map_err(String::from)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

/// Fetch and parse a remote manifest URL into a preview the UI can render
/// before the user applies anything.
#[tauri::command]
pub async fn preview_distro_manifest(url: String) -> Result<ManifestPreview, String> {
    tokio::task::spawn_blocking(move || {
        distro_sources::fetch_and_preview(&url)
            .map_err(AppError::from)
            .map_err(String::from)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

/// Write a distribution source to HKLM (will prompt for elevation).
/// The same call clears the opposite registry value, so we never leave both
/// `DistributionListUrl` and `DistributionListUrlAppend` set at once.
#[tauri::command]
pub async fn apply_distro_source(source: DistroSource) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        distro_sources::apply_source(&source)
            .map_err(AppError::from)
            .map_err(String::from)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

/// Clear both `DistributionListUrl` and `DistributionListUrlAppend` from
/// HKLM (will prompt for elevation).
#[tauri::command]
pub async fn clear_distro_source() -> Result<(), String> {
    tokio::task::spawn_blocking(|| {
        distro_sources::clear_source()
            .map_err(AppError::from)
            .map_err(String::from)
    })
    .await
    .map_err(|e| format!("Task failed: {}", e))?
}

#[cfg(test)]
mod store_review_tests {
    use super::*;

    #[test]
    fn store_product_id_is_correct() {
        // Verify the Store Product ID matches what's in README.md
        // https://apps.microsoft.com/detail/9p8548knj2m9
        assert_eq!(STORE_PRODUCT_ID, "9p8548knj2m9");
    }

    #[test]
    fn store_url_format_is_correct() {
        let url = format!("ms-windows-store://review/?ProductId={}", STORE_PRODUCT_ID);
        assert_eq!(url, "ms-windows-store://review/?ProductId=9p8548knj2m9");
        assert!(url.starts_with("ms-windows-store://"));
        assert!(url.contains("review"));
        assert!(url.contains("ProductId="));
    }
}

#[cfg(test)]
mod rdp_port_conflict_tests {
    /// Test helper to parse port conflict output (same logic as check_xrdp_port_conflict)
    fn parse_port_conflict_output(result: &str) -> Option<u16> {
        if result.starts_with("port_conflict:") {
            if let Some(port_str) = result.strip_prefix("port_conflict:") {
                return port_str.trim().parse::<u16>().ok();
            }
        }
        None
    }

    #[test]
    fn parses_port_conflict_with_standard_port() {
        assert_eq!(parse_port_conflict_output("port_conflict:3390"), Some(3390));
    }

    #[test]
    fn parses_port_conflict_with_custom_port() {
        assert_eq!(parse_port_conflict_output("port_conflict:3391"), Some(3391));
    }

    #[test]
    fn parses_port_conflict_with_default_rdp_port() {
        assert_eq!(parse_port_conflict_output("port_conflict:3389"), Some(3389));
    }

    #[test]
    fn returns_none_for_no_conflict() {
        assert_eq!(parse_port_conflict_output("no_conflict"), None);
    }

    #[test]
    fn returns_none_for_not_installed() {
        assert_eq!(parse_port_conflict_output("not_installed"), None);
    }

    #[test]
    fn returns_none_for_empty_string() {
        assert_eq!(parse_port_conflict_output(""), None);
    }

    #[test]
    fn returns_none_for_invalid_port() {
        assert_eq!(parse_port_conflict_output("port_conflict:invalid"), None);
    }

    #[test]
    fn handles_whitespace_in_port() {
        assert_eq!(parse_port_conflict_output("port_conflict: 3390 "), Some(3390));
    }
}

#[cfg(test)]
mod wsl_config_timeout_tests {
    use super::*;

    #[test]
    fn returns_true_when_both_timeouts_configured() {
        let content = r#"
[wsl2]
instanceIdleTimeout=-1
vmIdleTimeout=-1
"#;
        let result = parse_wsl_config_timeouts(content);
        assert!(result.timeouts_configured);
    }

    #[test]
    fn returns_true_with_spaces_around_equals() {
        let content = r#"
[wsl2]
instanceIdleTimeout = -1
vmIdleTimeout = -1
"#;
        let result = parse_wsl_config_timeouts(content);
        assert!(result.timeouts_configured);
    }

    #[test]
    fn returns_false_when_only_instance_timeout() {
        let content = r#"
[wsl2]
instanceIdleTimeout=-1
"#;
        let result = parse_wsl_config_timeouts(content);
        assert!(!result.timeouts_configured);
    }

    #[test]
    fn returns_false_when_only_vm_timeout() {
        let content = r#"
[wsl2]
vmIdleTimeout=-1
"#;
        let result = parse_wsl_config_timeouts(content);
        assert!(!result.timeouts_configured);
    }

    #[test]
    fn returns_false_for_empty_content() {
        let result = parse_wsl_config_timeouts("");
        assert!(!result.timeouts_configured);
    }

    #[test]
    fn ignores_commented_lines() {
        let content = r#"
[wsl2]
# instanceIdleTimeout=-1
# vmIdleTimeout=-1
"#;
        let result = parse_wsl_config_timeouts(content);
        assert!(!result.timeouts_configured);
    }

    #[test]
    fn handles_mixed_case() {
        let content = r#"
[wsl2]
INSTANCEIDLETIMEOUT=-1
VMIDLETIMEOUT=-1
"#;
        let result = parse_wsl_config_timeouts(content);
        assert!(result.timeouts_configured);
    }

    #[test]
    fn handles_lowercase() {
        let content = r#"
[wsl2]
instanceidletimeout=-1
vmidletimeout=-1
"#;
        let result = parse_wsl_config_timeouts(content);
        assert!(result.timeouts_configured);
    }

    #[test]
    fn returns_false_when_timeout_not_minus_one() {
        let content = r#"
[wsl2]
instanceIdleTimeout=60
vmIdleTimeout=120
"#;
        let result = parse_wsl_config_timeouts(content);
        assert!(!result.timeouts_configured);
    }

    #[test]
    fn returns_true_with_one_commented_one_active() {
        // Only vmIdleTimeout is active
        let content = r#"
[wsl2]
# instanceIdleTimeout=-1
vmIdleTimeout=-1
"#;
        let result = parse_wsl_config_timeouts(content);
        assert!(!result.timeouts_configured);
    }

    #[test]
    fn handles_leading_whitespace() {
        let content = r#"
[wsl2]
  instanceIdleTimeout=-1
  vmIdleTimeout=-1
"#;
        let result = parse_wsl_config_timeouts(content);
        assert!(result.timeouts_configured);
    }

    #[test]
    fn handles_other_settings_present() {
        let content = r#"
[wsl2]
memory=4GB
processors=2
instanceIdleTimeout=-1
swap=8GB
vmIdleTimeout=-1
localhostForwarding=true
"#;
        let result = parse_wsl_config_timeouts(content);
        assert!(result.timeouts_configured);
    }
}

#[cfg(test)]
mod port_hex_conversion_tests {
    #[test]
    fn converts_default_rdp_port() {
        assert_eq!(format!("{:04X}", 3389u16), "0D3D");
    }

    #[test]
    fn converts_common_xrdp_port() {
        assert_eq!(format!("{:04X}", 3390u16), "0D3E");
    }

    #[test]
    fn converts_custom_port() {
        assert_eq!(format!("{:04X}", 3391u16), "0D3F");
    }

    #[test]
    fn converts_high_port() {
        assert_eq!(format!("{:04X}", 49152u16), "C000");
    }

    #[test]
    fn converts_low_port() {
        assert_eq!(format!("{:04X}", 22u16), "0016");
    }
}

#[cfg(test)]
mod config_pending_comparison_tests {
    use super::{OffsetDateTime, Rfc3339};

    #[test]
    fn config_times_are_checked_and_preserve_windows_precision() {
        use std::time::{Duration, UNIX_EPOCH};
        let too_late = UNIX_EPOCH + Duration::from_secs(253_402_300_800);
        assert!(super::config_file_time(too_late).is_err());
        let before = super::config_file_time(UNIX_EPOCH - Duration::from_nanos(100)).unwrap();
        assert_eq!(before.unix_timestamp_nanos(), -100);
    }

    fn at(hour: u8) -> OffsetDateTime {
        let value = format!("2024-01-15T{hour:02}:00:00Z");
        OffsetDateTime::parse(&value, &Rfc3339).unwrap()
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "requires running WSL2 and a test profile with .wslconfig dated between VM boot and the oldest client"]
    async fn native_vm_predates_config_and_clients() {
        assert!(crate::utils::get_user_profile().ends_with("wsl-ui-test-profile"));
        let status = super::check_wsl_config_pending().await.unwrap();
        assert!(status.pending_restart, "missed a post-boot edit: {status:?}");
        assert!(status.wsl_started.is_some());
    }

    // Exercise the same comparison that builds the Tauri response.
    fn is_pending_restart(config_modified: Option<OffsetDateTime>, wsl_started: Option<OffsetDateTime>) -> bool {
        super::config_pending_status(config_modified, wsl_started).pending_restart
    }

    #[test]
    fn utility_vm_survives_client_churn_and_distro_restarts() {
        let started = super::vm_start_from_processes(
            "wslservice.exe 2024-01-14T11:00:00Z\r\n\
             wsl.exe 2024-01-15T12:00:00Z\r\n\
             wslhost.exe 2024-01-15T11:00:00Z\r\n\
             VmmemWSL 2024-01-15T10:00:00+01:00\r\n",
        ).unwrap();
        assert_eq!(started, Some(at(9)));
        assert!(is_pending_restart(Some(at(10)), started));
    }

    #[test]
    fn multiple_users_vms_cannot_be_disambiguated_by_age() {
        // The current user's VM could be either process, even if one host is visible.
        let rows = "vmmemWSL 2024-01-15T09:00:00Z\n\
                    vmmemWSL 2024-01-15T11:00:00Z\n\
                    wslhost.exe 2024-01-15T11:01:00Z";
        assert!(super::vm_start_from_processes(rows).is_err());
    }

    #[test]
    fn an_uncorroborated_vm_cannot_create_or_clear_a_warning() {
        // A foreign VM and a local VM with no visible hosts (e.g. idle)
        // are indistinguishable. Only an empty inventory confirms shutdown.
        assert!(super::vm_start_from_processes("vmmemWSL 2024-01-15T09:00:00Z").is_err());
        assert!(super::vm_start_from_processes(
            "wslhost.exe 2024-01-15T09:00:00Z\nvmmemWSL 2024-01-15T11:00:00Z",
        ).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn only_a_current_user_wsl2_host_can_corroborate_the_vm() {
        // Exercise the actual PowerShell query without accessing CIM or launching WSL.
        let script = [
            r#"
            function Get-CimInstance {
                $boot = [datetime]::Parse('2024-01-15T09:00:00Z').ToUniversalTime()
                $hostArgs = 'wslhost.exe --vm-id {12345678-1234-1234-1234-123456789012} --handle 4'
                [pscustomobject]@{ Name='vmmemWSL'; CreationDate=$boot }
                [pscustomobject]@{ Name='wslhost.exe'; CreationDate=$boot.AddMinutes(1); CommandLine='wslhost.exe --handle 2' }
                [pscustomobject]@{ Name='wslhost.exe'; CreationDate=$boot.AddMinutes(2); CommandLine=$hostArgs; Foreign=$true }
                if ($localHost) {
                    # A later host for the same VM exited before owner lookup.
                    [pscustomobject]@{ Name='wslhost.exe'; CreationDate=$boot.AddMinutes(4); CommandLine=$hostArgs; Gone=$true }
                    [pscustomobject]@{ Name='wslhost.exe'; CreationDate=$boot.AddMinutes(3); CommandLine=$hostArgs }
                }
            }
            function Invoke-CimMethod($InputObject) {
                if ($InputObject.Gone) { throw 'Host exited' }
                $ownerSid = if ($InputObject.Foreign) { 'other' } else { [Security.Principal.WindowsIdentity]::GetCurrent().User.Value }
                [pscustomobject]@{ ReturnValue=0; Sid=$ownerSid }
            }
            $query = {
            "#,
            include_str!("wsl/vm_start.ps1"),
            "\n}\n$localHost = $false\n& $query\n'---'\n$localHost = $true\n& $query",
        ].concat();
        let output = crate::utils::hidden_command("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        let stdout = String::from_utf8_lossy(&output.stdout);
        let (foreign, local) = stdout.split_once("---").unwrap();
        assert!(super::vm_start_from_processes(foreign).is_err());
        assert_eq!(super::vm_start_from_processes(local).unwrap(),
            Some(at(9)));
    }

    #[test]
    fn oldest_wslhost_is_a_fallback_on_older_windows() {
        let started = super::vm_start_from_processes(
            "wslhost.exe 2024-01-15T10:00:00Z\nwslhost.exe 2024-01-15T09:00:00Z",
        ).unwrap();
        assert_eq!(started, Some(at(9)));
    }

    #[test]
    fn clients_and_unrelated_vms_do_not_keep_the_warning_alive() {
        assert_eq!(super::vm_start_from_processes("").unwrap(), None);
        assert_eq!(super::vm_start_from_processes(
            "wsl.exe 2024-01-15T10:00:00Z\nvmmem 2024-01-12T08:00:00Z",
        ).unwrap(), None);
    }

    #[test]
    fn malformed_timestamps_do_not_clear_an_existing_warning() {
        assert!(super::vm_start_from_processes("vmmemWSL unknown").is_err());
    }

    #[test]
    fn returns_true_when_config_modified_after_wsl_started() {
        let wsl_started = at(9);
        let config_modified = at(10);

        assert!(is_pending_restart(Some(config_modified), Some(wsl_started)));
    }

    #[test]
    fn returns_false_when_config_modified_before_wsl_started() {
        let config_modified = at(8);
        let wsl_started = at(9);

        assert!(!is_pending_restart(Some(config_modified), Some(wsl_started)));
    }

    #[test]
    fn returns_false_when_times_are_equal() {
        let time = at(9);

        assert!(!is_pending_restart(Some(time), Some(time)));
    }

    #[test]
    fn returns_false_when_no_config_modified_time() {
        let wsl_started = at(9);

        assert!(!is_pending_restart(None, Some(wsl_started)));
    }

    #[test]
    fn returns_false_when_no_wsl_started_time() {
        let config_modified = at(10);

        assert!(!is_pending_restart(Some(config_modified), None));
    }

    #[test]
    fn returns_false_when_both_times_missing() {
        assert!(!is_pending_restart(None, None));
    }

    #[test]
    fn handles_subsecond_differences() {
        let wsl_started = at(9);
        let config_modified = wsl_started + time::Duration::nanoseconds(100);
        let status = super::config_pending_status(Some(config_modified), Some(wsl_started));
        assert_eq!(status.config_modified.as_deref(), Some("2024-01-15T09:00:00.0000001Z"));

        assert!(is_pending_restart(Some(config_modified), Some(wsl_started)));
    }
}

