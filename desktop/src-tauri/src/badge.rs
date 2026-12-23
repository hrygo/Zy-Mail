//! Cross-platform application badge policy and native renderers.

use crate::desktop_preferences::BadgeMode;
use tauri::{AppHandle, Manager};

pub const MAX_BADGE_COUNT: u32 = 9_999;

const BADGE_PNGS: [&[u8]; 11] = [
    include_bytes!("../icons/badges/1.png"),
    include_bytes!("../icons/badges/2.png"),
    include_bytes!("../icons/badges/3.png"),
    include_bytes!("../icons/badges/4.png"),
    include_bytes!("../icons/badges/5.png"),
    include_bytes!("../icons/badges/6.png"),
    include_bytes!("../icons/badges/7.png"),
    include_bytes!("../icons/badges/8.png"),
    include_bytes!("../icons/badges/9.png"),
    include_bytes!("../icons/badges/9plus.png"),
    include_bytes!("../icons/badges/dot.png"),
];

/// Compute the one badge value shared by every platform renderer. DND clears
/// the badge without changing the persisted preference; counters saturate at
/// 9999 and a zero result is represented by `None` so the OS clears the badge.
pub fn compute_effective_badge(
    mode: BadgeMode,
    dnd_active: bool,
    unread_priority: u32,
    unread_total: u32,
    awaiting_approvals: u32,
) -> Option<u32> {
    if dnd_active {
        return None;
    }
    let count = match mode {
        BadgeMode::Off => return None,
        BadgeMode::PriorityAndApprovals => unread_priority.saturating_add(awaiting_approvals),
        BadgeMode::AllUnread => unread_total.saturating_add(awaiting_approvals),
    };
    (count > 0).then_some(count.min(MAX_BADGE_COUNT))
}

/// Minimal seam for the native badge APIs. Rendering errors are reported to
/// the caller, while [`apply_badge`] logs and degrades without blocking mail.
pub trait BadgeBackend {
    fn apply(&self, count: Option<u32>) -> Result<(), String>;
}

struct NativeBadgeBackend<'a> {
    app: &'a AppHandle,
}

impl BadgeBackend for NativeBadgeBackend<'_> {
    fn apply(&self, count: Option<u32>) -> Result<(), String> {
        let window = self
            .app
            .get_webview_window("main")
            .ok_or_else(|| "MAIN_WINDOW_UNAVAILABLE".to_string())?;

        #[cfg(target_os = "macos")]
        {
            window
                .set_badge_count(count.map(i64::from))
                .map_err(|error| format!("SET_BADGE_COUNT_FAILED: {error}"))
        }

        #[cfg(target_os = "windows")]
        {
            let icon = match overlay_png(count) {
                Some(bytes) => Some(
                    tauri::image::Image::from_bytes(bytes)
                        .map_err(|error| format!("DECODE_BADGE_ICON_FAILED: {error}"))?,
                ),
                None => None,
            };
            window
                .set_overlay_icon(icon)
                .map_err(|error| format!("SET_OVERLAY_ICON_FAILED: {error}"))
        }

        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            let _ = count;
            Ok(())
        }
    }
}

/// Apply a computed badge. Native failures are reduced to a sanitized warning:
/// no path, message content, or notification identifier is logged.
pub fn apply_badge(app: &AppHandle, count: Option<u32>) {
    let backend = NativeBadgeBackend { app };
    if let Err(error) = backend.apply(count) {
        tracing::warn!(
            error = %error,
            count = count.unwrap_or(0),
            "native application badge update failed"
        );
    }
}

/// Select the pre-rendered Windows overlay bitmap. `Some(0)` maps to the dot
/// asset for future status uses; values above nine use the `9+` asset.
pub fn overlay_png(count: Option<u32>) -> Option<&'static [u8]> {
    match count {
        None => None,
        Some(0) => Some(BADGE_PNGS[10]),
        Some(value @ 1..=9) => Some(BADGE_PNGS[(value - 1) as usize]),
        Some(_) => Some(BADGE_PNGS[9]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_each_badge_mode_with_cap_and_zero_floor() {
        assert_eq!(
            compute_effective_badge(BadgeMode::Off, false, 9, 99, 10),
            None
        );
        assert_eq!(
            compute_effective_badge(BadgeMode::PriorityAndApprovals, false, 3, 40, 2),
            Some(5)
        );
        assert_eq!(
            compute_effective_badge(BadgeMode::AllUnread, false, 3, 40, 2),
            Some(42)
        );
        assert_eq!(
            compute_effective_badge(BadgeMode::PriorityAndApprovals, false, 0, 40, 0),
            None
        );
        assert_eq!(
            compute_effective_badge(BadgeMode::AllUnread, false, 0, u32::MAX, 1),
            Some(MAX_BADGE_COUNT)
        );
    }

    #[test]
    fn dnd_clears_the_effective_badge_without_changing_mode() {
        assert_eq!(
            compute_effective_badge(BadgeMode::PriorityAndApprovals, true, 7, 20, 2),
            None
        );
    }

    #[test]
    fn windows_overlay_assets_are_valid_32px_pngs() {
        for bytes in BADGE_PNGS {
            let image = tauri::image::Image::from_bytes(bytes).expect("valid embedded badge PNG");
            assert_eq!(image.width(), 32);
            assert_eq!(image.height(), 32);
        }
    }

    #[test]
    fn windows_overlay_selection_buckets_counts() {
        assert!(overlay_png(None).is_none());
        assert_eq!(overlay_png(Some(1)), Some(BADGE_PNGS[0]));
        assert_eq!(overlay_png(Some(9)), Some(BADGE_PNGS[8]));
        assert_eq!(overlay_png(Some(10)), Some(BADGE_PNGS[9]));
        assert_eq!(overlay_png(Some(0)), Some(BADGE_PNGS[10]));
    }
}
