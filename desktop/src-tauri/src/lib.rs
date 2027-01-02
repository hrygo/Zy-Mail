pub mod auth_flow;
pub mod auth_webview;
pub mod badge;
pub mod brand;
pub mod cli_installer;
pub mod cli_migration;
pub mod commands;
pub mod deep_link;
pub mod desktop_events;
pub mod desktop_integration;
pub mod desktop_ipc;
pub mod desktop_preferences;
pub mod desktop_updater;
pub mod diagnostics;
pub mod downloads;
pub mod ipc_server;
pub mod keychain;
pub mod notifications;
pub mod onboarding;
pub mod sidecar;
pub mod state_machine;
pub mod tray;
pub mod webui_navigation;
pub mod window_state;

use auth_flow::{AuthWindowWatchState, AUTH_WINDOW_LABEL};
use auth_webview::InteractiveAuthGate;
use cli_migration::{LegacyTakeoverPaths, OsLegacyServiceController};
use desktop_preferences::DesktopPreferencesState;
use keychain::OsKeyringBackend;
use state_machine::{DesktopPhase, DesktopRuntimeManager};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};
#[cfg(target_os = "macos")]
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::{Manager, RunEvent, WindowEvent};
use tracing_subscriber::EnvFilter;

const WAKE_SIGNAL_THROTTLE: Duration = Duration::from_secs(60);

#[derive(Default)]
struct WakeSignalState {
    last_sent: Mutex<Option<Instant>>,
}

fn spawn_throttled_session_wake(app: &tauri::AppHandle) {
    let should_send = {
        let state = app.state::<WakeSignalState>();
        let Ok(mut guard) = state.last_sent.lock() else {
            return;
        };
        let now = Instant::now();
        if guard.is_some_and(|prev| now.duration_since(prev) < WAKE_SIGNAL_THROTTLE) {
            false
        } else {
            *guard = Some(now);
            true
        }
    };
    if !should_send {
        return;
    }
    let Some((port, token)) = app.state::<DesktopRuntimeManager>().session_wake_target() else {
        return;
    };
    tauri::async_runtime::spawn(async move {
        let _ = sidecar::post_session_wake(port, &token).await;
    });
}

pub(crate) fn focus_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Native `desktop-ipc-v1` handler implementing all 7 capabilities safely.
/// Approval, credential export, and send commands never happen here.
struct TauriDesktopIpcHandler {
    app: tauri::AppHandle,
}

impl TauriDesktopIpcHandler {
    fn new(app: tauri::AppHandle) -> Self {
        Self { app }
    }
}

fn phase_to_ipc_string(phase: DesktopPhase) -> &'static str {
    match phase {
        DesktopPhase::Initializing => "initializing",
        DesktopPhase::NeedsLegacyMigration => "needs_legacy_migration",
        DesktopPhase::LegacyTakeoverFailed => "error",
        DesktopPhase::NeedsLogin => "needs_login",
        DesktopPhase::StartingSidecar => "starting_sidecar",
        DesktopPhase::Ready => "ready",
        DesktopPhase::AttachedToExisting => "attached_to_existing",
        DesktopPhase::Error => "error",
    }
}

