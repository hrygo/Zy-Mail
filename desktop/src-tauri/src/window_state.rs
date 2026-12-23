//! Window geometry persistence, multi-monitor recovery and native title-bar theme.
//!
//! Coordinates are stored in physical pixels, matching Tauri's monitor and
//! window APIs. This keeps restore behavior stable when the window crosses
//! displays with different scale factors.

use crate::desktop_preferences::{DesktopPreferencesState, WindowBounds};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, LogicalSize, Manager, PhysicalPosition, PhysicalSize, Theme, Window};

pub const MIN_VISIBLE_WIDTH: u32 = 100;
pub const MIN_VISIBLE_HEIGHT: u32 = 80;
pub const MIN_WINDOW_WIDTH: u32 = 960;
pub const MIN_WINDOW_HEIGHT: u32 = 640;
pub const DEFAULT_WINDOW_WIDTH: u32 = 1280;
pub const DEFAULT_WINDOW_HEIGHT: u32 = 840;
pub const PERSIST_DEBOUNCE_MS: u64 = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl MonitorRect {
    fn from_tauri(monitor: &tauri::Monitor) -> Self {
        let work_area = monitor.work_area();
        Self {
            x: work_area.position.x,
            y: work_area.position.y,
            width: work_area.size.width,
            height: work_area.size.height,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RestorePlan {
    Saved(WindowBounds),
    RecenterDefault,
    LeaveDefault,
}

/// Return the saved geometry only when the window is large enough and at
/// least a 100x80 physical-pixel region is visible on a current work area.
pub fn sanitize_bounds(saved: WindowBounds, monitors: &[MonitorRect]) -> Option<WindowBounds> {
    if saved.width < MIN_WINDOW_WIDTH || saved.height < MIN_WINDOW_HEIGHT {
        return None;
    }
    let window_left = i64::from(saved.x);
    let window_top = i64::from(saved.y);
    let window_right = window_left + i64::from(saved.width);
    let window_bottom = window_top + i64::from(saved.height);

    monitors
        .iter()
        .any(|monitor| {
            let monitor_left = i64::from(monitor.x);
            let monitor_top = i64::from(monitor.y);
            let monitor_right = monitor_left + i64::from(monitor.width);
            let monitor_bottom = monitor_top + i64::from(monitor.height);
            let overlap_width =
                (window_right.min(monitor_right) - window_left.max(monitor_left)).max(0);
            let overlap_height =
                (window_bottom.min(monitor_bottom) - window_top.max(monitor_top)).max(0);
            overlap_width >= i64::from(MIN_VISIBLE_WIDTH)
                && overlap_height >= i64::from(MIN_VISIBLE_HEIGHT)
        })
        .then_some(saved)
}

pub fn plan_restore(saved: Option<&WindowBounds>, monitors: &[MonitorRect]) -> RestorePlan {
    match saved {
        Some(bounds) => sanitize_bounds(*bounds, monitors)
            .map(RestorePlan::Saved)
            .unwrap_or(RestorePlan::RecenterDefault),
        None => RestorePlan::LeaveDefault,
    }
}

pub fn capture_window_bounds(
    position: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    minimized: bool,
    visible: bool,
    maximized: bool,
) -> Option<WindowBounds> {
    if minimized || !visible || size.width < MIN_WINDOW_WIDTH || size.height < MIN_WINDOW_HEIGHT {
        return None;
    }
    Some(WindowBounds {
        x: position.x,
        y: position.y,
        width: size.width,
        height: size.height,
        maximized,
    })
}

trait GeometryWindow {
    fn app_handle_ref(&self) -> &AppHandle;
    fn monitors(&self) -> tauri::Result<Vec<tauri::Monitor>>;
    fn position(&self) -> tauri::Result<PhysicalPosition<i32>>;
    fn size(&self) -> tauri::Result<PhysicalSize<u32>>;
    fn minimized(&self) -> tauri::Result<bool>;
    fn visible(&self) -> tauri::Result<bool>;
    fn maximized(&self) -> tauri::Result<bool>;
    fn size_to(&self, size: PhysicalSize<u32>) -> tauri::Result<()>;
    fn logical_size_to(&self, size: LogicalSize<f64>) -> tauri::Result<()>;
    fn position_to(&self, position: PhysicalPosition<i32>) -> tauri::Result<()>;
    fn center_window(&self) -> tauri::Result<()>;
    fn maximize_window(&self) -> tauri::Result<()>;
    fn current_theme(&self) -> tauri::Result<Theme>;
    #[cfg(target_os = "windows")]
    fn raw_hwnd(&self) -> tauri::Result<*mut std::ffi::c_void>;
}

macro_rules! impl_geometry_window {
    ($window:ty) => {
        impl GeometryWindow for $window {
            fn app_handle_ref(&self) -> &AppHandle {
                tauri::Manager::app_handle(self)
            }

            fn monitors(&self) -> tauri::Result<Vec<tauri::Monitor>> {
                self.available_monitors()
            }

            fn position(&self) -> tauri::Result<PhysicalPosition<i32>> {
                self.outer_position()
            }

            fn size(&self) -> tauri::Result<PhysicalSize<u32>> {
                self.outer_size()
            }

            fn minimized(&self) -> tauri::Result<bool> {
                self.is_minimized()
            }

            fn visible(&self) -> tauri::Result<bool> {
                self.is_visible()
            }

            fn maximized(&self) -> tauri::Result<bool> {
                self.is_maximized()
            }

            fn size_to(&self, size: PhysicalSize<u32>) -> tauri::Result<()> {
                self.set_size(size)
            }

            fn logical_size_to(&self, size: LogicalSize<f64>) -> tauri::Result<()> {
                self.set_size(size)
            }

            fn position_to(&self, position: PhysicalPosition<i32>) -> tauri::Result<()> {
                self.set_position(position)
            }

            fn center_window(&self) -> tauri::Result<()> {
                self.center()
            }

            fn maximize_window(&self) -> tauri::Result<()> {
                self.maximize()
            }

            fn current_theme(&self) -> tauri::Result<Theme> {
                self.theme()
            }

            #[cfg(target_os = "windows")]
            fn raw_hwnd(&self) -> tauri::Result<*mut std::ffi::c_void> {
                Ok(self.hwnd()?.0 as _)
            }
        }
    };
}

impl_geometry_window!(Window);
impl_geometry_window!(tauri::WebviewWindow);

/// Restore the main window before it becomes interactive. Out-of-range saved
/// geometry is never clamped onto an unrelated monitor; it falls back to the
/// centered 1280x840 default instead.
pub fn restore_main_window(window: &tauri::WebviewWindow) {
    restore_window(window);
}

fn restore_window<W: GeometryWindow>(window: &W) {
    let preferences = window.app_handle_ref().state::<DesktopPreferencesState>();
    let monitors = window
        .monitors()
        .unwrap_or_default()
        .iter()
        .map(MonitorRect::from_tauri)
        .collect::<Vec<_>>();
    let saved = preferences.window_bounds();

    match plan_restore(saved.as_ref(), &monitors) {
        RestorePlan::Saved(bounds) => {
            if let Err(error) = apply_saved_bounds(window, bounds) {
                tracing::warn!(
                    code = %error,
                    "could not restore saved window geometry; using the centered default"
                );
                recenter_default(window);
            }
        }
        RestorePlan::RecenterDefault => recenter_default(window),
        RestorePlan::LeaveDefault => {}
    }

    apply_theme(window, window.current_theme().unwrap_or(Theme::Light));
}

fn apply_saved_bounds<W: GeometryWindow>(
    window: &W,
    bounds: WindowBounds,
) -> Result<(), &'static str> {
    window
        .size_to(PhysicalSize::new(bounds.width, bounds.height))
        .map_err(|_| "WINDOW_SIZE_RESTORE_FAILED")?;
    window
        .position_to(PhysicalPosition::new(bounds.x, bounds.y))
        .map_err(|_| "WINDOW_POSITION_RESTORE_FAILED")?;
    if bounds.maximized {
        window
            .maximize_window()
            .map_err(|_| "WINDOW_MAXIMIZE_RESTORE_FAILED")?;
    }
    Ok(())
}

fn recenter_default<W: GeometryWindow>(window: &W) {
    if window
        .logical_size_to(LogicalSize::new(
            f64::from(DEFAULT_WINDOW_WIDTH),
            f64::from(DEFAULT_WINDOW_HEIGHT),
        ))
        .is_err()
        || window.center_window().is_err()
    {
        tracing::warn!(
            code = "WINDOW_DEFAULT_CENTER_FAILED",
            "could not center the default desktop window"
        );
    }
}

/// Capture a stable geometry snapshot and start or refresh the single 500ms
/// persistence worker. Minimized, hidden and transient undersized states are
/// deliberately ignored so they cannot overwrite the last usable geometry.
pub fn track_window_geometry(window: &Window) {
    let Ok(position) = window.position() else {
        return;
    };
    let Ok(size) = window.size() else {
        return;
    };
    let minimized = window.minimized().unwrap_or(true);
    let visible = window.visible().unwrap_or(false);
    let maximized = window.maximized().unwrap_or(false);
    let Some(bounds) = capture_window_bounds(position, size, minimized, visible, maximized) else {
        return;
    };
    let app = window.app_handle_ref().clone();
    app.state::<WindowStateTracker>()
        .schedule(app.clone(), bounds);
}

#[derive(Debug, Default)]
pub struct WindowStateTracker {
    debounce: Mutex<DebounceState>,
}

#[derive(Debug, Default)]
struct DebounceState {
    generation: u64,
    persisted_generation: u64,
    flushing: bool,
    pending: Option<WindowBounds>,
}

impl WindowStateTracker {
    fn schedule(&self, app: AppHandle, bounds: WindowBounds) {
        let should_spawn = {
            let mut state = self
                .debounce
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.pending = Some(bounds);
            state.generation = state.generation.wrapping_add(1);
            if state.flushing {
                false
            } else {
                state.flushing = true;
                true
            }
        };
        if !should_spawn {
            return;
        }

        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(PERSIST_DEBOUNCE_MS)).await;
                let pending = {
                    let tracker = app.state::<WindowStateTracker>();
                    let mut state = tracker
                        .debounce
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if state.generation == state.persisted_generation {
                        state.flushing = false;
                        None
                    } else {
                        state.persisted_generation = state.generation;
                        state.pending
                    }
                };
                let Some(bounds) = pending else {
                    break;
                };
                app.state::<DesktopPreferencesState>()
                    .set_window_bounds(bounds);
            }
        });
    }
}

