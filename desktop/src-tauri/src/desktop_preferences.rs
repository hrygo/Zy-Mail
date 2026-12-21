//! Desktop shell preferences persisted to `desktop-preferences.json` in the
//! desktop local directory.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

pub const DESKTOP_PREFERENCES_FILE: &str = "desktop-preferences.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopPreferences {
    pub tray_enabled: bool,
    pub autostart_enabled: bool,
    pub notifications_enabled: bool,
    /// The in-app onboarding guide is dismissed/completed once. Persisted here
    /// instead of WebView localStorage because the desktop shell serves the
    /// WebUI from a per-launch ephemeral loopback port, which makes the page
    /// origin (and therefore localStorage) change on every launch.
    #[serde(default)]
    pub onboarding_completed: bool,
}

impl Default for DesktopPreferences {
    fn default() -> Self {
        Self {
            tray_enabled: true,
            autostart_enabled: false,
            notifications_enabled: true,
            onboarding_completed: false,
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
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn persists_and_reloads_desktop_preferences() {
        let dir = tempfile::tempdir().unwrap();
        let state = DesktopPreferencesState::load_or_default(dir.path().to_path_buf());
        assert!(state.is_tray_enabled());

        let updated = DesktopPreferences {
            tray_enabled: false,
            autostart_enabled: true,
            notifications_enabled: false,
            onboarding_completed: true,
        };
        state.persist(&updated);

        let reloaded = DesktopPreferencesState::load_or_default(dir.path().to_path_buf());
        assert!(!reloaded.is_tray_enabled());
        let inner = reloaded.inner.lock().unwrap();
        assert!(inner.autostart_enabled);
        assert!(!inner.notifications_enabled);
        assert!(inner.onboarding_completed);
    }

    #[test]
    fn older_preference_files_without_onboarding_flag_stay_uncompleted() {
        let dir = tempfile::tempdir().unwrap();
        let legacy =
            r#"{"tray_enabled":false,"autostart_enabled":false,"notifications_enabled":true}"#;
        fs::write(dir.path().join(DESKTOP_PREFERENCES_FILE), legacy).unwrap();
        let state = DesktopPreferencesState::load_or_default(dir.path().to_path_buf());
        assert!(!state.is_tray_enabled());
        assert!(!state.inner.lock().unwrap().onboarding_completed);
    }
}
