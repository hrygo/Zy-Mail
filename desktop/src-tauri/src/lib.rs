pub mod auth_flow;
pub mod auth_webview;
pub mod badge;
pub mod brand;
pub mod cli_installer;
pub mod cli_migration;
pub mod commands;
pub mod deep_link;
pub mod desktop_integration;
pub mod desktop_preferences;
pub mod diagnostics;
pub mod downloads;
pub mod ipc_server;
pub mod keychain;
pub mod notifications;
pub mod onboarding;
pub mod sidecar;
pub mod state_machine;
pub mod webui_navigation;
pub mod window_state;

use auth_flow::{AuthWindowWatchState, AUTH_WINDOW_LABEL};
use auth_webview::InteractiveAuthGate;
use cli_migration::{LegacyTakeoverPaths, OsLegacyServiceController};
use desktop_preferences::DesktopPreferencesState;
use keychain::OsKeyringBackend;
use state_machine::{DesktopPhase, DesktopRuntimeManager};
use std::path::PathBuf;
use tauri::menu::{MenuBuilder, MenuItemBuilder};
#[cfg(target_os = "macos")]
use tauri::menu::{PredefinedMenuItem, SubmenuBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, RunEvent, WindowEvent};
use tracing_subscriber::EnvFilter;

pub(crate) fn focus_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn export_diagnostics_from_tray() {
    match commands::export_sanitized_diagnostics() {
        Ok(path) => {
            tracing::info!(path = %path, "Exported sanitized diagnostics from system tray");
        }
        Err(err) => {
            tracing::warn!(error = %err, "Failed to export diagnostics from system tray");
        }
    }
}

/// Re-run the same safe startup convergence from a native menu click. This is
/// a recovery shortcut, not a separate install path: it never replaces an
/// unknown CLI or takes a busy DSH profile lock, and the WebUI shows any item
/// that still needs attention.
fn handle_desktop_integration_menu_retry(app: &tauri::AppHandle) {
    focus_main_window(app);
    let data_dir = app
        .state::<DesktopRuntimeManager>()
        .snapshot()
        .map(|snapshot| PathBuf::from(snapshot.data_dir))
        .unwrap_or_else(|_| ipc_server::resolve_desktop_local_dir());
    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let status =
            desktop_integration::converge_startup_integration(&app_handle, &data_dir).await;
        tracing::info!(
            overall = %status.status,
            cli = %status.cli.status,
            skills = %status.skills.status,
            dsh_plugin = %status.dsh_plugin.status,
            "Desktop integration menu retry completed"
        );
    });
}

