//! Native system tray menu and lightweight desktop status projection.
//!
//! Menu labels consume only bounded counters and the sanitized desktop
//! integration receipt. Mail bodies, credentials and runtime paths never enter
//! the menu, tooltip or tray event payload.

use crate::brand;
use crate::commands;
use crate::deep_link;
use crate::desktop_integration::{self, DESKTOP_INTEGRATION_FILE};
use crate::desktop_preferences::DesktopPreferencesState;
use crate::state_machine::{DesktopPhase, DesktopRuntimeManager};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::image::Image;
use tauri::menu::{Menu, MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Runtime};

const TRAY_ID: &str = "zymail-tray";
const TRAY_COMMAND_EVENT: &str = "zymail://tray-command";
const DND_DURATION_MS: u64 = 3_600_000;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DesktopCounters {
    pub unread_priority: u32,
    pub unread_total: u32,
    pub awaiting_approvals: u32,
}

/// Latest bounded counters supplied by the WebUI or background event consumer.
#[derive(Debug, Default)]
pub struct DesktopCountersState {
    inner: Mutex<DesktopCounters>,
}

impl DesktopCountersState {
    pub fn update(
        &self,
        unread_priority: u32,
        unread_total: u32,
        awaiting_approvals: u32,
    ) -> DesktopCounters {
        let mut counters = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        counters.unread_priority = unread_priority;
        counters.unread_total = unread_total;
        counters.awaiting_approvals = awaiting_approvals;
        *counters
    }

    pub fn snapshot(&self) -> DesktopCounters {
        *self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// Keeps the original tray icon so warning refreshes do not stack alert dots.
#[derive(Debug, Default)]
pub struct TrayVisualState {
    base_icon: Mutex<Option<Image<'static>>>,
}

impl TrayVisualState {
    fn set_base_icon(&self, icon: Image<'static>) {
        *self
            .base_icon
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(icon);
    }

    fn base_icon(&self) -> Option<Image<'static>> {
        self.base_icon
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TrayLabels {
    open: String,
    drafts: String,
    dnd: String,
    ai_status: String,
    tooltip: String,
    runtime_warning: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TrayCommandEvent<'a> {
    schema_version: u8,
    action: &'a str,
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or_default()
}

fn format_counter_suffix(counters: DesktopCounters) -> Option<String> {
    match (counters.unread_total, counters.awaiting_approvals) {
        (0, 0) => None,
        (unread, 0) => Some(format!("{unread} 未读")),
        (0, approvals) => Some(format!("{approvals} 待审批")),
        (unread, approvals) => Some(format!("{unread} 未读 / {approvals} 待审批")),
    }
}

fn build_tray_labels(
    version: &str,
    counters: DesktopCounters,
    dnd_active: bool,
    ai_ready: bool,
    runtime_warning: Option<&str>,
) -> TrayLabels {
    let suffix = match (runtime_warning, format_counter_suffix(counters)) {
        (Some(warning), Some(counts)) => Some(format!("{warning} · {counts}")),
        (Some(warning), None) => Some(warning.to_string()),
        (None, Some(counts)) => Some(counts),
        (None, None) => None,
    };
    let open = match suffix {
        Some(suffix) => format!("打开{}（{suffix}）", brand::DISPLAY_NAME),
        None => format!("打开{}", brand::DISPLAY_NAME),
    };
    let tooltip = match runtime_warning {
        Some(warning) => format!("{} v{version} · {warning}", brand::DISPLAY_NAME),
        None => format!("{} v{version}", brand::DISPLAY_NAME),
    };
    TrayLabels {
        open,
        drafts: format!("草稿箱（{} 待审批）", counters.awaiting_approvals),
        dnd: if dnd_active {
            "取消免打扰".to_string()
        } else {
            "免打扰 1 小时".to_string()
        },
        ai_status: format!(
            "本机 AI 接入：{}",
            if ai_ready { "已就绪" } else { "需处理" }
        ),
        tooltip,
        runtime_warning: runtime_warning.is_some(),
    }
}

fn runtime_warning_label(
    keychain_degraded: bool,
    phase: DesktopPhase,
    has_last_error: bool,
) -> Option<&'static str> {
    if keychain_degraded {
        return Some("密钥串降级");
    }
    match phase {
        DesktopPhase::NeedsLogin => Some("会话失效，需登录"),
        DesktopPhase::NeedsLegacyMigration => Some("需迁移旧数据"),
        DesktopPhase::LegacyTakeoverFailed => Some("旧服务迁移失败"),
        DesktopPhase::Error => Some("连接异常"),
        _ if has_last_error => Some("连接异常"),
        _ => None,
    }
}

fn toggle_dnd_until(dnd_active: bool, now_ms: u64) -> Option<u64> {
    if dnd_active {
        None
    } else {
        now_ms.checked_add(DND_DURATION_MS)
    }
}

fn desktop_data_dir<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    app.state::<DesktopRuntimeManager>()
        .snapshot()
        .map(|snapshot| PathBuf::from(snapshot.data_dir))
        .unwrap_or_else(|_| crate::ipc_server::resolve_desktop_local_dir())
}

fn integration_is_ready<R: Runtime>(app: &AppHandle<R>) -> bool {
    let version = app.package_info().version.to_string();
    let path = desktop_data_dir(app).join(DESKTOP_INTEGRATION_FILE);
    desktop_integration::read_status_file(&path, &version)
        .ok()
        .flatten()
        .is_some_and(|status| status.status == "ready")
}

fn runtime_warning<R: Runtime>(app: &AppHandle<R>) -> Option<&'static str> {
    let snapshot = app.state::<DesktopRuntimeManager>().snapshot().ok()?;
    runtime_warning_label(
        snapshot.keychain_degraded,
        snapshot.phase,
        snapshot.last_error.is_some(),
    )
}

