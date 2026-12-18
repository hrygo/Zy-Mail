pub mod auth_webview;
pub mod bootstrap;
pub mod cli_migration;
pub mod commands;
pub mod ipc_server;
pub mod keychain;
pub mod sidecar;

use auth_webview::InteractiveAuthGate;
use bootstrap::{DesktopPhase, DesktopRuntimeManager};
use cli_migration::OsLegacyServiceController;
use commands::{DesktopPreferencesState, AUTH_WINDOW_LABEL};
use keychain::OsKeyringBackend;
use std::path::PathBuf;
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, RunEvent, WindowEvent};
use tracing_subscriber::EnvFilter;
use url::Url;

fn focus_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn setup_system_tray(app: &tauri::App) -> tauri::Result<()> {
    let show_item = MenuItemBuilder::with_id("tray_show", "显示 Zy-Mail").build(app)?;
    let quit_item = MenuItemBuilder::with_id("tray_quit", "退出 Zy-Mail").build(app)?;
    let menu = MenuBuilder::new(app)
        .item(&show_item)
        .separator()
        .item(&quit_item)
        .build()?;

    let mut builder = TrayIconBuilder::with_id("zymail-tray")
        .menu(&menu)
        .tooltip("Zy-Mail")
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray_show" => focus_main_window(app),
            "tray_quit" => {
                app.state::<DesktopRuntimeManager>().shutdown_sync();
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                focus_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    let _tray = builder.build(app)?;
    Ok(())
}

pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env())
        .try_init();

    let local_dir = ipc_server::resolve_desktop_local_dir();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_notification::init())
        .manage(DesktopPreferencesState::load_or_default(local_dir.clone()))
        .manage(InteractiveAuthGate::default())
        .manage(DesktopRuntimeManager::new(local_dir.clone()))
        .invoke_handler(tauri::generate_handler![
            commands::get_desktop_runtime_status,
            commands::confirm_legacy_cli_takeover,
            commands::open_coremail_login_webview,
            commands::complete_native_login,
            commands::harvest_native_login_from_auth_window,
            commands::get_desktop_preferences,
            commands::set_tray_enabled,
            commands::set_autostart_enabled,
            commands::set_notifications_enabled,
            commands::export_sanitized_diagnostics,
        ])
        .setup(move |app| {
            tracing::info!(
                data_dir = %local_dir.display(),
                "Zy-Mail standalone shell initializing"
            );
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_title("Zy-Mail");
            }
            if let Err(err) = setup_system_tray(app) {
                tracing::warn!(error = %err, "Failed to initialize system tray icon");
            }

            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let home = std::env::var_os("HOME")
                    .or_else(|| std::env::var_os("USERPROFILE"))
                    .map(PathBuf::from)
                    .unwrap_or_else(|| PathBuf::from("."));
                let legacy_ctrl = OsLegacyServiceController::new(home);
                let keyring = OsKeyringBackend::default();
                let runtime = app_handle.state::<DesktopRuntimeManager>();
                let _ = runtime.set_auth_handler(std::sync::Arc::new(
                    commands::TauriAuthBrokerHandler::new(app_handle.clone()),
                ));
                match runtime.initialize_shell(&legacy_ctrl, &keyring).await {
                    Ok(snap) => {
                        tracing::info!(
                            phase = ?snap.phase,
                            port = ?snap.webui_port,
                            keychain_degraded = snap.keychain_degraded,
                            "Desktop runtime bootstrap completed"
                        );
                        let mut effective_snap = snap;
                        if effective_snap.phase == DesktopPhase::NeedsLogin {
                            let resource_dir = app_handle.path().resource_dir().ok();
                            if let Ok(assets) =
                                sidecar::resolve_bundled_sidecar_paths(resource_dir.as_deref())
                            {
                                if let Ok(Some(resumed)) = runtime
                                    .try_auto_resume_saved_profile(
                                        assets.node_binary,
                                        assets.entry_script,
                                        assets.bundled_ca_pem,
                                    )
                                    .await
                                {
                                    tracing::info!(
                                        account = ?resumed.canonical_account_email,
                                        "Auto-resumed Sidecar from saved desktop-profile.json"
                                    );
                                    effective_snap = resumed;
                                }
                            }
                        }
                        if matches!(
                            effective_snap.phase,
                            DesktopPhase::AttachedToExisting | DesktopPhase::Ready
                        ) {
                            if let (Some(origin), Some(main_win)) = (
                                &effective_snap.webui_origin,
                                app_handle.get_webview_window("main"),
                            ) {
                                if let Ok(url) = Url::parse(origin) {
                                    let _ = main_win.navigate(url);
                                }
                            }
                        }
                    }
                    Err(err) => {
                        tracing::error!(error = %err, "Desktop runtime bootstrap failed");
                    }
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let prefs = window.app_handle().state::<DesktopPreferencesState>();
                    if prefs.is_tray_enabled() {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            } else if window.label() == AUTH_WINDOW_LABEL {
                if let WindowEvent::Destroyed = event {
                    window
                        .app_handle()
                        .state::<InteractiveAuthGate>()
                        .release_flag();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Zy-Mail desktop shell");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            app_handle.state::<DesktopRuntimeManager>().shutdown_sync();
        }
    });
}
