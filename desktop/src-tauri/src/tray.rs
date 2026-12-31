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
#[cfg(any(target_os = "macos", test))]
const MACOS_TEMPLATE_ICON_SIZE: u32 = 44;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DesktopCounters {
    pub unread_priority: u32,
    pub unread_total: u32,
    pub awaiting_approvals: u32,
    pub captured_at_ms: Option<u64>,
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
        counters.captured_at_ms = Some(now_epoch_ms());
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
#[cfg_attr(target_os = "macos", allow(dead_code))]
#[derive(Debug, Default)]
pub struct TrayVisualState {
    base_icon: Mutex<Option<Image<'static>>>,
}

#[cfg_attr(target_os = "macos", allow(dead_code))]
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
    status_summary: String,
    open: String,
    drafts: String,
    dnd: String,
    ai_status: String,
    tooltip: String,
    restart_update: Option<String>,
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
    ready_update_version: Option<&str>,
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
    let tooltip = match (runtime_warning, ready_update_version) {
        (Some(warning), _) => format!("{} v{version} · {warning}", brand::DISPLAY_NAME),
        (None, Some(target)) => format!("{} v{version}（v{target} 已就绪，重启升级）", brand::DISPLAY_NAME),
        (None, None) => format!("{} v{version}", brand::DISPLAY_NAME),
    };
    let counts_summary = match (counters.unread_total, counters.awaiting_approvals) {
        (0, 0) => "全部已读 · 无待审批草稿".to_string(),
        (unread, 0) => format!("未读邮件 {unread} · 无待审批草稿"),
        (0, approvals) => format!("全部已读 · 待审批草稿 {approvals}"),
        (unread, approvals) => format!("未读邮件 {unread} · 待审批草稿 {approvals}"),
    };
    let status_summary = match runtime_warning {
        Some(warning) => format!("{warning} · {counts_summary}"),
        None => counts_summary,
    };
    TrayLabels {
        status_summary,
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
        restart_update: ready_update_version.map(|target| format!("重启以升级到 v{target}")),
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
    let ready_update_version = app
        .try_state::<crate::desktop_updater::DesktopUpdaterState>()
        .and_then(|updater| updater.ready_version());
    build_tray_labels(
        &version,
        counters,
        dnd_active,
        integration_is_ready(app),
        runtime_warning(app),
        ready_update_version.as_deref(),
    )
}

fn dist_to_segment(px: f32, py: f32, x1: f32, y1: f32, x2: f32, y2: f32) -> f32 {
    let dx = x2 - x1;
    let dy = y2 - y1;
    let len_sq = dx * dx + dy * dy;
    if len_sq <= f32::EPSILON {
        return ((px - x1).powi(2) + (py - y1).powi(2)).sqrt();
    }
    let t = (((px - x1) * dx + (py - y1) * dy) / len_sq).clamp(0.0, 1.0);
    let proj_x = x1 + t * dx;
    let proj_y = y1 + t * dy;
    ((px - proj_x).powi(2) + (py - proj_y).powi(2)).sqrt()
}

fn rounded_rect_sdf(px: f32, py: f32, cx: f32, cy: f32, hw: f32, hh: f32, r: f32) -> f32 {
    let qx = (px - cx).abs() - (hw - r);
    let qy = (py - cy).abs() - (hh - r);
    let outside = (qx.max(0.0).powi(2) + qy.max(0.0).powi(2)).sqrt();
    let inside = qx.max(qy).min(0.0);
    outside + inside - r
}

/// Render a crisp monochrome template icon (RGB = 0,0,0, alpha = shape) for
/// the macOS menu bar so AppKit tints it automatically across Light/Dark bars.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn render_macos_template_tray_icon(size: u32, runtime_warning: bool) -> Image<'static> {
    let s = size.max(16) as usize;
    let scale = s as f32 / 44.0;
    let mut rgba = vec![0u8; s * s * 4];

    let cx = s as f32 / 2.0;
    let cy = s as f32 / 2.0 + 1.0 * scale;
    let hw = 16.0 * scale;
    let hh = 11.5 * scale;
    let corner = 3.8 * scale;
    let stroke_half = 1.45 * scale;

    // Envelope flap chevron coordinates
    let flap_y_top = cy - hh + 2.4 * scale;
    let flap_x_left = cx - hw + 2.6 * scale;
    let flap_x_right = cx + hw - 2.6 * scale;
    let flap_y_mid = cy + 1.6 * scale;

    // Warning dot & knockout ring (top-right corner)
    let dot_cx = cx + hw - 1.0 * scale;
    let dot_cy = cy - hh + 1.0 * scale;
    let dot_r = 4.6 * scale;
    let knockout_r = 6.9 * scale;

    for y in 0..s {
        for x in 0..s {
            let px = x as f32 + 0.5;
            let py = y as f32 + 0.5;

            let rect_d = rounded_rect_sdf(px, py, cx, cy, hw, hh, corner).abs() - stroke_half;
            let flap_left_d =
                dist_to_segment(px, py, flap_x_left, flap_y_top, cx, flap_y_mid) - stroke_half;
            let flap_right_d =
                dist_to_segment(px, py, cx, flap_y_mid, flap_x_right, flap_y_top) - stroke_half;
            let env_d = rect_d.min(flap_left_d.min(flap_right_d));
            let mut alpha = (0.5 - env_d).clamp(0.0, 1.0);

            if runtime_warning {
                let d_dot = ((px - dot_cx).powi(2) + (py - dot_cy).powi(2)).sqrt();
                let ring_keep = ((d_dot - knockout_r) + 0.5).clamp(0.0, 1.0);
                alpha *= ring_keep;
                let dot_alpha = (0.5 - (d_dot - dot_r)).clamp(0.0, 1.0);
                alpha = alpha.max(dot_alpha);
            }

            let a = (alpha * 255.0).round() as u8;
            if a > 0 {
                let idx = (y * s + x) * 4;
                rgba[idx] = 0;
                rgba[idx + 1] = 0;
                rgba[idx + 2] = 0;
                rgba[idx + 3] = a;
            }
        }
    }
    Image::new_owned(rgba, s as u32, s as u32)
}