fn current_labels<R: Runtime>(app: &AppHandle<R>) -> TrayLabels {
    let version = app.package_info().version.to_string();
    let counters = app.state::<DesktopCountersState>().snapshot();
    let dnd_active = app
        .state::<DesktopPreferencesState>()
        .is_dnd_active(now_epoch_ms());
    build_tray_labels(
        &version,
        counters,
        dnd_active,
        integration_is_ready(app),
        runtime_warning(app),
    )
}

fn alert_tray_icon(base: &Image<'_>) -> Image<'static> {
    let width = base.width();
    let height = base.height();
    let mut rgba = base.rgba().to_vec();
    if width == 0 || height == 0 || rgba.len() < (width as usize * height as usize * 4) {
        return Image::new_owned(rgba, width, height);
    }

    let size = i64::from(width.min(height));
    let radius = (size / 7).max(2);
    let padding = (size / 16).max(1);
    let center_x = i64::from(width) - padding - radius;
    let center_y = padding + radius;
    let outer_radius = radius + 1;

    for y in (center_y - outer_radius).max(0)..=(center_y + outer_radius).min(i64::from(height) - 1)
    {
        for x in
            (center_x - outer_radius).max(0)..=(center_x + outer_radius).min(i64::from(width) - 1)
        {
            let dx = x - center_x;
            let dy = y - center_y;
            let distance_squared = dx * dx + dy * dy;
            if distance_squared > outer_radius * outer_radius {
                continue;
            }
            let index = ((y * i64::from(width) + x) * 4) as usize;
            let pixel = if distance_squared <= radius * radius {
                [220, 38, 38, 255]
            } else {
                [255, 255, 255, 255]
            };
            rgba[index..index + 4].copy_from_slice(&pixel);
        }
    }
    Image::new_owned(rgba, width, height)
}

fn build_tray_menu<R: Runtime, M: Manager<R>>(
    manager: &M,
    labels: &TrayLabels,
) -> tauri::Result<Menu<R>> {
    let show_item = MenuItemBuilder::with_id("tray_show", &labels.open).build(manager)?;
    let compose_item = MenuItemBuilder::with_id("tray_compose", "写新邮件").build(manager)?;
    let drafts_item = MenuItemBuilder::with_id("tray_drafts", &labels.drafts).build(manager)?;
    let sync_item = MenuItemBuilder::with_id("tray_sync", "立即同步收件箱").build(manager)?;
    let dnd_item = MenuItemBuilder::with_id("tray_dnd", &labels.dnd).build(manager)?;
    let ai_status_item = MenuItemBuilder::with_id("tray_ai_status", &labels.ai_status)
        .enabled(false)
        .build(manager)?;
    let cli_install_item =
        MenuItemBuilder::with_id("tray_install_cli", "重新检查本机 AI 接入").build(manager)?;
    let diag_item =
        MenuItemBuilder::with_id("tray_diagnostics", "导出脱敏诊断日志").build(manager)?;
    let quit_item = MenuItemBuilder::with_id("tray_quit", format!("退出 {}", brand::DISPLAY_NAME))
        .build(manager)?;

    MenuBuilder::new(manager)
        .item(&show_item)
        .item(&compose_item)
        .item(&drafts_item)
        .item(&sync_item)
        .separator()
        .item(&dnd_item)
        .separator()
        .item(&ai_status_item)
        .item(&cli_install_item)
        .separator()
        .item(&diag_item)
        .separator()
        .item(&quit_item)
        .build()
}

fn export_diagnostics_from_tray() {
    match commands::export_sanitized_diagnostics() {
        Ok(_) => tracing::info!("Exported sanitized diagnostics from system tray"),
        Err(err) => tracing::warn!(error = %err, "Failed to export diagnostics from system tray"),
    }
}

pub(crate) fn handle_desktop_integration_menu_retry(app: &AppHandle) {
    crate::focus_main_window(app);
    let data_dir = desktop_data_dir(app);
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
        refresh_system_tray(&app_handle);
    });
}

