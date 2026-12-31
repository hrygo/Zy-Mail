//! Desktop shell preferences persisted to `desktop-preferences.json` in the
//! desktop local directory.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

pub const DESKTOP_PREFERENCES_FILE: &str = "desktop-preferences.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum BadgeMode {
    #[default]
    PriorityAndApprovals,
    AllUnread,
    Off,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum NotificationPrivacyMode {
    #[default]
    Summary,
    Minimal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum AppearanceMode {
    #[default]
    System,
    Light,
    Dark,
}

impl AppearanceMode {
    pub fn to_tauri_theme(self) -> Option<tauri::Theme> {
        match self {
            Self::System => None,
            Self::Light => Some(tauri::Theme::Light),
            Self::Dark => Some(tauri::Theme::Dark),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub maximized: bool,
}

fn default_auto_update_enabled() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopPreferences {
    pub tray_enabled: bool,
    pub autostart_enabled: bool,
    pub notifications_enabled: bool,
    /// Automatically check, download, and stage verified desktop updates in the
    /// background, then apply on next quit or user-initiated restart.
    #[serde(default = "default_auto_update_enabled")]
    pub auto_update_enabled: bool,
    /// The in-app onboarding guide is dismissed/completed once. Persisted here
    /// instead of WebView localStorage because the desktop shell serves the
    /// WebUI from a per-launch ephemeral loopback port, which makes the page
    /// origin (and therefore localStorage) change on every launch.
    #[serde(default)]
    pub onboarding_completed: bool,
    #[serde(default)]
    pub badge_mode: BadgeMode,
    #[serde(default)]
    pub notification_privacy_mode: NotificationPrivacyMode,
    #[serde(default)]
    pub appearance_mode: AppearanceMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dnd_until_epoch_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_bounds: Option<WindowBounds>,
}

impl Default for DesktopPreferences {
    fn default() -> Self {
        Self {
            tray_enabled: true,
            autostart_enabled: false,
            notifications_enabled: true,
            auto_update_enabled: true,
            onboarding_completed: false,
            badge_mode: BadgeMode::PriorityAndApprovals,
            notification_privacy_mode: NotificationPrivacyMode::Summary,
            appearance_mode: AppearanceMode::System,
            dnd_until_epoch_ms: None,
            window_bounds: None,
        }
    }
}

pub struct DesktopPreferencesState {
    pub inner: Mutex<DesktopPreferences>,
    pub file_path: PathBuf,
}

impl Default for DesktopPreferencesState {
    fn default() -> Self {
        Self::load_or_default(crate::ipc_server::resolve_desktop_local_dir())
    }
}

impl DesktopPreferencesState {
    pub fn load_or_default(data_dir: PathBuf) -> Self {
        let file_path = data_dir.join(DESKTOP_PREFERENCES_FILE);
        let prefs = fs::read_to_string(&file_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<DesktopPreferences>(&raw).ok())
            .unwrap_or_default();
        Self {
            inner: Mutex::new(prefs),
            file_path,
        }
    }

    pub fn persist(&self, prefs: &DesktopPreferences) {
        if let Some(parent) = self.file_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(prefs) {
            let tmp = self.file_path.with_extension("json.tmp");
            if fs::write(&tmp, json).is_ok() {
                let _ = fs::rename(&tmp, &self.file_path);
            }
        }
    }

    pub fn is_tray_enabled(&self) -> bool {
        self.inner
            .lock()
            .map(|guard| guard.tray_enabled)
            .unwrap_or(true)
    }

    pub fn is_auto_update_enabled(&self) -> bool {
        self.inner
            .lock()
            .map(|guard| guard.auto_update_enabled)
            .unwrap_or(true)
    }

    pub fn dnd_until_epoch_ms(&self) -> Option<u64> {
        self.inner
            .lock()
            .ok()
            .and_then(|guard| guard.dnd_until_epoch_ms)
    }

    /// Update and persist only the DND deadline, returning the stored value.
    /// Zero is normalized to `None`, matching the existing IPC command contract.
    pub fn set_dnd_until_epoch_ms(&self, epoch_ms: Option<u64>) -> Option<u64> {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.dnd_until_epoch_ms = epoch_ms.filter(|value| *value != 0);
        let stored = guard.dnd_until_epoch_ms;
        let updated = guard.clone();
        drop(guard);
        self.persist(&updated);
        stored
    }

    pub fn is_dnd_active(&self, now_ms: u64) -> bool {
        self.dnd_until_epoch_ms()
            .map(|until| until > now_ms)
            .unwrap_or(false)
    }

    pub fn window_bounds(&self) -> Option<WindowBounds> {
        self.inner
            .lock()
            .ok()
            .and_then(|guard| guard.window_bounds)
    }

    pub fn appearance_mode(&self) -> AppearanceMode {
        self.inner
            .lock()
            .map(|guard| guard.appearance_mode)
            .unwrap_or(AppearanceMode::System)
    }

    pub fn set_window_bounds(&self, bounds: WindowBounds) {
        let updated = self.inner.lock().ok().map(|mut guard| {
            guard.window_bounds = Some(bounds);
            guard.clone()
        });
        if let Some(preferences) = updated {
            self.persist(&preferences);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dnd_helper_persists_and_normalizes_zero_to_none() {
        let dir = tempfile::tempdir().unwrap();
        let state = DesktopPreferencesState::load_or_default(dir.path().to_path_buf());
        assert_eq!(state.set_dnd_until_epoch_ms(Some(1_700_000_000_000)), Some(1_700_000_000_000));

        let reloaded = DesktopPreferencesState::load_or_default(dir.path().to_path_buf());
        assert_eq!(reloaded.dnd_until_epoch_ms(), Some(1_700_000_000_000));
        assert!(reloaded.is_dnd_active(1_600_000_000_000));

        assert_eq!(reloaded.set_dnd_until_epoch_ms(Some(0)), None);
        let cleared = DesktopPreferencesState::load_or_default(dir.path().to_path_buf());
        assert_eq!(cleared.dnd_until_epoch_ms(), None);
        assert!(!cleared.is_dnd_active(0));
    }

    #[test]
    fn persists_and_reloads_desktop_preferences() {
        let dir = tempfile::tempdir().unwrap();
        let state = DesktopPreferencesState::load_or_default(dir.path().to_path_buf());
        assert!(state.is_tray_enabled());

        let updated = DesktopPreferences {
            tray_enabled: false,
            autostart_enabled: true,
            notifications_enabled: false,
            auto_update_enabled: false,
            onboarding_completed: true,
            badge_mode: BadgeMode::AllUnread,
            notification_privacy_mode: NotificationPrivacyMode::Minimal,
            appearance_mode: AppearanceMode::Dark,
            dnd_until_epoch_ms: Some(2_000_000_000_000),
            window_bounds: Some(WindowBounds {
                x: 120,
                y: 80,
                width: 1440,
                height: 900,
                maximized: false,
            }),
        };
        state.persist(&updated);

        let reloaded = DesktopPreferencesState::load_or_default(dir.path().to_path_buf());
        assert!(!reloaded.is_tray_enabled());
        assert!(reloaded.is_dnd_active(1_000_000_000_000));
        assert!(!reloaded.is_dnd_active(2_500_000_000_000));
        assert_eq!(reloaded.window_bounds().unwrap().width, 1440);
        let inner = reloaded.inner.lock().unwrap();
        assert!(inner.autostart_enabled);
        assert!(!inner.notifications_enabled);
        assert!(!inner.auto_update_enabled);
        assert!(inner.onboarding_completed);
        assert_eq!(inner.badge_mode, BadgeMode::AllUnread);
        assert_eq!(inner.notification_privacy_mode, NotificationPrivacyMode::Minimal);
        assert_eq!(inner.appearance_mode, AppearanceMode::Dark);
    }

    #[test]
    fn appearance_mode_maps_to_expected_tauri_theme() {
        assert_eq!(AppearanceMode::System.to_tauri_theme(), None);
        assert_eq!(AppearanceMode::Light.to_tauri_theme(), Some(tauri::Theme::Light));
        assert_eq!(AppearanceMode::Dark.to_tauri_theme(), Some(tauri::Theme::Dark));
    }

    #[test]
    fn older_preference_files_without_onboarding_flag_stay_uncompleted() {
        let dir = tempfile::tempdir().unwrap();
        let legacy =
            r#"{"tray_enabled":false,"autostart_enabled":false,"notifications_enabled":true}"#;
        fs::write(dir.path().join(DESKTOP_PREFERENCES_FILE), legacy).unwrap();
        let state = DesktopPreferencesState::load_or_default(dir.path().to_path_buf());
        assert!(!state.is_tray_enabled());
        assert!(!state.is_dnd_active(1_700_000_000_000));
        let inner = state.inner.lock().unwrap();
        assert!(inner.auto_update_enabled);
        assert!(!inner.onboarding_completed);
        assert_eq!(inner.badge_mode, BadgeMode::PriorityAndApprovals);
        assert_eq!(inner.notification_privacy_mode, NotificationPrivacyMode::Summary);
        assert_eq!(inner.appearance_mode, AppearanceMode::System);
        assert!(inner.window_bounds.is_none());
    }
}