#[cfg_attr(target_os = "macos", allow(dead_code))]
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

fn tray_menu_accelerator_for_id(id: &str) -> Option<&'static str> {
    match id {
        "tray_compose" => Some("CmdOrCtrl+N"),
        "tray_sync" => Some("CmdOrCtrl+R"),
        "tray_settings" => Some("CmdOrCtrl+,"),
        _ => None,
    }
}

fn build_tray_menu<R: Runtime, M: Manager<R>>(
    manager: &M,
    labels: &TrayLabels,
) -> tauri::Result<Menu<R>> {
    let status_summary_item =
        MenuItemBuilder::with_id("tray_status_summary", &labels.status_summary)
            .enabled(false)
            .build(manager)?;
    let show_item = MenuItemBuilder::with_id("tray_show", &labels.open).build(manager)?;
    let compose_item = MenuItemBuilder::with_id("tray_compose", "写新邮件")
        .accelerator(tray_menu_accelerator_for_id("tray_compose").unwrap_or_default())
        .build(manager)?;
    let drafts_item = MenuItemBuilder::with_id("tray_drafts", &labels.drafts).build(manager)?;
    let sync_item = MenuItemBuilder::with_id("tray_sync", "立即同步收件箱")
        .accelerator(tray_menu_accelerator_for_id("tray_sync").unwrap_or_default())
        .build(manager)?;
    let dnd_item = MenuItemBuilder::with_id("tray_dnd", &labels.dnd).build(manager)?;
    let settings_item = MenuItemBuilder::with_id("tray_settings", "偏好设置…")
        .accelerator(tray_menu_accelerator_for_id("tray_settings").unwrap_or_default())
        .build(manager)?;
    let ai_status_item = MenuItemBuilder::with_id("tray_ai_status", &labels.ai_status)
        .enabled(false)
        .build(manager)?;
    let cli_install_item =
        MenuItemBuilder::with_id("tray_install_cli", "重新检查本机 AI 接入").build(manager)?;
    let diag_item =
        MenuItemBuilder::with_id("tray_diagnostics", "导出脱敏诊断日志").build(manager)?;
    let quit_item = MenuItemBuilder::with_id("tray_quit", format!("退出 {}", brand::DISPLAY_NAME))
        .build(manager)?;

    let mut builder = MenuBuilder::new(manager)
        .item(&status_summary_item)
        .separator();
    if let Some(restart_label) = &labels.restart_update {
        let restart_item =
            MenuItemBuilder::with_id("tray_restart_update", restart_label).build(manager)?;
        builder = builder.item(&restart_item).separator();
    }
    builder
        .item(&show_item)
        .item(&compose_item)
        .item(&drafts_item)
        .item(&sync_item)
        .separator()
        .item(&dnd_item)
        .separator()
        .item(&settings_item)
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

pub(crate) fn emit_tray_command(app: &AppHandle, action: &str) {
    let payload = TrayCommandEvent {
        schema_version: 1,
        action,
    };
    if let Err(error) = app.emit_to("main", TRAY_COMMAND_EVENT, payload) {
        tracing::warn!(%error, action, "Failed to deliver tray command to WebUI");
    }
}

fn tray_menu_command_for_id(id: &str) -> Option<&'static str> {
    match id {
        "tray_sync" => Some("sync_inbox"),
        "tray_settings" => Some("open_settings"),
        _ => None,
    }
}