fn handle_dnd_toggle(app: &AppHandle) {
    let preferences = app.state::<DesktopPreferencesState>();
    let now_ms = now_epoch_ms();
    let next = toggle_dnd_until(preferences.is_dnd_active(now_ms), now_ms);
    preferences.set_dnd_until_epoch_ms(next);
    let counters = app.state::<DesktopCountersState>().snapshot();
    if let Err(error) = commands::apply_desktop_badge(app, &preferences, counters) {
        tracing::warn!(%error, "Failed to update badge from tray DND toggle");
    }
    refresh_system_tray(app);
}

fn emit_tray_command(app: &AppHandle, action: &str) {
    let payload = TrayCommandEvent {
        schema_version: 1,
        action,
    };
    if let Err(error) = app.emit_to("main", TRAY_COMMAND_EVENT, payload) {
        tracing::warn!(%error, action, "Failed to deliver tray command to WebUI");
    }
}

fn handle_tray_menu_event(app: &AppHandle, id: &str) {
    match id {
        "tray_show" => crate::focus_main_window(app),
        "tray_compose" => {
            crate::focus_main_window(app);
            deep_link::handle_incoming_url(app, "zy-mail://view/compose");
        }
        "tray_drafts" => {
            crate::focus_main_window(app);
            deep_link::handle_incoming_url(app, "zy-mail://view/mail-drafts");
        }
        "tray_sync" => {
            crate::focus_main_window(app);
            emit_tray_command(app, "sync_inbox");
        }
        "tray_dnd" => handle_dnd_toggle(app),
        "tray_install_cli" => handle_desktop_integration_menu_retry(app),
        "tray_diagnostics" => export_diagnostics_from_tray(),
        "tray_quit" => {
            app.state::<DesktopRuntimeManager>().shutdown_sync();
            app.exit(0);
        }
        _ => {}
    }
}

pub(crate) fn setup_system_tray(app: &tauri::App) -> tauri::Result<()> {
    let labels = current_labels(app.handle());
    let menu = build_tray_menu(app.handle(), &labels)?;
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip(&labels.tooltip)
        .on_menu_event(|app, event| handle_tray_menu_event(app, event.id().as_ref()))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                crate::focus_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        let icon = Image::new_owned(icon.rgba().to_vec(), icon.width(), icon.height());
        app.state::<TrayVisualState>().set_base_icon(icon.clone());
        let display_icon = if labels.runtime_warning {
            alert_tray_icon(&icon)
        } else {
            icon
        };
        builder = builder.icon(display_icon);
    }

    let _tray = builder.build(app)?;
    Ok(())
}

fn try_refresh_system_tray<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let labels = current_labels(app);
    let menu = build_tray_menu(app, &labels)?;
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return Ok(());
    };
    tray.set_menu(Some(menu))?;
    tray.set_tooltip(Some(&labels.tooltip))?;
    if let Some(base_icon) = app.state::<TrayVisualState>().base_icon() {
        let display_icon = if labels.runtime_warning {
            alert_tray_icon(&base_icon)
        } else {
            base_icon
        };
        tray.set_icon(Some(display_icon))?;
    }
    Ok(())
}