impl desktop_ipc::DesktopIpcHandler for TauriDesktopIpcHandler {
    fn execute(
        &self,
        command: desktop_ipc::DesktopIpcCommand,
    ) -> Result<desktop_ipc::DesktopIpcOutcome, desktop_ipc::DesktopIpcFailure> {
        match command {
            desktop_ipc::DesktopIpcCommand::StatusQuery { principal_kind } => {
                let snap = self
                    .app
                    .state::<DesktopRuntimeManager>()
                    .snapshot()
                    .map_err(|_| {
                        desktop_ipc::DesktopIpcFailure::internal(
                            "Could not read desktop runtime state",
                        )
                    })?;
                let ready = snap.phase.is_webui_ready();
                let authenticated =
                    ready || matches!(snap.phase, DesktopPhase::StartingSidecar);
                let needs_user_action = matches!(
                    snap.phase,
                    DesktopPhase::NeedsLegacyMigration
                        | DesktopPhase::LegacyTakeoverFailed
                        | DesktopPhase::NeedsLogin
                        | DesktopPhase::Error
                );
                return Ok(desktop_ipc::DesktopIpcOutcome::Status {
                    phase: phase_to_ipc_string(snap.phase).to_string(),
                    ready,
                    authenticated,
                    holder: snap.holder,
                    app_version: self.app.package_info().version.to_string(),
                    capabilities: desktop_ipc::granted_capabilities_for_principal(
                        &principal_kind,
                    ),
                    needs_user_action,
                });
            }
            desktop_ipc::DesktopIpcCommand::UnreadOverview => {
                let counters = self
                    .app
                    .state::<tray::DesktopCountersState>()
                    .snapshot();
                let stale = counters.captured_at_ms.is_none();
                let captured_at = desktop_ipc::format_epoch_ms_rfc3339(
                    counters
                        .captured_at_ms
                        .unwrap_or_else(ipc_server::now_epoch_ms),
                );
                return Ok(desktop_ipc::DesktopIpcOutcome::UnreadOverview {
                    unread_total: counters.unread_total,
                    inbox_unread: counters.unread_total,
                    stale,
                    captured_at,
                });
            }
            desktop_ipc::DesktopIpcCommand::Cancel { target_request_id } => {
                return Ok(desktop_ipc::DesktopIpcOutcome::CancelResult {
                    cancelled: false,
                    target_request_id,
                });
            }
            desktop_ipc::DesktopIpcCommand::SyncRequest => {
                let snap = self
                    .app
                    .state::<DesktopRuntimeManager>()
                    .snapshot()
                    .map_err(|_| {
                        desktop_ipc::DesktopIpcFailure::internal(
                            "Could not read desktop runtime state",
                        )
                    })?;
                if !snap.phase.is_webui_ready() {
                    return Err(desktop_ipc::DesktopIpcFailure::not_ready(
                        "Desktop WebUI is not ready to sync",
                    ));
                }
            }
            desktop_ipc::DesktopIpcCommand::LoginRequest
            | desktop_ipc::DesktopIpcCommand::FocusWindow
            | desktop_ipc::DesktopIpcCommand::OpenDraftReview { .. } => {}
        }

        if self.app.get_webview_window("main").is_none() {
            return Err(desktop_ipc::DesktopIpcFailure::not_ready(
                "Main window is not available",
            ));
        }
        let (tx, rx) = std::sync::mpsc::channel();
        let app = self.app.clone();
        self.app
            .run_on_main_thread(move || {
                let _ = tx.send(apply_desktop_ipc_command(&app, command));
            })
            .map_err(|_| {
                desktop_ipc::DesktopIpcFailure::internal(
                    "Could not schedule the desktop IPC action on the main thread",
                )
            })?;
        rx.recv().map_err(|_| {
            desktop_ipc::DesktopIpcFailure::internal(
                "Desktop IPC action did not report an outcome",
            )
        })?
    }
}

fn apply_desktop_ipc_command(
    app: &tauri::AppHandle,
    command: desktop_ipc::DesktopIpcCommand,
) -> Result<desktop_ipc::DesktopIpcOutcome, desktop_ipc::DesktopIpcFailure> {
    let now_ms = ipc_server::now_epoch_ms();
    match command {
        desktop_ipc::DesktopIpcCommand::SyncRequest => {
            tray::emit_tray_command(app, "sync_inbox");
            Ok(desktop_ipc::DesktopIpcOutcome::SyncAccepted {
                deduplicated: false,
                job_id: None,
            })
        }
        desktop_ipc::DesktopIpcCommand::LoginRequest => {
            focus_main_window(app);
            deep_link::handle_incoming_url(app, "zy-mail://auth/login");
            Ok(desktop_ipc::DesktopIpcOutcome::LoginAccepted {
                opened: true,
                needs_user_action: true,
            })
        }
        desktop_ipc::DesktopIpcCommand::FocusWindow => {
            let keys = desktop_events::suppress_for_desktop_ipc(
                app,
                "focus_window",
                None,
                None,
                now_ms,
            );
            focus_main_window(app);
            dismiss_desktop_ipc_notifications(app, keys);
            Ok(desktop_ipc::DesktopIpcOutcome::WindowFocused)
        }
        desktop_ipc::DesktopIpcCommand::OpenDraftReview { draft_id } => {
            let keys = desktop_events::suppress_for_desktop_ipc(
                app,
                "draft_open_review",
                Some(&draft_id),
                None,
                now_ms,
            );
            // The deep link only navigates to the protected review page; the
            // draft id was already validated by desktop-ipc-v1 and again here.
            let link = format!("zy-mail://draft/{draft_id}/approve");
            deep_link::handle_incoming_url(app, &link);
            dismiss_desktop_ipc_notifications(app, keys);
            Ok(desktop_ipc::DesktopIpcOutcome::DraftReviewOpened { draft_id })
        }
        desktop_ipc::DesktopIpcCommand::StatusQuery { .. }
        | desktop_ipc::DesktopIpcCommand::UnreadOverview
        | desktop_ipc::DesktopIpcCommand::Cancel { .. } => {
            Err(desktop_ipc::DesktopIpcFailure::internal(
                "Unexpected read-only desktop IPC action on main thread",
            ))
        }
    }
}