fn handle_tray_menu_event(app: &AppHandle, id: &str) {
    if let Some(action) = tray_menu_command_for_id(id) {
        crate::focus_main_window(app);
        emit_tray_command(app, action);
        return;
    }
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
        "tray_dnd" => handle_dnd_toggle(app),
        "tray_install_cli" => handle_desktop_integration_menu_retry(app),
        "tray_diagnostics" => export_diagnostics_from_tray(),
        "tray_restart_update" => {
            let can_delegate_to_webui = app
                .get_webview_window("main")
                .zip(
                    app.state::<DesktopRuntimeManager>()
                        .snapshot()
                        .ok()
                        .filter(|snap| snap.phase.is_webui_ready())
                        .and_then(|snap| snap.webui_origin),
                )
                .is_some_and(|(window, expected_origin)| {
                    let Ok(url) = window.url() else {
                        return false;
                    };
                    let Ok(expected) = url::Url::parse(&expected_origin) else {
                        return false;
                    };
                    let same_origin = url.scheme() == expected.scheme()
                        && url.host_str() == expected.host_str()
                        && url.port_or_known_default() == expected.port_or_known_default();
                    let in_recall_approval = url
                        .query_pairs()
                        .any(|(key, _)| key == "mail_recall_approval_request_id");
                    same_origin && !in_recall_approval
                });
            if can_delegate_to_webui {
                crate::focus_main_window(app);
                emit_tray_command(app, "restart_to_update");
            } else {
                let app_handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(error) =
                        crate::desktop_updater::prepare_restart_to_apply(app_handle.clone()).await
                    {
                        tracing::warn!(%error, "Failed to restart and apply staged update from tray");
                        crate::focus_main_window(&app_handle);
                    }
                });
            }
        }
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

    #[cfg(target_os = "macos")]
    {
        let display_icon =
            render_macos_template_tray_icon(MACOS_TEMPLATE_ICON_SIZE, labels.runtime_warning);
        builder = builder.icon_templated(display_icon);
    }

    #[cfg(not(target_os = "macos"))]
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
    #[cfg(target_os = "macos")]
    {
        let display_icon =
            render_macos_template_tray_icon(MACOS_TEMPLATE_ICON_SIZE, labels.runtime_warning);
        tray.set_icon_templated(Some(display_icon))?;
    }
    #[cfg(not(target_os = "macos"))]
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
                ..DesktopCounters::default()
            },
            false,
            true,
            None,
            None,
        );
        assert_eq!(labels.status_summary, "未读邮件 3 · 待审批草稿 1");
        assert_eq!(labels.open, "打开小原 Mail（3 未读 / 1 待审批）");
        assert_eq!(labels.drafts, "草稿箱（1 待审批）");
        assert_eq!(labels.dnd, "免打扰 1 小时");
        assert_eq!(labels.ai_status, "本机 AI 接入：已就绪");
        assert_eq!(labels.tooltip, "小原 Mail v2.0.11");
        assert_eq!(labels.restart_update, None);
        assert!(!labels.runtime_warning);

        let ready = build_tray_labels("2.4.2", DesktopCounters::default(), false, true, None, Some("2.4.3"));
        assert_eq!(ready.restart_update.as_deref(), Some("重启以升级到 v2.4.3"));
        assert!(ready.tooltip.contains("v2.4.3 已就绪"));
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
            None,
        );
        assert_eq!(
            labels.status_summary,
            "会话失效，需登录 · 未读邮件 2 · 待审批草稿 1"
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

    #[test]
    fn macos_template_tray_icon_is_pure_black_alpha_and_distinguishes_warning_state() {
        let normal = render_macos_template_tray_icon(MACOS_TEMPLATE_ICON_SIZE, false);
        let warning = render_macos_template_tray_icon(MACOS_TEMPLATE_ICON_SIZE, true);
        assert_eq!((normal.width(), normal.height()), (44, 44));
        assert_eq!((warning.width(), warning.height()), (44, 44));

        for img in [&normal, &warning] {
            let mut opaque_count = 0usize;
            for pixel in img.rgba().chunks_exact(4) {
                if pixel[3] > 0 {
                    assert_eq!(&pixel[..3], &[0, 0, 0]);
                    opaque_count += 1;
                }
            }
            assert!(opaque_count > 100);
            assert!(opaque_count < (44 * 44) / 2);
        }

        assert_ne!(normal.rgba(), warning.rgba());
    }

    #[test]
    fn tray_menu_command_maps_sync_and_settings() {
        assert_eq!(tray_menu_command_for_id("tray_sync"), Some("sync_inbox"));
        assert_eq!(tray_menu_command_for_id("tray_settings"), Some("open_settings"));
        assert_eq!(tray_menu_command_for_id("tray_quit"), None);
    }

    #[test]
    fn tray_status_summary_handles_zero_counts_cleanly() {
        let labels = build_tray_labels("2.3.0", DesktopCounters::default(), false, true, None, None);
        assert_eq!(labels.status_summary, "全部已读 · 无待审批草稿");
    }

    #[test]
    fn tray_menu_accelerators_match_expected_shortcuts() {
        assert_eq!(tray_menu_accelerator_for_id("tray_compose"), Some("CmdOrCtrl+N"));
        assert_eq!(tray_menu_accelerator_for_id("tray_sync"), Some("CmdOrCtrl+R"));
        assert_eq!(tray_menu_accelerator_for_id("tray_settings"), Some("CmdOrCtrl+,"));
        assert_eq!(tray_menu_accelerator_for_id("tray_quit"), None);
    }
}