/// Rebuild the tray projection from current counters, DND and AI status.
pub fn refresh_system_tray<R: Runtime>(app: &AppHandle<R>) {
    if let Err(error) = try_refresh_system_tray(app) {
        tracing::warn!(%error, "Failed to refresh system tray");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_include_counts_dnd_and_ai_health() {
        let labels = build_tray_labels(
            "2.0.11",
            DesktopCounters {
                unread_priority: 1,
                unread_total: 3,
                awaiting_approvals: 1,
            },
            false,
            true,
            None,
        );
        assert_eq!(labels.open, "打开小原 Mail（3 未读 / 1 待审批）");
        assert_eq!(labels.drafts, "草稿箱（1 待审批）");
        assert_eq!(labels.dnd, "免打扰 1 小时");
        assert_eq!(labels.ai_status, "本机 AI 接入：已就绪");
        assert_eq!(labels.tooltip, "小原 Mail v2.0.11");
        assert!(!labels.runtime_warning);
    }

    #[test]
    fn warning_and_unavailable_ai_are_visible_in_the_first_row() {
        let labels = build_tray_labels(
            "2.0.11",
            DesktopCounters {
                unread_total: 2,
                awaiting_approvals: 1,
                ..DesktopCounters::default()
            },
            true,
            false,
            Some("会话失效，需登录"),
        );
        assert_eq!(
            labels.open,
            "打开小原 Mail（会话失效，需登录 · 2 未读 / 1 待审批）"
        );
        assert_eq!(labels.dnd, "取消免打扰");
        assert_eq!(labels.ai_status, "本机 AI 接入：需处理");
        assert!(labels.runtime_warning);
        assert!(labels.tooltip.contains("会话失效，需登录"));
    }

    #[test]
    fn dnd_toggle_sets_one_hour_and_clears_existing_window() {
        assert_eq!(toggle_dnd_until(false, 1_000), Some(3_601_000));
        assert_eq!(toggle_dnd_until(true, 1_000), None);
        assert_eq!(toggle_dnd_until(false, u64::MAX), None);
    }

    #[test]
    fn runtime_warning_covers_keychain_session_migration_and_errors() {
        assert_eq!(
            runtime_warning_label(true, DesktopPhase::Ready, false),
            Some("密钥串降级")
        );
        assert_eq!(
            runtime_warning_label(false, DesktopPhase::NeedsLogin, false),
            Some("会话失效，需登录")
        );
        assert_eq!(
            runtime_warning_label(false, DesktopPhase::NeedsLegacyMigration, false),
            Some("需迁移旧数据")
        );
        assert_eq!(
            runtime_warning_label(false, DesktopPhase::Error, false),
            Some("连接异常")
        );
        assert_eq!(
            runtime_warning_label(false, DesktopPhase::Ready, true),
            Some("连接异常")
        );
        assert_eq!(
            runtime_warning_label(false, DesktopPhase::Ready, false),
            None
        );
    }

    #[test]
    fn alert_icon_draws_one_bounded_red_dot() {
        let base = Image::new(&[0; 32 * 32 * 4], 32, 32);
        let alert = alert_tray_icon(&base);
        assert_eq!((alert.width(), alert.height()), (32, 32));
        let pixels = alert.rgba();
        let red = pixels
            .chunks_exact(4)
            .filter(|pixel| pixel == &[220, 38, 38, 255])
            .count();
        assert!(red > 0);
        assert!(red < pixels.len() / 4);
        assert!(pixels.chunks_exact(4).any(|pixel| pixel == [0, 0, 0, 0]));
    }

    #[test]
    fn counters_state_clamps_nothing_and_returns_latest_snapshot() {
        let state = DesktopCountersState::default();
        let updated = state.update(2, 9, 3);
        assert_eq!(updated.unread_priority, 2);
        assert_eq!(updated.unread_total, 9);
        assert_eq!(updated.awaiting_approvals, 3);
        assert_eq!(state.snapshot(), updated);
    }
}
