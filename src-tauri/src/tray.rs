//! Tray inventory and native menu dispatch. Keep WSL work off the event loop
//! and never hold an application lock across a synchronous Tauri UI call.
use crate::wsl::{Distribution, DistroState, WslService};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Mutex,
};
use tauri::{
    menu::{Menu, MenuItem, Submenu},
    tray::TrayIcon,
    AppHandle, Manager,
};

#[derive(Debug, PartialEq)]
enum Inventory {
    Loading,
    Unavailable,
    Ready(Vec<(String, bool)>),
}

impl From<Option<Vec<Distribution>>> for Inventory {
    fn from(distros: Option<Vec<Distribution>>) -> Self {
        match distros {
            None => Self::Unavailable,
            Some(distros) => Self::Ready(
                distros
                    .into_iter()
                    .map(|d| (d.name, d.state == DistroState::Running))
                    .collect(),
            ),
        }
    }
}

#[derive(Default)]
pub struct Updates {
    revision: AtomicU64,
    // Coalesce hover requests while an inventory query is already in flight.
    query: tokio::sync::Mutex<()>,
    displayed: Mutex<Option<Inventory>>,
}

impl Updates {
    fn begin(&self) -> u64 {
        self.revision
            .fetch_add(1, Ordering::Relaxed)
            .wrapping_add(1)
    }

    // Called on the event loop. Cache only successfully installed menus.
    fn install(
        &self,
        revision: u64,
        next: Inventory,
        apply: impl FnOnce(&Inventory) -> Result<(), String>,
    ) -> Result<(), String> {
        if self.revision.load(Ordering::Relaxed) != revision
            || self
                .displayed
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
                == Some(&next)
        {
            return Ok(());
        }
        apply(&next)?;
        *self.displayed.lock().unwrap_or_else(|e| e.into_inner()) = Some(next);
        Ok(())
    }
}

pub async fn refresh(app: AppHandle, distros: Option<Vec<Distribution>>) -> Result<(), String> {
    if app.try_state::<TrayIcon>().is_none() {
        return Ok(());
    }
    let updates = app.state::<Updates>();
    let _query = if distros.is_none() {
        let Ok(guard) = updates.query.try_lock() else {
            return Ok(());
        };
        Some(guard)
    } else {
        None
    };
    let revision = updates.begin();
    let inventory = match distros {
        Some(items) => Inventory::from(Some(items)),
        None => Inventory::from(
            tokio::task::spawn_blocking(WslService::list_distributions)
                .await
                .map_err(|e| format!("Tray inventory task failed: {e}"))?
                .ok(),
        ),
    };
    let handle = app.clone();
    let (send, receive) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let state = handle.state::<Updates>();
        let result = state.install(revision, inventory, |next| {
            let menu =
                build_menu(&handle, next).map_err(|e| format!("Failed to build tray menu: {e}"))?;
            let icon = handle.try_state::<TrayIcon>().ok_or("Tray is not ready")?;
            icon.set_menu(Some(menu))
                .map_err(|e| format!("Failed to set tray menu: {e}"))
        });
        let _ = send.send(result);
    })
    .map_err(|e| format!("Failed to schedule tray update: {e}"))?;
    receive.await.map_err(|_| "Tray update cancelled")?
}

pub fn initial_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    build_menu(app, &Inventory::Loading).or_else(|e| {
        log::warn!("Failed to build initial tray menu: {e}");
        let show = MenuItem::with_id(app, "show", "Show Window", true, None::<&str>)?;
        let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
        Menu::with_items(app, &[&show, &quit])
    })
}

fn build_menu(app: &AppHandle, inventory: &Inventory) -> tauri::Result<Menu<tauri::Wry>> {
    let show = MenuItem::with_id(app, "show", "Show Window", true, None::<&str>)?;
    let terminals = Submenu::with_id(app, "open_terminal", "Open Terminal", true)?;
    let placeholder = match inventory {
        Inventory::Loading => Some(("loading_distros", "(Loading...)")),
        Inventory::Unavailable => Some(("wsl_unavailable", "(WSL unavailable)")),
        Inventory::Ready(items) if items.is_empty() => Some(("no_distros", "(No distributions)")),
        Inventory::Ready(items) => {
            for (name, running) in items {
                let label = if *running {
                    format!("{name} (Running)")
                } else {
                    name.clone()
                };
                terminals.append(&MenuItem::with_id(
                    app,
                    format!("terminal_{name}"),
                    label,
                    true,
                    None::<&str>,
                )?)?;
            }
            None
        }
    };
    if let Some((id, label)) = placeholder {
        terminals.append(&MenuItem::with_id(app, id, label, false, None::<&str>)?)?;
    }
    let separator = |id: &str| MenuItem::with_id(app, id, "─────────────", false, None::<&str>);
    let shutdown = MenuItem::with_id(app, "shutdown_all", "Shutdown All WSL", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    Menu::with_items(
        app,
        &[
            &show,
            &separator("sep1")?,
            &terminals,
            &separator("sep2")?,
            &shutdown,
            &separator("sep3")?,
            &quit,
        ],
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_menu_dispatch_does_not_block_a_reentrant_ui_event() {
        let updates = Updates::default();
        updates
            .install(updates.begin(), Inventory::Unavailable, |_| {
                assert!(
                    updates.displayed.try_lock().is_ok(),
                    "tray lock held during native menu dispatch"
                );
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn stale_hover_cannot_replace_a_newer_snapshot() {
        let updates = Updates::default();
        let old = updates.begin();
        updates
            .install(updates.begin(), Inventory::Ready(vec![]), |_| Ok(()))
            .unwrap();
        updates
            .install(old, Inventory::Unavailable, |_| {
                panic!("installed a stale menu")
            })
            .unwrap();
    }

    #[test]
    fn retries_failed_menus_and_skips_only_unchanged_entries() {
        let updates = Updates::default();
        let data = || Inventory::Ready(vec![("Ubuntu".into(), false)]);
        assert!(updates
            .install(updates.begin(), data(), |_| Err("failed".into()))
            .is_err());
        assert!(updates.displayed.lock().unwrap().is_none());
        updates
            .install(updates.begin(), data(), |_| Ok(()))
            .unwrap();
        updates
            .install(updates.begin(), data(), |_| {
                panic!("rebuilt an unchanged menu")
            })
            .unwrap();
        let changed = Inventory::Ready(vec![("Ubuntu".into(), true)]);
        updates
            .install(updates.begin(), changed, |_| Ok(()))
            .unwrap();
        assert_eq!(
            *updates.displayed.lock().unwrap(),
            Some(Inventory::Ready(vec![("Ubuntu".into(), true)]))
        );
    }
}