fn dismiss_desktop_ipc_notifications(app: &tauri::AppHandle, keys: Vec<String>) {
    if keys.is_empty() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let engine = app.state::<notifications::NotificationEngineState>();
        let _ = engine.dismiss(&app, &keys).await;
    });
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn menu_command_for_id(id: &str) -> Option<&'static str> {
    match id {
        "menu_settings" => Some("open_settings"),
        "menu_check_updates" => Some("open_update"),
        "menu_compose" => Some("new_compose"),
        "menu_sync_inbox" => Some("sync_inbox"),
        "menu_sync_outbound" => Some("sync_outbound"),
        "menu_print" => Some("print_current"),
        "menu_toggle_sidebar" => Some("toggle_sidebar"),
        "menu_toggle_split" => Some("toggle_split"),
        "menu_focus_search" => Some("focus_search"),
        "menu_mail_reply" => Some("mail_reply"),
        "menu_mail_reply_all" => Some("mail_reply_all"),
        "menu_mail_forward" => Some("mail_forward"),
        "menu_mail_mark_handled" => Some("mail_mark_handled"),
        "menu_mail_snooze" => Some("mail_snooze"),
        "menu_view_today" => Some("navigate:today"),
        "menu_view_inbox" => Some("navigate:inbox"),
        "menu_view_outbound" => Some("navigate:outbound"),
        "menu_view_drafts" => Some("navigate:drafts"),
        "menu_view_actions" => Some("navigate:actions"),
        "menu_view_knowledge" => Some("navigate:knowledge"),
        "menu_view_spam" => Some("navigate:spam"),
        "menu_plan_today" => Some("open_plan_today"),
        "menu_daily_report" => Some("open_daily_report"),
        "menu_onboarding" => Some("open_onboarding"),
        "menu_hotkeys" => Some("open_hotkeys"),
        _ => None,
    }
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
        .item(
            &MenuItemBuilder::with_id("menu_settings", "偏好设置…")
                .accelerator("CmdOrCtrl+,")
                .build(app)?,
        )
        .item(&MenuItemBuilder::with_id("menu_check_updates", "检查更新…").build(app)?)
        .item(&MenuItemBuilder::with_id("menu_install_cli", "重新检查本机 AI 接入…").build(app)?)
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
        .item(&PredefinedMenuItem::quit(
            app,
            Some(&format!("退出 {}", brand::DISPLAY_NAME)),
        )?)
        .build()?;

    let file_menu = SubmenuBuilder::new(app, "文件")
        .item(
            &MenuItemBuilder::with_id("menu_compose", "新建邮件")
                .accelerator("CmdOrCtrl+N")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("menu_sync_inbox", "立即同步收件箱")
                .accelerator("CmdOrCtrl+R")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("menu_sync_outbound", "同步发件箱")
                .accelerator("CmdOrCtrl+Shift+R")
                .build(app)?,
        )
        .separator()
        .item(
            &MenuItemBuilder::with_id("menu_print", "打印…")
                .accelerator("CmdOrCtrl+P")
                .build(app)?,
        )
        .separator()
        .item(&PredefinedMenuItem::close_window(app, Some("关闭窗口"))?)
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

    let view_menu = SubmenuBuilder::new(app, "视图")
        .item(
            &MenuItemBuilder::with_id("menu_view_today", "今日")
                .accelerator("CmdOrCtrl+1")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("menu_view_inbox", "收件箱")
                .accelerator("CmdOrCtrl+2")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("menu_view_outbound", "发件箱")
                .accelerator("CmdOrCtrl+3")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("menu_view_drafts", "草稿箱")
                .accelerator("CmdOrCtrl+4")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("menu_view_actions", "行动项")
                .accelerator("CmdOrCtrl+5")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("menu_view_knowledge", "知识")
                .accelerator("CmdOrCtrl+6")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("menu_view_spam", "垃圾邮件")
                .accelerator("CmdOrCtrl+7")
                .build(app)?,
        )
        .separator()
        .item(
            &MenuItemBuilder::with_id("menu_toggle_sidebar", "折叠/展开边栏")
                .accelerator("CmdOrCtrl+\\")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("menu_toggle_split", "切换分栏")
                .accelerator("CmdOrCtrl+Shift+L")
                .build(app)?,
        )
        .item(
            &MenuItemBuilder::with_id("menu_focus_search", "全局搜索")
                .accelerator("CmdOrCtrl+K")
                .build(app)?,
        )
        .separator()
        .item(&MenuItemBuilder::with_id("menu_plan_today", "规划今天").build(app)?)
        .item(&MenuItemBuilder::with_id("menu_daily_report", "今日晨报").build(app)?)
        .build()?;

    let mail_menu = SubmenuBuilder::new(app, "邮件")
        .item(&MenuItemBuilder::with_id("menu_mail_reply", "回复").build(app)?)
        .item(&MenuItemBuilder::with_id("menu_mail_reply_all", "回复全部").build(app)?)
        .item(&MenuItemBuilder::with_id("menu_mail_forward", "转发").build(app)?)
        .separator()
        .item(&MenuItemBuilder::with_id("menu_mail_mark_handled", "标为已处理").build(app)?)
        .item(&MenuItemBuilder::with_id("menu_mail_snooze", "推迟").build(app)?)
        .build()?;

    let window_show =
        MenuItemBuilder::with_id("menu_show", format!("显示 {}", brand::DISPLAY_NAME))
            .build(app)?;
    let window_menu = SubmenuBuilder::new(app, "窗口")
        .item(&window_show)
        .separator()
        .item(&PredefinedMenuItem::minimize(app, Some("最小化"))?)
        .item(&PredefinedMenuItem::maximize(app, Some("缩放"))?)
        .item(&PredefinedMenuItem::fullscreen(app, Some("进入全屏"))?)
        .separator()
        .item(&PredefinedMenuItem::close_window(app, Some("关闭窗口"))?)
        .build()?;

    let help_menu = SubmenuBuilder::new(app, "帮助")
        .item(&MenuItemBuilder::with_id("menu_onboarding", "上手指南").build(app)?)
        .item(&MenuItemBuilder::with_id("menu_hotkeys", "快捷键说明").build(app)?)
        .separator()
        .item(&MenuItemBuilder::with_id("menu_export_diagnostics", "导出脱敏诊断信息…").build(app)?)
        .build()?;

    let menu = MenuBuilder::new(app)
        .item(&app_menu)
        .item(&file_menu)
        .item(&edit_menu)
        .item(&view_menu)
        .item(&mail_menu)
        .item(&window_menu)
        .item(&help_menu)
        .build()?;
    app.set_menu(menu)?;
    app.on_menu_event(|app, event| {
        let id = event.id().as_ref();
        match id {
            "menu_show" => focus_main_window(app),
            "menu_install_cli" => tray::handle_desktop_integration_menu_retry(app),
            "menu_export_diagnostics" => {
                tauri::async_runtime::spawn(async move {
                    match diagnostics::export_sanitized_diagnostics() {
                        Ok(path) => {
                            if let Err(err) =
                                tauri_plugin_opener::reveal_item_in_dir(std::path::Path::new(&path))
                            {
                                tracing::warn!(error = %err, "Failed to reveal exported diagnostics");
                            }
                        }
                        Err(err) => {
                            tracing::warn!(error = %err, "Failed to export sanitized diagnostics");
                        }
                    }
                });
            }
            _ => {
                if let Some(action) = menu_command_for_id(id) {
                    focus_main_window(app);
                    tray::emit_tray_command(app, action);
                }
            }
        }
    });
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn setup_app_menu(_app: &tauri::App) -> tauri::Result<()> {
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
        .manage(desktop_updater::DesktopUpdaterState::new(
            local_dir.clone(),
            env!("CARGO_PKG_VERSION").to_string(),
        ))
        .manage(tray::DesktopCountersState::default())
        .manage(tray::TrayVisualState::default())
        .manage(downloads::DownloadTracker::default())
        .manage(commands::DroppedFilesState::default())
        .manage(InteractiveAuthGate::default())
        .manage(auth_flow::SilentAuthCircuitBreaker::default())
        .manage(AuthWindowWatchState::default())
        .manage(WakeSignalState::default())
        .manage(deep_link::DeepLinkState::default())
        .manage(notifications::NotificationEngineState::default())
        .manage(window_state::WindowStateTracker::default())
        .manage(desktop_events::DesktopEventRuntimeState::default())
        .manage(desktop_events::DesktopEventSubscriptionState::default())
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
            commands::set_auto_update_enabled,
            commands::get_desktop_update_status,
            commands::check_desktop_update,
            commands::restart_to_apply_desktop_update,
            commands::set_onboarding_completed,
            commands::set_badge_mode,
            commands::set_notification_privacy_mode,
            commands::set_appearance_mode,
            commands::set_dnd_until,
            commands::sync_desktop_badge,
            commands::dismiss_native_notifications,
            commands::reveal_downloaded_file,
            commands::read_dropped_attachment,
            commands::quick_look_file,
            commands::open_agent_install_page,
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
            let mut builder = tauri::WebviewWindowBuilder::from_config(app.handle(), &main_window_config)?
                .title(brand::DISPLAY_NAME)
                .on_download(downloads::handle_main_window_download)
                .on_navigation(webui_navigation::allow_main_window_navigation)
                // WKWebView sends target=_blank through on_navigation (cancelled
                // there after handing the URL to the OS) but window.open through
                // on_new_window; both routes must stay covered.
                .on_new_window(|url, _features| {
                    let _ = webui_navigation::open_external_url(&url);
                    tauri::webview::NewWindowResponse::Deny
                });

            #[cfg(target_os = "macos")]
            {
                builder = builder
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true)
                    .traffic_light_position(tauri::LogicalPosition::new(16.0, 26.0));
            }

            #[cfg(target_os = "windows")]
            {
                builder = builder
                    .decorations(false)
                    .shadow(true)
                    .visible(false);
            }

            builder.build()?;
            if let Some(window) = app.get_webview_window("main") {
                // Title is set on the builder above; avoid post-build set_title() on macOS
                // because Tauri v2 resets trafficLightPosition when set_title runs (tauri#13044).
                window_state::restore_main_window(&window);
                window_state::install_native_chrome(&window);
                #[cfg(target_os = "windows")]
                {
                    // Safety net: reveal the window if the frontend first-paint show() is delayed.
                    let win_fallback = window.clone();
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_millis(650)).await;
                        if !win_fallback.is_visible().unwrap_or(true) {
                            let _ = win_fallback.show();
                        }
                    });
                }
            }
            if let Err(err) = setup_app_menu(app) {
                tracing::warn!(error = %err, "Failed to initialize native app menu");
            }
            if let Err(err) = tray::setup_system_tray(app) {
                tracing::warn!(error = %err, "Failed to initialize system tray icon");
            }

            // Register the deep-link listener and consume a cold-start URL
            // (or a URL already recorded by the plugin from argv). Routes that
            // arrive before the sidecar is ready are queued for a later flush.
            deep_link::install(app.handle());
            notifications::install_fallback_handler(app.handle());
            let _ = app
                .state::<DesktopRuntimeManager>()
                .set_desktop_ipc_handler(std::sync::Arc::new(TauriDesktopIpcHandler::new(
                    app.handle().clone(),
                )));
            let event_runtime = app
                .state::<DesktopRuntimeManager>()
                .inner()
                .clone();
            app.state::<desktop_events::DesktopEventSubscriptionState>()
                .start(app.handle().clone(), event_runtime);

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
                tray::refresh_system_tray(&integration_app);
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
                        tray::refresh_system_tray(&app_handle);
                        // Only now allow hot delivery. Any route that arrived
                        // during the final initialization step is still gated
                        // and is consumed exactly once by this flush.
                        deep_link::enable_dispatch(&app_handle);
                        deep_link::flush_ready_routes_for_app(&app_handle);
                    }
                    Err(err) => {
                        tracing::error!(error = %err, "Desktop runtime bootstrap failed");
                        tray::refresh_system_tray(&app_handle);
                        deep_link::enable_dispatch(&app_handle);
                    }
                }
                deep_link::start_ready_watcher(app_handle.clone());
            });

            desktop_updater::start_background_updater(app.handle());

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
                        let effective = window
                            .app_handle()
                            .state::<DesktopPreferencesState>()
                            .appearance_mode()
                            .to_tauri_theme()
                            .unwrap_or(*theme);
                        window_state::apply_platform_theme(window, effective);
                    }
                    WindowEvent::Focused(focused) => {
                        window_state::apply_platform_focus(window, *focused);
                        if *focused {
                            spawn_throttled_session_wake(window.app_handle());
                            desktop_updater::spawn_throttled_focus_check(window.app_handle());
                        }
                    }
                    WindowEvent::DragDrop(drag_event) => {
                        use tauri::{DragDropEvent, Emitter};
                        match drag_event {
                            DragDropEvent::Enter { .. } => {
                                let _ = window.emit(
                                    "desktop-file-drag",
                                    serde_json::json!({ "state": "enter" }),
                                );
                            }
                            DragDropEvent::Leave => {
                                let _ = window.emit(
                                    "desktop-file-drag",
                                    serde_json::json!({ "state": "leave" }),
                                );
                            }
                            DragDropEvent::Drop { paths, .. } => {
                                let _ = window.emit(
                                    "desktop-file-drag",
                                    serde_json::json!({ "state": "drop" }),
                                );
                                let dropped = window.app_handle().state::<commands::DroppedFilesState>();
                                if let Some((token, files)) = dropped.register_drop(paths) {
                                    let _ = window.emit(
                                        "desktop-file-drop",
                                        serde_json::json!({ "token": token, "files": files }),
                                    );
                                }
                            }
                            _ => {}
                        }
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
            spawn_throttled_session_wake(app_handle);
            desktop_updater::spawn_throttled_focus_check(app_handle);
        }
        RunEvent::Exit => {
            app_handle
                .state::<desktop_events::DesktopEventSubscriptionState>()
                .stop();
            app_handle.state::<DesktopRuntimeManager>().shutdown_sync();
            desktop_updater::apply_staged_on_exit_if_ready(app_handle);
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::menu_command_for_id;

    #[test]
    fn menu_command_for_id_maps_all_native_menu_actions() {
        let cases = [
            ("menu_settings", Some("open_settings")),
            ("menu_check_updates", Some("open_update")),
            ("menu_compose", Some("new_compose")),
            ("menu_sync_inbox", Some("sync_inbox")),
            ("menu_sync_outbound", Some("sync_outbound")),
            ("menu_print", Some("print_current")),
            ("menu_toggle_sidebar", Some("toggle_sidebar")),
            ("menu_toggle_split", Some("toggle_split")),
            ("menu_focus_search", Some("focus_search")),
            ("menu_mail_reply", Some("mail_reply")),
            ("menu_mail_reply_all", Some("mail_reply_all")),
            ("menu_mail_forward", Some("mail_forward")),
            ("menu_mail_mark_handled", Some("mail_mark_handled")),
            ("menu_mail_snooze", Some("mail_snooze")),
            ("menu_view_today", Some("navigate:today")),
            ("menu_view_inbox", Some("navigate:inbox")),
            ("menu_view_outbound", Some("navigate:outbound")),
            ("menu_view_drafts", Some("navigate:drafts")),
            ("menu_view_actions", Some("navigate:actions")),
            ("menu_view_knowledge", Some("navigate:knowledge")),
            ("menu_view_spam", Some("navigate:spam")),
            ("menu_plan_today", Some("open_plan_today")),
            ("menu_daily_report", Some("open_daily_report")),
            ("menu_onboarding", Some("open_onboarding")),
            ("menu_hotkeys", Some("open_hotkeys")),
            ("menu_export_diagnostics", None),
            ("menu_show", None),
            ("menu_unknown", None),
        ];
        for (id, expected) in cases {
            assert_eq!(menu_command_for_id(id), expected, "menu id={id}");
        }
    }
}
