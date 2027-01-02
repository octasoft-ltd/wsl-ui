// Prevents additional console window on Windows in release
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod actions;
mod commands;
mod constants;
mod distro_catalog;
mod docker;
mod download;
mod error;
mod keepalive;
mod metadata;
mod oci;
mod settings;
mod temp_file_guard;
mod tray;
mod utils;
mod validation;
mod wsl;

use commands::{
    add_container_image, add_custom_action, add_download_distro,
    check_action_applies, clone_distribution, create_from_image,
    custom_install_with_progress, delete_container_image,
    delete_custom_action, delete_distribution, delete_download_distro, delete_ms_store_distro,
    execute_custom_action, export_custom_actions, export_custom_actions_to_file, export_distribution,
    get_custom_actions, get_distro_catalog, get_distribution_disk_size,
    get_distribution_vhd_size, get_distribution_os_info, get_resource_stats, get_wsl_health, check_wsl_preflight, get_wsl_version, get_wsl_ip, get_system_distro_info, get_settings,
    get_startup_actions_for_distro, get_wsl_conf, get_wsl_conf_raw, get_wsl_config, hide_window, import_custom_actions, import_custom_actions_from_file,
    import_distribution, install_from_rootfs_url, is_mock_mode_cmd, list_distributions,
    list_downloadable_distributions, list_online_distributions, move_distribution, open_file_explorer, open_folder, open_ide,
    get_distribution_location, get_default_distro_path, parse_image_reference,
    open_terminal, open_system_terminal, run_action_in_terminal, quick_install_distribution, quit_app, refresh_tray_menu, rename_distribution, resize_distribution, compact_distribution,
    reset_distro_catalog, reset_download_distros, reset_container_images, reset_ms_store_distros, reset_mock_state_cmd, set_mock_error_cmd, clear_mock_errors_cmd, set_stubborn_shutdown_cmd, was_force_shutdown_used_cmd, set_mock_download_cmd, reset_mock_download_cmd, set_mock_update_result_cmd, get_installed_terminals, restart_distribution, save_settings,
    save_wsl_conf, save_wsl_config, set_default_distribution, set_distro_default_user, set_distro_version, set_sparse, shutdown_all, force_kill_wsl, start_distribution,
    set_keep_alive_distro,
    stop_distribution, force_stop_distribution, update_container_image, update_custom_action, update_download_distro,
    update_ms_store_distro, update_wsl, validate_install_path,
    // Disk Mount commands
    mount_disk, unmount_disk, list_mounted_disks, list_physical_disks,
    // Distro Metadata commands
    get_all_distro_metadata, get_distro_metadata, get_distro_metadata_by_name, save_distro_metadata, delete_distro_metadata, delete_distro_metadata_by_name,
    // WSL Settings
    open_wsl_settings,
    // Logging commands
    set_debug_logging, get_log_path,
    // Store review
    open_store_review,
    // RDP commands
    detect_rdp, check_wsl_config_timeouts, check_wsl_config_pending, open_rdp, open_terminal_with_message,
    // Distribution sources (HKLM DistributionListUrl)
    get_distro_source, preview_distro_manifest, apply_distro_source, clear_distro_source,
    // GPU commands
    get_distro_gpu_status, check_nvidia_container_toolkit,
};
use tauri::{
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager,
};
use wsl::WslService;

/// Show the main window properly on Windows
fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        // On Windows, we need to:
        // 1. Show the window (if hidden)
        // 2. Unminimize it (if minimized)
        // 3. Set focus to bring it to front
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

// Resolve the configured terminal and launch it off the native event loop.
fn launch_tray_terminal(app: AppHandle, name: String) {
    tauri::async_runtime::spawn(async move {
        let result = tokio::task::spawn_blocking(move || {
            let settings = settings::get_settings();
            WslService::open_terminal(&name, None, &settings.terminal_command)
        }).await;
        match result {
            Ok(Ok(())) => {
                // Opening a terminal can start a previously stopped distribution.
                let _ = app.emit("distro-state-changed", ());
            }
            Ok(Err(e)) => log::error!("Tray terminal launch failed: {e}"),
            Err(e) => log::error!("Tray terminal task failed: {e}"),
        }
    });
}

