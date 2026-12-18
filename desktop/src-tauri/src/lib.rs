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
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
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

fn export_diagnostics_from_tray(app: &tauri::AppHandle) {
    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let runtime = app_handle.state::<DesktopRuntimeManager>();
        match commands::export_sanitized_diagnostics(runtime) {
            Ok(path) => {
                tracing::info!(path = %path, "Exported sanitized diagnostics from system tray");
            }
            Err(err) => {
                tracing::warn!(error = %err, "Failed to export diagnostics from system tray");
            }
        }
    });
}

#[cfg(target_os = "macos")]
fn setup_app_menu(app: &tauri::App) -> tauri::Result<()> {
    let app_menu = SubmenuBuilder::new(app, "Zy-Mail")
        .item(&PredefinedMenuItem::about(app, Some("关于 Zy-Mail"), None)?)
        .separator()
        .item(&PredefinedMenuItem::services(app, Some("服务"))?)
        .separator()
        .item(&PredefinedMenuItem::hide(app, Some("隐藏 Zy-Mail"))?)
        .item(&PredefinedMenuItem::hide_others(app, Some("隐藏其他"))?)
        .item(&PredefinedMenuItem::show_all(app, Some("全部显示"))?)
        .separator()
        .item(&PredefinedMenuItem::quit(app, Some("退出 Zy-Mail"))?)
        .build()?;

    let edit_menu = SubmenuBuilder::new(app, "编辑")
        .item(&PredefinedMenuItem::undo(app, Some("撤销"))?)
        .item(&PredefinedMenuItem::redo(app, Some("重做"))?)
        .separator()
        .item(&PredefinedMenuItem::cut(app, Some("剪切"))?)
        .item(&PredefinedMenuItem::copy(app, Some("拷贝"))?)
        .item(&PredefinedMenuItem::paste(app, Some("粘贴"))?)
        .item(&PredefinedMenuItem::select_all(app, Some("全选"))?)
        .build()?;

    let window_show = MenuItemBuilder::with_id("menu_show", "显示 Zy-Mail").build(app)?;
    let window_menu = SubmenuBuilder::new(app, "窗口")
        .item(&window_show)
        .separator()
        .item(&PredefinedMenuItem::minimize(app, Some("最小化"))?)
        .item(&PredefinedMenuItem::maximize(app, Some("缩放"))?)
        .separator()
        .item(&PredefinedMenuItem::close_window(app, Some("关闭窗口"))?)
        .build()?;

    let menu = MenuBuilder::new(app)
        .item(&app_menu)
        .item(&edit_menu)
        .item(&window_menu)
        .build()?;
    app.set_menu(menu)?;
    app.on_menu_event(|app, event| {
        if event.id().as_ref() == "menu_show" {
            focus_main_window(app);
        }
    });
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn setup_app_menu(_app: &tauri::App) -> tauri::Result<()> {
    Ok(())
}

fn setup_system_tray(app: &tauri::App) -> tauri::Result<()> {
    let version = app.package_info().version.to_string();
    let version_item = MenuItemBuilder::with_id("tray_version", format!("Zy-Mail v{version}"))
        .enabled(false)
        .build(app)?;
    let show_item = MenuItemBuilder::with_id("tray_show", "显示 Zy-Mail").build(app)?;
    let diag_item =
        MenuItemBuilder::with_id("tray_diagnostics", "导出脱敏诊断日志").build(app)?;
    let quit_item = MenuItemBuilder::with_id("tray_quit", "退出 Zy-Mail").build(app)?;
    let menu = MenuBuilder::new(app)
        .item(&version_item)
        .separator()
        .item(&show_item)
        .item(&diag_item)
        .separator()
        .item(&quit_item)
        .build()?;

    let mut builder = TrayIconBuilder::with_id("zymail-tray")
        .menu(&menu)
        .tooltip(format!("Zy-Mail v{version}"))
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray_show" => focus_main_window(app),
            "tray_diagnostics" => export_diagnostics_from_tray(app),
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
            if let Err(err) = setup_app_menu(app) {
                tracing::warn!(error = %err, "Failed to initialize native app menu");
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
        match event {
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => {
                focus_main_window(app_handle);
            }
            RunEvent::Exit => {
                app_handle.state::<DesktopRuntimeManager>().shutdown_sync();
            }
            _ => {}
        }
    });
}