#[cfg(target_os = "macos")]
fn setup_app_menu(app: &tauri::App) -> tauri::Result<()> {
    let about_metadata = tauri::menu::AboutMetadata {
        name: Some(brand::DISPLAY_NAME.to_string()),
        version: Some(app.package_info().version.to_string()),
        comments: Some(brand::DESCRIPTION.to_string()),
        authors: Some(vec![brand::PUBLISHER.to_string()]),
        ..Default::default()
    };
    let app_menu = SubmenuBuilder::new(app, brand::DISPLAY_NAME)
        .item(&PredefinedMenuItem::about(
            app,
            Some(&format!("关于 {}", brand::DISPLAY_NAME)),
            Some(about_metadata),
        )?)
        .separator()
        .item(&PredefinedMenuItem::services(app, Some("服务"))?)
        .separator()
        .item(&PredefinedMenuItem::hide(
            app,
            Some(&format!("隐藏 {}", brand::DISPLAY_NAME)),
        )?)
        .item(&PredefinedMenuItem::hide_others(app, Some("隐藏其他"))?)
        .item(&PredefinedMenuItem::show_all(app, Some("全部显示"))?)
        .separator()
        .item(&MenuItemBuilder::with_id("menu_install_cli", "重新检查本机 AI 接入…").build(app)?)
        .separator()
        .item(&PredefinedMenuItem::quit(
            app,
            Some(&format!("退出 {}", brand::DISPLAY_NAME)),
        )?)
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

    let window_show =
        MenuItemBuilder::with_id("menu_show", format!("显示 {}", brand::DISPLAY_NAME))
            .build(app)?;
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
    app.on_menu_event(|app, event| match event.id().as_ref() {
        "menu_show" => focus_main_window(app),
        "menu_install_cli" => handle_desktop_integration_menu_retry(app),
        _ => {}
    });
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn setup_app_menu(_app: &tauri::App) -> tauri::Result<()> {
    Ok(())
}

fn setup_system_tray(app: &tauri::App) -> tauri::Result<()> {
    let version = app.package_info().version.to_string();
    let version_item = MenuItemBuilder::with_id(
        "tray_version",
        format!("{} v{version}", brand::DISPLAY_NAME),
    )
    .enabled(false)
    .build(app)?;
    let show_item = MenuItemBuilder::with_id("tray_show", format!("显示 {}", brand::DISPLAY_NAME))
        .build(app)?;
    let diag_item = MenuItemBuilder::with_id("tray_diagnostics", "导出脱敏诊断日志").build(app)?;
    let cli_install_item =
        MenuItemBuilder::with_id("tray_install_cli", "重新检查本机 AI 接入…").build(app)?;
    let quit_item = MenuItemBuilder::with_id("tray_quit", format!("退出 {}", brand::DISPLAY_NAME))
        .build(app)?;
    let menu = MenuBuilder::new(app)
        .item(&version_item)
        .separator()
        .item(&show_item)
        .item(&diag_item)
        .item(&cli_install_item)
        .separator()
        .item(&quit_item)
        .build()?;

    let mut builder = TrayIconBuilder::with_id("zymail-tray")
        .menu(&menu)
        .tooltip(format!("{} v{version}", brand::DISPLAY_NAME))
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray_show" => focus_main_window(app),
            "tray_diagnostics" => export_diagnostics_from_tray(),
            "tray_install_cli" => handle_desktop_integration_menu_retry(app),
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
    let legacy_takeover_paths = LegacyTakeoverPaths::from_env(&local_dir);
    let app = tauri::Builder::default()
        // Must be the first plugin: a second launch is detected before the
        // rest of setup runs. With the deep-link feature, URL arguments are
        // forwarded to the deep-link plugin before this callback focuses the UI.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            focus_main_window(app);
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_notification::init())
        .manage(DesktopPreferencesState::load_or_default(local_dir.clone()))
        .manage(InteractiveAuthGate::default())
        .manage(AuthWindowWatchState::default())
        .manage(deep_link::DeepLinkState::default())
        .manage(notifications::NotificationEngineState::default())
        .manage(window_state::WindowStateTracker::default())
        .manage(DesktopRuntimeManager::with_legacy_paths(
            local_dir.clone(),
            legacy_takeover_paths,
        ))
        .invoke_handler(tauri::generate_handler![
            commands::get_desktop_runtime_status,
            commands::get_desktop_integration_status,
            commands::retry_desktop_integration,
            commands::save_public_product_profile,
            commands::get_cli_wrapper_status,
            commands::install_cli_wrapper,
            commands::renew_cli_wrapper,
            commands::uninstall_cli_wrapper,
            commands::enter_desktop_webui,
            commands::confirm_legacy_cli_takeover,
            commands::open_coremail_login_webview,
            commands::complete_native_login,
            commands::harvest_native_login_from_auth_window,
            commands::get_desktop_preferences,
            commands::set_tray_enabled,
            commands::set_autostart_enabled,
            commands::set_notifications_enabled,
            commands::set_onboarding_completed,
            commands::set_badge_mode,
            commands::set_notification_privacy_mode,
            commands::set_dnd_until,
            commands::sync_desktop_badge,
            commands::dismiss_native_notifications,
            commands::reveal_downloaded_file,
            commands::export_sanitized_diagnostics,
        ])
        .setup(move |app| {
            tracing::info!(
                brand = %brand::DISPLAY_NAME,
                data_dir = %local_dir.display(),
                "standalone desktop shell initializing"
            );
            // Window-level WebView capabilities (downloads, navigation policy,
            // new-window handling) are only available on the builder, so the main
            // window is declared with `create: false` in tauri.conf.json and built
            // here with `from_config` to preserve its configured size and branding.
            let main_window_config = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == "main")
                .cloned()
                .expect("main window config is missing");
            tauri::WebviewWindowBuilder::from_config(app.handle(), &main_window_config)?
                .on_download(downloads::handle_main_window_download)
                .on_navigation(webui_navigation::allow_main_window_navigation)
                // WKWebView sends target=_blank through on_navigation (cancelled
                // there after handing the URL to the OS) but window.open through
                // on_new_window; both routes must stay covered.
                .on_new_window(|url, _features| {
                    let _ = webui_navigation::open_external_url(&url);
                    tauri::webview::NewWindowResponse::Deny
                })
                .build()?;
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_title(brand::DISPLAY_NAME);
                window_state::restore_main_window(&window);
            }
            if let Err(err) = setup_app_menu(app) {
                tracing::warn!(error = %err, "Failed to initialize native app menu");
            }
            if let Err(err) = setup_system_tray(app) {
                tracing::warn!(error = %err, "Failed to initialize system tray icon");
            }

            // Register the deep-link listener and consume a cold-start URL
            // (or a URL already recorded by the plugin from argv). Routes that
            // arrive before the sidecar is ready are queued for a later flush.
            deep_link::install(app.handle());
            notifications::install_fallback_handler(app.handle());

            // Convergence is independent of login and sidecar startup. Launching
            // or replacing the app is the single user action that renews the
            // CLI wrapper and aligns host Skills plus dsh-mail bindings.
            let integration_app = app.handle().clone();
            let integration_dir = local_dir.clone();
            tauri::async_runtime::spawn(async move {
                let status = desktop_integration::converge_startup_integration(
                    &integration_app,
                    &integration_dir,
                )
                .await;
                tracing::info!(
                    overall = %status.status,
                    cli = %status.cli.status,
                    skills = %status.skills.status,
                    dsh_plugin = %status.dsh_plugin.status,
                    host_activation = %status.host_activation,
                    "Desktop integration convergence completed"
                );
            });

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
                    auth_flow::TauriAuthBrokerHandler::new(app_handle.clone()),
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
                        let flushed = deep_link::flush_ready_routes_for_app(&app_handle);
                        if flushed > 0 {
                            tracing::info!(
                                routes = flushed,
                                "Delivered queued zy-mail:// deep link after the desktop runtime became ready"
                            );
                        }
                        if effective_snap.phase.is_webui_ready() {
                            let data_dir = PathBuf::from(&effective_snap.data_dir);
                            let coremail_url = effective_snap
                                .saved_coremail_url
                                .clone()
                                .or_else(|| {
                                    state_machine::read_desktop_profile(&data_dir)
                                        .and_then(|profile| profile.coremail_url)
                                });
                            if let (Some(url), Some(window)) =
                                (coremail_url, app_handle.get_webview_window("main"))
                            {
                                let injected = auth_flow::seed_cookie_store_from_saved_session(
                                    &window, &data_dir, &url,
                                );
                                if injected > 0 {
                                    tracing::info!(
                                        cookies = injected,
                                        "Seeded saved Coremail session cookies into the OS WebView store"
                                    );
                                }
                            }
                        }
                        if effective_snap.phase.is_webui_ready()
                            && flushed == 0
                            && webui_navigation::navigate_main_to_webui(&app_handle, &runtime)
                        {
                            tracing::info!("Navigated main window to the desktop WebUI bootstrap entry");
                        }
                        // Only now allow hot delivery. Any route that arrived
                        // during the final initialization step is still gated
                        // and is consumed exactly once by this flush.
                        deep_link::enable_dispatch(&app_handle);
                        deep_link::flush_ready_routes_for_app(&app_handle);
                    }
                    Err(err) => {
                        tracing::error!(error = %err, "Desktop runtime bootstrap failed");
                        deep_link::enable_dispatch(&app_handle);
                    }
                }
                deep_link::start_ready_watcher(app_handle.clone());
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        let prefs = window.app_handle().state::<DesktopPreferencesState>();
                        if prefs.is_tray_enabled() {
                            api.prevent_close();
                            let _ = window.hide();
                        }
                    }
                    WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                        window_state::track_window_geometry(window);
                    }
                    WindowEvent::ThemeChanged(theme) => {
                        window_state::apply_platform_theme(window, *theme);
                    }
                    _ => {}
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
        .expect("error while building desktop shell");

    app.run(|app_handle, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => {
            focus_main_window(app_handle);
        }
        RunEvent::Exit => {
            app_handle.state::<DesktopRuntimeManager>().shutdown_sync();
        }
        _ => {}
    });
}