fn setup_tray(app: &mut tauri::App) -> tauri::Result<()> {
    // Create initial tray menu (skip WSL query to avoid blocking startup)
    let menu = tray::initial_menu(app.handle())?;

    // Build tray icon
    let icon = app.default_window_icon()
        .ok_or_else(|| tauri::Error::InvalidIcon(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "Default window icon not found"
        )))?;
    let tray = TrayIconBuilder::new()
        .icon(icon.clone())
        .menu(&menu)
        .tooltip("WSL UI")
        .on_menu_event(|app, event| {
            let event_id = event.id.as_ref();
            match event_id {
                "show" => {
                    show_main_window(app);
                }
                "shutdown_all" => {
                    let app_handle = app.clone();
                    tauri::async_runtime::spawn(async move {
                        match tokio::task::spawn_blocking(WslService::shutdown_all).await {
                            Ok(Ok(())) => {
                                let _ = app_handle.emit("distro-state-changed", serde_json::json!({ "shutdown": true }));
                            }
                            result => log::error!("Tray shutdown failed: {:?}", result),
                        }
                    });
                }
                "quit" => {
                    app.exit(0);
                }
                id if id.starts_with("terminal_") => {
                    // Extract distro name from the menu item ID
                    let distro_name = id.strip_prefix("terminal_").unwrap_or("");
                    if !distro_name.is_empty() {
                        launch_tray_terminal(app.clone(), distro_name.to_owned());
                    }
                }
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, event| {
            let app = tray.app_handle();
            match event {
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } => {
                    // Left-click: show window
                    show_main_window(app);
                }
                TrayIconEvent::Enter { .. } => {
                    // Keep the current menu usable while refreshing in the background.
                    let app_handle = app.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Err(e) = tray::refresh(app_handle, None).await {
                            log::warn!("Tray refresh failed: {e}");
                        }
                    });
                }
                _ => {}
            }
        })
        .build(app)?;

    app.manage(tray);
    Ok(())
}

