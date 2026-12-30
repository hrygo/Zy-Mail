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
    fn set_window_theme(&self, theme: Option<Theme>) -> tauri::Result<()>;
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

            fn set_window_theme(&self, theme: Option<Theme>) -> tauri::Result<()> {
                self.set_theme(theme)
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

    let explicit_theme = preferences.appearance_mode().to_tauri_theme();
    let _ = window.set_window_theme(explicit_theme);
    let effective_theme = explicit_theme
        .or_else(|| window.current_theme().ok())
        .unwrap_or(Theme::Light);
    apply_theme(window, effective_theme);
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
mod win_chrome {
    use std::sync::atomic::{AtomicBool, Ordering};
    use tauri::Theme;
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows_sys::Win32::Graphics::Dwm::{
        DwmExtendFrameIntoClientArea, DwmSetWindowAttribute, DWMWA_BORDER_COLOR,
        DWMWA_USE_IMMERSIVE_DARK_MODE, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
    };
    use windows_sys::Win32::UI::Controls::MARGINS;
    use windows_sys::Win32::UI::HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi};
    use windows_sys::Win32::UI::Shell::{DefSubclassProc, SetWindowSubclass};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowRect, IsZoomed, SetWindowPos, ShowWindow, HTBOTTOM,
        HTBOTTOMLEFT, HTBOTTOMRIGHT, HTLEFT, HTMAXBUTTON, HTRIGHT, HTTOP, HTTOPLEFT, HTTOPRIGHT,
        NCCALCSIZE_PARAMS, SM_CXPADDEDBORDER, SM_CXSIZEFRAME, SM_CYSIZEFRAME, SWP_FRAMECHANGED,
        SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SW_MAXIMIZE, SW_RESTORE,
        WA_INACTIVE, WM_ACTIVATE, WM_NCCALCSIZE, WM_NCHITTEST, WM_NCLBUTTONDOWN, WM_NCLBUTTONUP,
    };

    const SUBCLASS_ID: usize = 0x5A59_4D41;
    // Keep inward resize capture narrow (4 DIP) so flush right-edge scrollbars stay clickable.
    const INWARD_RESIZE_DIP: f32 = 4.0;
    const CAPTION_BTN_WIDTH_DIP: f32 = 46.0;
    const TITLEBAR_HEIGHT_DIP: f32 = 44.0;

    static IS_WIN11: AtomicBool = AtomicBool::new(false);
    static IS_DARK: AtomicBool = AtomicBool::new(false);
    static IS_FOCUSED: AtomicBool = AtomicBool::new(true);

    // COLORREF is 0x00BBGGRR
    const LIGHT_BORDER_ACTIVE: u32 = 0x00E1_D5CB; // #CBD5E1
    const LIGHT_BORDER_INACTIVE: u32 = 0x00F0_E8E2; // #E2E8F0
    const DARK_BORDER_ACTIVE: u32 = 0x0069_5547; // #475569
    const DARK_BORDER_INACTIVE: u32 = 0x0055_4133; // #334155

    pub fn apply_border_color(hwnd: HWND, dark: bool, focused: bool) {
        IS_DARK.store(dark, Ordering::Relaxed);
        IS_FOCUSED.store(focused, Ordering::Relaxed);
        if !IS_WIN11.load(Ordering::Relaxed) {
            return;
        }
        let color = match (dark, focused) {
            (false, true) => LIGHT_BORDER_ACTIVE,
            (false, false) => LIGHT_BORDER_INACTIVE,
            (true, true) => DARK_BORDER_ACTIVE,
            (true, false) => DARK_BORDER_INACTIVE,
        };
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_BORDER_COLOR as u32,
                (&color as *const u32).cast(),
                std::mem::size_of::<u32>() as u32,
            );
        }
    }

    pub fn install(hwnd: HWND, theme: Theme) {
        let dark = matches!(theme, Theme::Dark);
        IS_DARK.store(dark, Ordering::Relaxed);
        IS_FOCUSED.store(true, Ordering::Relaxed);

        // Windows 11 Build 22000+ supports DWMWA_WINDOW_CORNER_PREFERENCE.
        let corner = DWMWCP_ROUND as u32;
        let win11_hr = unsafe {
            DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE as u32,
                (&corner as *const u32).cast(),
                std::mem::size_of::<u32>() as u32,
            )
        };
        let is_win11 = win11_hr >= 0;
        IS_WIN11.store(is_win11, Ordering::Relaxed);

        // Extend 1px into client area for native DWM drop shadow.
        let margins = MARGINS {
            cxLeftWidth: 0,
            cxRightWidth: 0,
            cyTopHeight: 0,
            cyBottomHeight: 1,
        };
        unsafe {
            let _ = DwmExtendFrameIntoClientArea(hwnd, &margins);
        }

        if is_win11 {
            apply_border_color(hwnd, dark, true);
        }

        unsafe {
            let _ = SetWindowSubclass(hwnd, Some(subclass_proc), SUBCLASS_ID, 0);
            let _ = SetWindowPos(
                hwnd,
                std::ptr::null_mut(),
                0,
                0,
                0,
                0,
                SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
    }

    pub fn apply_dark_mode(hwnd: HWND, theme: Theme) {
        let dark_bool = matches!(theme, Theme::Dark);
        let dark: i32 = i32::from(dark_bool);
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
        apply_border_color(hwnd, dark_bool, IS_FOCUSED.load(Ordering::Relaxed));
    }

    unsafe extern "system" fn subclass_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _uid_subclass: usize,
        _dw_ref_data: usize,
    ) -> LRESULT {
        match msg {
            WM_NCCALCSIZE if wparam != 0 => {
                let is_maximized = IsZoomed(hwnd) != 0;
                if is_maximized {
                    let params = &mut *(lparam as *mut NCCALCSIZE_PARAMS);
                    let dpi = GetDpiForWindow(hwnd).max(96);
                    let pad = GetSystemMetricsForDpi(SM_CXPADDEDBORDER, dpi);
                    let frame_x = GetSystemMetricsForDpi(SM_CXSIZEFRAME, dpi) + pad;
                    let frame_y = GetSystemMetricsForDpi(SM_CYSIZEFRAME, dpi) + pad;
                    params.rgrc[0].left += frame_x;
                    params.rgrc[0].right -= frame_x;
                    params.rgrc[0].top += frame_y;
                    params.rgrc[0].bottom -= frame_y;
                    return 0;
                }
                if !IS_WIN11.load(Ordering::Relaxed) {
                    // Win10: full client rect removes asymmetric 3-side system border / top white bar.
                    return 0;
                }
            }
            WM_NCHITTEST => {
                let mut rect = RECT {
                    left: 0,
                    top: 0,
                    right: 0,
                    bottom: 0,
                };
                if GetWindowRect(hwnd, &mut rect) != 0 {
                    let x = (lparam & 0xFFFF) as i16 as i32;
                    let y = ((lparam >> 16) & 0xFFFF) as i16 as i32;
                    let dpi = GetDpiForWindow(hwnd).max(96) as f32;
                    let scale = dpi / 96.0;
                    let is_maximized = IsZoomed(hwnd) != 0;

                    if !is_maximized {
                        let grip = (INWARD_RESIZE_DIP * scale).round() as i32;
                        let on_left = x >= rect.left && x < rect.left + grip;
                        let on_right = x <= rect.right && x > rect.right - grip;
                        let on_top = y >= rect.top && y < rect.top + grip;
                        let on_bottom = y <= rect.bottom && y > rect.bottom - grip;

                        if on_top && on_left {
                            return HTTOPLEFT as LRESULT;
                        }
                        if on_top && on_right {
                            return HTTOPRIGHT as LRESULT;
                        }
                        if on_bottom && on_left {
                            return HTBOTTOMLEFT as LRESULT;
                        }
                        if on_bottom && on_right {
                            return HTBOTTOMRIGHT as LRESULT;
                        }
                        if on_left {
                            return HTLEFT as LRESULT;
                        }
                        if on_right {
                            return HTRIGHT as LRESULT;
                        }
                        if on_top {
                            return HTTOP as LRESULT;
                        }
                        if on_bottom {
                            return HTBOTTOM as LRESULT;
                        }
                    }

                    // Windows 11 Snap Layout hover target: maximize/restore caption button rect.
                    if IS_WIN11.load(Ordering::Relaxed) {
                        let (frame_x, frame_y) = if is_maximized {
                            let d = GetDpiForWindow(hwnd).max(96);
                            let padded = GetSystemMetricsForDpi(SM_CXPADDEDBORDER, d);
                            (
                                GetSystemMetricsForDpi(SM_CXSIZEFRAME, d) + padded,
                                GetSystemMetricsForDpi(SM_CYSIZEFRAME, d) + padded,
                            )
                        } else {
                            (0, 0)
                        };
                        let btn_w = (CAPTION_BTN_WIDTH_DIP * scale).round() as i32;
                        let bar_h = (TITLEBAR_HEIGHT_DIP * scale).round() as i32;
                        let max_right = rect.right - frame_x - btn_w;
                        let max_left = max_right - btn_w;
                        let max_top = rect.top + frame_y;
                        let max_bottom = max_top + bar_h;
                        if x >= max_left && x < max_right && y >= max_top && y < max_bottom {
                            return HTMAXBUTTON as LRESULT;
                        }
                    }
                }
            }
            WM_NCLBUTTONDOWN if wparam == HTMAXBUTTON as WPARAM => {
                // Swallow default NC press so Windows 11 Snap Layout hover & click stay consistent.
                return 0;
            }
            WM_NCLBUTTONUP if wparam == HTMAXBUTTON as WPARAM => {
                let cmd = if IsZoomed(hwnd) != 0 { SW_RESTORE } else { SW_MAXIMIZE };
                ShowWindow(hwnd, cmd);
                return 0;
            }
            WM_ACTIVATE => {
                let focused = (wparam & 0xFFFF) as u32 != WA_INACTIVE;
                apply_border_color(hwnd, IS_DARK.load(Ordering::Relaxed), focused);
            }
            _ => {}
        }
        DefSubclassProc(hwnd, msg, wparam, lparam)
    }
}