#[cfg(target_os = "windows")]
fn apply_theme<W: GeometryWindow>(window: &W, theme: Theme) {
    use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE};

    let Ok(hwnd) = window.raw_hwnd() else {
        tracing::warn!(
            code = "WINDOW_HANDLE_UNAVAILABLE",
            "could not apply the Windows title-bar theme"
        );
        return;
    };
    let dark: i32 = i32::from(matches!(theme, Theme::Dark));
    let size = std::mem::size_of::<i32>() as u32;
    // Attribute 20 is the current Windows 11 contract; Windows 10 1903-2004
    // used attribute 19 before the constant was promoted.
    let first = unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE as u32,
            (&dark as *const i32).cast(),
            size,
        )
    };
    let result = if first < 0 {
        unsafe { DwmSetWindowAttribute(hwnd, 19, (&dark as *const i32).cast(), size) }
    } else {
        first
    };
    if result < 0 {
        tracing::warn!(
            code = "DWM_DARK_TITLE_BAR_FAILED",
            "Windows rejected the title-bar theme attribute"
        );
    }
}

#[cfg(not(target_os = "windows"))]
fn apply_theme<W: GeometryWindow>(_window: &W, _theme: Theme) {}

pub(crate) fn apply_platform_theme(window: &Window, theme: Theme) {
    apply_theme(window, theme);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bounds(x: i32, y: i32, width: u32, height: u32) -> WindowBounds {
        WindowBounds {
            x,
            y,
            width,
            height,
            maximized: false,
        }
    }

    fn monitor(x: i32, y: i32, width: u32, height: u32) -> MonitorRect {
        MonitorRect {
            x,
            y,
            width,
            height,
        }
    }

    #[test]
    fn restores_bounds_that_keep_the_minimum_visible_region() {
        let saved = bounds(-800, 40, 960, 640);
        let monitors = [monitor(0, 0, 1920, 1080)];
        assert_eq!(sanitize_bounds(saved, &monitors), Some(saved));
    }

    #[test]
    fn rejects_offscreen_windows_and_tiny_overlap() {
        let monitors = [monitor(0, 0, 1920, 1080)];
        assert_eq!(sanitize_bounds(bounds(2000, 0, 960, 640), &monitors), None);
        assert_eq!(sanitize_bounds(bounds(1821, 0, 960, 640), &monitors), None);
        assert_eq!(
            sanitize_bounds(bounds(1820, 0, 960, 640), &monitors),
            Some(bounds(1820, 0, 960, 640))
        );
    }

    #[test]
    fn rejects_windows_smaller_than_the_application_minimum() {
        let monitors = [monitor(0, 0, 1920, 1080)];
        assert_eq!(sanitize_bounds(bounds(100, 100, 959, 640), &monitors), None);
        assert_eq!(sanitize_bounds(bounds(100, 100, 960, 639), &monitors), None);
    }

    #[test]
    fn accepts_bounds_on_a_secondary_monitor_with_negative_coordinates() {
        let saved = bounds(-1600, 120, 1280, 840);
        let monitors = [monitor(0, 0, 1920, 1080), monitor(-1920, 0, 1920, 1080)];
        assert_eq!(sanitize_bounds(saved, &monitors), Some(saved));
    }

    #[test]
    fn invalid_saved_bounds_recenter_but_missing_bounds_keep_the_config_default() {
        let monitors = [monitor(0, 0, 1920, 1080)];
        let invalid = bounds(3000, 3000, 1280, 840);
        assert_eq!(
            plan_restore(Some(&invalid), &monitors),
            RestorePlan::RecenterDefault
        );
        assert_eq!(plan_restore(None, &monitors), RestorePlan::LeaveDefault);
    }

    #[test]
    fn minimized_hidden_and_undersized_states_never_overwrite_saved_bounds() {
        let position = PhysicalPosition::new(40, 50);
        let size = PhysicalSize::new(1280, 840);
        assert_eq!(
            capture_window_bounds(position, size, false, true, true),
            Some(WindowBounds {
                x: 40,
                y: 50,
                width: 1280,
                height: 840,
                maximized: true,
            })
        );
        assert_eq!(
            capture_window_bounds(position, size, true, true, false),
            None
        );
        assert_eq!(
            capture_window_bounds(position, size, false, false, false),
            None
        );
        assert_eq!(
            capture_window_bounds(position, PhysicalSize::new(959, 640), false, true, false),
            None
        );
    }

    #[test]
    fn overlap_math_is_safe_for_extreme_coordinates() {
        let saved = bounds(i32::MAX, i32::MAX, u32::MAX, u32::MAX);
        assert_eq!(
            sanitize_bounds(saved, &[monitor(i32::MIN, i32::MIN, u32::MAX, u32::MAX)]),
            None
        );
    }
}