fn main() -> std::process::ExitCode {
    // Get the log directory path to match our config directory structure
    let log_dir = utils::get_config_dir().join("logs");

    let application = tauri::Builder::default()
        // Enforce a single running instance. When a user re-launches the app
        // (e.g. via desktop shortcut or Start menu) while it is already running
        // and hidden in the tray, this callback fires on the primary instance
        // and brings its existing window back instead of spawning a new one.
        // Without this, every re-launch creates a new process with its own
        // tray icon and window — see OCT-940.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .plugin(
            tauri_plugin_log::Builder::new()
                .clear_targets()
                .targets([
                    tauri_plugin_log::Target::new(
                        tauri_plugin_log::TargetKind::Folder { path: log_dir, file_name: Some("wsl-ui".into()) },
                    ),
                    tauri_plugin_log::Target::new(
                        tauri_plugin_log::TargetKind::Stdout,
                    ),
                ])
                .level(if cfg!(debug_assertions) {
                    log::LevelFilter::Debug
                } else {
                    log::LevelFilter::Info
                })
                .build(),
        )
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .manage(tray::Updates::default())
        .setup(|app| {
            // Apply debug logging setting from saved settings
            let app_settings = settings::get_settings();
            if app_settings.debug_logging {
                log::set_max_level(log::LevelFilter::Debug);
                log::info!("Debug logging enabled from settings");
            }

            // A tray icon is optional. Returning its error from setup would
            // make Tauri panic before the window can be used.
            if let Err(e) = setup_tray(app) {
                log::warn!("Tray unavailable, minimizing to the taskbar instead: {e}");
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                // Docker window closes normally; release its streams/target.
                if let tauri::WindowEvent::CloseRequested { .. } = event {
                    docker::stop_all_streams();
                    docker::clear_docker_window_target();
                }
                return;
            }
            // Handle close based on user preference
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let app_settings = settings::get_settings();
                match app_settings.close_action {
                    settings::CloseAction::Minimize => {
                        if let Err(e) = commands::hide_window(window.app_handle().clone()) {
                            log::warn!("Unable to minimize the main window: {e}");
                        }
                        api.prevent_close();
                    }
                    settings::CloseAction::Quit => {
                        // Quick Actions can leave a second, hidden window. Exit
                        // the entire app so RunEvent::Exit releases WSL clients.
                        api.prevent_close();
                        window.app_handle().exit(0);
                    }
                    settings::CloseAction::Ask => {
                        // Emit event to frontend to show dialog
                        let _ = window.emit("close-requested", ());
                        api.prevent_close();
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            list_distributions,
            refresh_tray_menu,
            quit_app,
            hide_window,
            start_distribution,
            set_keep_alive_distro,
            stop_distribution,
            force_stop_distribution,
            delete_distribution,
            shutdown_all,
            force_kill_wsl,
            set_default_distribution,
            open_terminal,
            open_system_terminal,
            run_action_in_terminal,
            open_file_explorer,
            open_folder,
            open_ide,
            restart_distribution,
            export_distribution,
            import_distribution,
            clone_distribution,
            validate_install_path,
            create_from_image,
            list_online_distributions,
            list_downloadable_distributions,
            quick_install_distribution,
            custom_install_with_progress,
            get_distribution_disk_size,
            get_distribution_vhd_size,
            get_distribution_os_info,
            get_distribution_location,
            get_default_distro_path,
            get_resource_stats,
            get_wsl_health,
            get_settings,
            save_settings,
            get_wsl_config,
            save_wsl_config,
            get_wsl_conf,
            get_wsl_conf_raw,
            save_wsl_conf,
            // Custom Actions commands
            get_custom_actions,
            add_custom_action,
            update_custom_action,
            delete_custom_action,
            execute_custom_action,
            export_custom_actions,
            export_custom_actions_to_file,
            import_custom_actions,
            import_custom_actions_from_file,
            check_action_applies,
            // Startup Actions command
            get_startup_actions_for_distro,
            // Install from URL
            install_from_rootfs_url,
            // Distro Catalog commands
            get_distro_catalog,
            reset_distro_catalog,
            reset_download_distros,
            reset_container_images,
            reset_ms_store_distros,
            add_download_distro,
            update_download_distro,
            delete_download_distro,
            add_container_image,
            update_container_image,
            delete_container_image,
            update_ms_store_distro,
            delete_ms_store_distro,
            // OCI Image commands
            parse_image_reference,
            // WSL Preflight & Version commands
            check_wsl_preflight,
            get_wsl_version,
            get_wsl_ip,
            get_system_distro_info,
            update_wsl,
            // WSL Settings
            open_wsl_settings,
            // Manage Distribution commands
            move_distribution,
            set_sparse,
            set_distro_default_user,
            set_distro_version,
            resize_distribution,
            compact_distribution,
            rename_distribution,
            // Disk Mount commands
            mount_disk,
            unmount_disk,
            list_mounted_disks,
            list_physical_disks,
            // E2E Testing commands (only work in mock mode)
            reset_mock_state_cmd,
            is_mock_mode_cmd,
            set_mock_error_cmd,
            clear_mock_errors_cmd,
            set_stubborn_shutdown_cmd,
            was_force_shutdown_used_cmd,
            set_mock_download_cmd,
            reset_mock_download_cmd,
            set_mock_update_result_cmd,
            // Terminal Detection commands
            get_installed_terminals,
            // Distro Metadata commands
            get_all_distro_metadata,
            get_distro_metadata,
            get_distro_metadata_by_name,
            save_distro_metadata,
            delete_distro_metadata,
            delete_distro_metadata_by_name,
            // Logging commands
            set_debug_logging,
            get_log_path,
            // Store review
            open_store_review,
            // RDP commands
            detect_rdp,
            check_wsl_config_timeouts,
            check_wsl_config_pending,
            open_rdp,
            open_terminal_with_message,
            // Distribution sources (HKLM DistributionListUrl)
            get_distro_source,
            preview_distro_manifest,
            apply_distro_source,
            clear_distro_source,
            // GPU commands
            get_distro_gpu_status,
            check_nvidia_container_toolkit,
            // Docker commands
            docker::docker_container_action,
            docker::docker_container_logs,
            docker::docker_container_details,
            docker::docker_container_create,
            docker::docker_container_create_start,
            docker::docker_container_preview,
            docker::docker_container_update,
            docker::docker_container_rename,
            docker::docker_container_console,
            docker::docker_snapshot,
            docker::docker_stats_start,
            docker::docker_stats_stop,
            docker::docker_logs_start,
            docker::docker_logs_stop,
            docker::docker_remove_image,
            docker::docker_prune_images,
            docker::docker_prune_images_start,
            docker::docker_volume_create,
            docker::docker_remove_volume,
            docker::docker_prune_volumes,
            docker::docker_prune_volumes_start,
            docker::docker_network_create,
            docker::docker_remove_network,
            docker::docker_image_pull_start,
            docker::docker_image_pull_stop,
            docker::docker_task_stop,
            docker::docker_system_df,
            docker::docker_prune_system,
            docker::docker_prune_system_start,
            docker::docker_prune_target_start,
            docker::docker_compose_read,
            docker::docker_compose_save,
            docker::docker_compose_delete,
            docker::docker_compose_action,
            docker::docker_compose_action_start,
            docker::docker_compose_logs_start,
            docker::docker_engine_config_get,
            docker::docker_engine_config_save,
            docker::docker_engine_restart,
            docker::docker_engine_restart_start,
            docker::docker_events_start,
            docker::docker_events_stop,
            docker::docker_registry_login,
            docker::open_docker_window,
            docker::docker_window_target,
        ])
        .build(tauri::generate_context!());

    let app = match application {
        Ok(app) => app,
        Err(error) => {
            // The logging plugin might itself have failed to initialize.
            log::error!("WSL UI {} could not start: {error}", env!("CARGO_PKG_VERSION"));
            eprintln!("WSL UI could not start: {error}");
            return std::process::ExitCode::FAILURE;
        }
    };
    app.run(|_app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            docker::stop_all_streams();
            keepalive::release_all();
        }
    });
    std::process::ExitCode::SUCCESS
}