#[cfg(target_os = "windows")]
fn apply_theme<W: GeometryWindow>(window: &W, theme: Theme) {
    let Ok(hwnd) = window.raw_hwnd() else {
        tracing::warn!(
            code = "WINDOW_HANDLE_UNAVAILABLE",
            "could not apply the Windows title-bar theme"
        );
        return;
    };
    win_chrome::apply_dark_mode(hwnd, theme);
}

#[cfg(not(target_os = "windows"))]
fn apply_theme<W: GeometryWindow>(_window: &W, _theme: Theme) {}

#[cfg(target_os = "windows")]
pub fn install_native_chrome(window: &tauri::WebviewWindow) {
    if let Ok(hwnd) = window.raw_hwnd() {
        let theme = window.current_theme().unwrap_or(Theme::Light);
        win_chrome::install(hwnd, theme);
    }
}

#[cfg(not(target_os = "windows"))]
pub fn install_native_chrome(_window: &tauri::WebviewWindow) {
    #[cfg(target_os = "macos")]
    {
        let effects = tauri::window::EffectsBuilder::new()
            .effect(tauri::window::Effect::Sidebar)
            .state(tauri::window::EffectState::FollowsWindowActiveState)
            .build();
        if let Err(err) = _window.set_effects(effects) {
            tracing::warn!(error = %err, "Failed to apply macOS Sidebar vibrancy effect");
        }
    }
}

#[cfg(target_os = "windows")]
pub(crate) fn apply_platform_focus(window: &Window, focused: bool) {
    if let Ok(hwnd) = window.raw_hwnd() {
        let dark = matches!(window.current_theme().unwrap_or(Theme::Light), Theme::Dark);
        win_chrome::apply_border_color(hwnd, dark, focused);
    }
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn apply_platform_focus(_window: &Window, _focused: bool) {}

pub(crate) fn apply_platform_theme(window: &Window, theme: Theme) {
    apply_theme(window, theme);
}

pub fn apply_appearance_mode(
    window: &tauri::WebviewWindow,
    mode: crate::desktop_preferences::AppearanceMode,
) {
    let explicit_theme = mode.to_tauri_theme();
    let _ = window.set_window_theme(explicit_theme);
    let effective_theme = explicit_theme
        .or_else(|| window.current_theme().ok())
        .unwrap_or(Theme::Light);
    apply_theme(window, effective_theme);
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
