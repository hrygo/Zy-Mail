//! Thin Tauri IPC command adapters for the standalone desktop surface
//! (`coremail-standalone`).
//!
//! Command names, argument names and response payloads are a stable contract
//! shared with `capabilities/default.json`, `build.rs` and the WebUI. This module
//! only parses/forwards parameters; lifecycle state lives in `state_machine.rs`,
//! Sidecar process supervision in `sidecar.rs`, WebUI navigation/capability in
//! `webui_navigation.rs`, native login flows in `auth_flow.rs`, preferences in
//! `desktop_preferences.rs` and diagnostics export in `diagnostics.rs`.

use crate::auth_flow::{CompleteNativeLoginPayload, HarvestNativeLoginPayload};
use crate::auth_webview::InteractiveAuthGate;
use crate::cli_installer;
use crate::cli_migration::{MigrationOutcome, OsLegacyServiceController, TakeoverDecision};
use crate::desktop_integration::{self, DesktopIntegrationStatus};
use crate::desktop_preferences::{
    BadgeMode, DesktopPreferences, DesktopPreferencesState, NotificationPrivacyMode,
};
use crate::keychain::OsKeyringBackend;
use crate::sidecar::resolve_bundled_sidecar_paths;
use crate::state_machine::{DesktopPhase, DesktopRuntimeManager, DesktopRuntimeSnapshot};
use serde::{Deserialize, Serialize};
use std::path::{Component, Path, PathBuf};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_autostart::ManagerExt;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyTakeoverResponse {
    pub outcome: MigrationOutcome,
    pub runtime: DesktopRuntimeSnapshot,
}

#[tauri::command]
pub fn get_desktop_runtime_status(
    runtime: State<'_, DesktopRuntimeManager>,
) -> Result<DesktopRuntimeSnapshot, String> {
    runtime.snapshot().map_err(|e| e.to_string())
}

/// Read the latest non-secret App integration receipt. The startup task writes
/// this after converging the CLI wrapper, host Skills and DSH bindings; an
/// absent or stale-version receipt is reported as `null` while that task runs.
#[tauri::command]
pub fn get_desktop_integration_status(
    app: AppHandle,
    runtime: State<'_, DesktopRuntimeManager>,
) -> Result<Option<DesktopIntegrationStatus>, String> {
    let snapshot = runtime.snapshot().map_err(|error| error.to_string())?;
    let path = PathBuf::from(snapshot.data_dir).join(desktop_integration::DESKTOP_INTEGRATION_FILE);
    desktop_integration::read_status_file(&path, &app.package_info().version.to_string())
}

/// Re-run the same silent convergence used at App startup. This never forces an
/// unknown CLI replacement or steals a busy DSH profile lock; it only retries
/// the safe, idempotent projections and returns the new visible status.
#[tauri::command]
pub async fn retry_desktop_integration(
    app: AppHandle,
    runtime: State<'_, DesktopRuntimeManager>,
) -> Result<DesktopIntegrationStatus, String> {
    let data_dir = {
        let snapshot = runtime.snapshot().map_err(|error| error.to_string())?;
        PathBuf::from(snapshot.data_dir)
    };
    Ok(desktop_integration::converge_startup_integration(&app, &data_dir).await)
}

/// Public-default first-install onboarding: persist the validated Webmail URL
/// and email as policies/product-profile.json so the sidecar's session import
/// does not fail with PROFILE_UNAVAILABLE. Existing profiles are never
/// overwritten and invalid input fails closed.
#[tauri::command]
pub fn save_public_product_profile(
    webmail_url: String,
    email: String,
    runtime: State<'_, DesktopRuntimeManager>,
) -> Result<crate::onboarding::PublicProfileOnboardingResult, String> {
    let snapshot = runtime.snapshot().map_err(|error| error.to_string())?;
    crate::onboarding::ensure_public_product_profile(
        std::path::Path::new(&snapshot.data_dir),
        &webmail_url,
        &email,
    )
}

#[tauri::command]
pub fn enter_desktop_webui(
    app: AppHandle,
    runtime: State<'_, DesktopRuntimeManager>,
) -> Result<bool, String> {
    Ok(crate::webui_navigation::navigate_main_to_webui(
        &app,
        runtime.inner(),
    ))
}

#[tauri::command]
pub async fn confirm_legacy_cli_takeover(
    app: AppHandle,
    confirm: bool,
    runtime: State<'_, DesktopRuntimeManager>,
) -> Result<LegacyTakeoverResponse, String> {
    confirm_legacy_cli_takeover_flow(&app, confirm, runtime.inner()).await
}

/// Runs an explicit legacy takeover: apply the migration, optionally auto-resume
/// the saved profile, and navigate once the runtime is ready for the WebUI.
async fn confirm_legacy_cli_takeover_flow(
    app: &AppHandle,
    confirm: bool,
    runtime: &DesktopRuntimeManager,
) -> Result<LegacyTakeoverResponse, String> {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    let legacy_ctrl = OsLegacyServiceController::new(home);
    let keyring = OsKeyringBackend::default();
    let decision = if confirm {
        TakeoverDecision::ConfirmStopAndTakeover
    } else {
        TakeoverDecision::CancelAndExit
    };

    let (outcome, mut snapshot) = runtime
        .confirm_legacy_takeover(decision, &legacy_ctrl, &keyring)
        .await
        .map_err(|e| e.to_string())?;

    if snapshot.phase == DesktopPhase::NeedsLogin {
        let resource_dir = app.path().resource_dir().ok();
        if let Ok(assets) = resolve_bundled_sidecar_paths(resource_dir.as_deref()) {
            if let Ok(Some(resumed)) = runtime
                .try_auto_resume_saved_profile(
                    assets.node_binary,
                    assets.entry_script,
                    assets.bundled_ca_pem,
                )
                .await
            {
                snapshot = resumed;
            }
        }
    }
    if snapshot.phase.is_webui_ready() {
        crate::webui_navigation::navigate_main_to_webui(app, runtime);
    }

    Ok(LegacyTakeoverResponse {
        outcome,
        runtime: snapshot,
    })
}

#[tauri::command]
pub fn get_desktop_preferences(
    state: State<'_, DesktopPreferencesState>,
) -> Result<DesktopPreferences, String> {
    state
        .inner
        .lock()
        .map(|guard| guard.clone())
        .map_err(|_| "desktop preferences lock poisoned".to_string())
}

#[tauri::command]
pub fn set_tray_enabled(
    enabled: bool,
    state: State<'_, DesktopPreferencesState>,
) -> Result<DesktopPreferences, String> {
    let mut guard = state
        .inner
        .lock()
        .map_err(|_| "desktop preferences lock poisoned".to_string())?;
    guard.tray_enabled = enabled;
    let updated = guard.clone();
    drop(guard);
    state.persist(&updated);
    Ok(updated)
}

#[tauri::command]
pub fn set_autostart_enabled(
    app: AppHandle,
    enabled: bool,
    state: State<'_, DesktopPreferencesState>,
) -> Result<DesktopPreferences, String> {
    let autolaunch = app.autolaunch();
    if enabled {
        autolaunch.enable().map_err(|e| e.to_string())?;
    } else {
        autolaunch.disable().map_err(|e| e.to_string())?;
    }

    let mut guard = state
        .inner
        .lock()
        .map_err(|_| "desktop preferences lock poisoned".to_string())?;
    guard.autostart_enabled = enabled;
    let updated = guard.clone();
    drop(guard);
    state.persist(&updated);
    Ok(updated)
}

#[tauri::command]
pub fn set_notifications_enabled(
    enabled: bool,
    state: State<'_, DesktopPreferencesState>,
) -> Result<DesktopPreferences, String> {
    let mut guard = state
        .inner
        .lock()
        .map_err(|_| "desktop preferences lock poisoned".to_string())?;
    guard.notifications_enabled = enabled;
    let updated = guard.clone();
    drop(guard);
    state.persist(&updated);
    Ok(updated)
}

#[tauri::command]
pub fn set_onboarding_completed(
    enabled: bool,
    state: State<'_, DesktopPreferencesState>,
) -> Result<DesktopPreferences, String> {
    let mut guard = state
        .inner
        .lock()
        .map_err(|_| "desktop preferences lock poisoned".to_string())?;
    guard.onboarding_completed = enabled;
    let updated = guard.clone();
    drop(guard);
    state.persist(&updated);
    Ok(updated)
}

#[tauri::command]
pub fn set_badge_mode(
    mode: BadgeMode,
    state: State<'_, DesktopPreferencesState>,
) -> Result<DesktopPreferences, String> {
    let mut guard = state
        .inner
        .lock()
        .map_err(|_| "desktop preferences lock poisoned".to_string())?;
    guard.badge_mode = mode;
    let updated = guard.clone();
    drop(guard);
    state.persist(&updated);
    Ok(updated)
}

#[tauri::command]
pub fn set_notification_privacy_mode(
    mode: NotificationPrivacyMode,
    state: State<'_, DesktopPreferencesState>,
) -> Result<DesktopPreferences, String> {
    let mut guard = state
        .inner
        .lock()
        .map_err(|_| "desktop preferences lock poisoned".to_string())?;
    guard.notification_privacy_mode = mode;
    let updated = guard.clone();
    drop(guard);
    state.persist(&updated);
    Ok(updated)
}

#[tauri::command]
pub fn set_dnd_until(
    epoch_ms: Option<u64>,
    state: State<'_, DesktopPreferencesState>,
) -> Result<DesktopPreferences, String> {
    let mut guard = state
        .inner
        .lock()
        .map_err(|_| "desktop preferences lock poisoned".to_string())?;
    guard.dnd_until_epoch_ms = epoch_ms.filter(|value| *value != 0);
    let updated = guard.clone();
    drop(guard);
    state.persist(&updated);
    Ok(updated)
}

fn compute_badge_count(
    mode: BadgeMode,
    unread_priority: u32,
    unread_total: u32,
    awaiting_approvals: u32,
) -> Option<u32> {
    let count = match mode {
        BadgeMode::Off => return None,
        BadgeMode::PriorityAndApprovals => unread_priority.saturating_add(awaiting_approvals),
        BadgeMode::AllUnread => unread_total.saturating_add(awaiting_approvals),
    };
    (count > 0).then_some(count.min(9_999))
}

/// Derive the visible badge count without letting stale or malformed counts
/// overflow or expose a zero badge. Platform rendering is added by P2.
#[tauri::command]
pub fn sync_desktop_badge(
    unread_priority: u32,
    unread_total: u32,
    awaiting_approvals: u32,
    state: State<'_, DesktopPreferencesState>,
) -> Result<Option<u32>, String> {
    let mode = state
        .inner
        .lock()
        .map(|guard| guard.badge_mode)
        .map_err(|_| "desktop preferences lock poisoned".to_string())?;
    Ok(compute_badge_count(
        mode,
        unread_priority,
        unread_total,
        awaiting_approvals,
    ))
}

fn validate_notification_keys(keys: &[String]) -> Result<(), String> {
    if keys.len() > 64 {
        return Err("INVALID_NOTIFICATION_KEY".to_string());
    }
    for key in keys {
        let valid_length = (1..=128).contains(&key.len());
        let valid_chars = key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'));
        if !valid_length || !valid_chars {
            return Err("INVALID_NOTIFICATION_KEY".to_string());
        }
    }
    Ok(())
}

/// Validate notification identifiers before any OS center receives them. P1
/// validates the complete batch and is intentionally a no-op; P2 binds this
/// command to the native notification engine.
#[tauri::command]
pub fn dismiss_native_notifications(keys: Vec<String>) -> Result<usize, String> {
    validate_notification_keys(&keys)?;
    Ok(0)
}

fn has_parent_directory_component(path: &Path) -> bool {
    path.components()
        .any(|component| matches!(component, Component::ParentDir))
}

fn validate_path_within_dir(target: &Path, downloads: &Path) -> Result<PathBuf, String> {
    if has_parent_directory_component(target) || has_parent_directory_component(downloads) {
        return Err("DOWNLOAD_PATH_OUT_OF_BOUNDS".to_string());
    }

    let canonical_downloads =
        std::fs::canonicalize(downloads).map_err(|_| "DOWNLOADS_DIR_UNAVAILABLE".to_string())?;
    let canonical_target =
        std::fs::canonicalize(target).map_err(|_| "DOWNLOADED_FILE_NOT_FOUND".to_string())?;
    if canonical_target == canonical_downloads
        || !canonical_target.starts_with(&canonical_downloads)
        || !canonical_target.is_file()
    {
        return Err("DOWNLOAD_PATH_OUT_OF_BOUNDS".to_string());
    }

    Ok(canonical_target)
}

/// Reveal only a real file inside the current user's Downloads directory. Both
/// sides are canonicalized so a symlink cannot escape the approved root.
#[tauri::command]
pub fn reveal_downloaded_file(app: AppHandle, path: String) -> Result<(), String> {
    let downloads = app
        .path()
        .download_dir()
        .map_err(|_| "DOWNLOADS_DIR_UNAVAILABLE".to_string())?;
    let target = validate_path_within_dir(Path::new(&path), &downloads)?;
    tauri_plugin_opener::reveal_item_in_dir(&target).map_err(|_| "REVEAL_DOWNLOAD_FAILED".into())
}

#[tauri::command]
pub fn export_sanitized_diagnostics() -> Result<String, String> {
    crate::diagnostics::export_sanitized_diagnostics()
}

#[tauri::command]
pub fn open_coremail_login_webview(
    app: AppHandle,
    coremail_url: String,
    account_email: Option<String>,
    runtime: State<'_, DesktopRuntimeManager>,
    auth_gate: State<'_, InteractiveAuthGate>,
) -> Result<(), String> {
    crate::auth_flow::open_coremail_login_webview(
        app,
        coremail_url,
        account_email,
        runtime.inner(),
        auth_gate.inner(),
    )
}

#[tauri::command]
pub async fn complete_native_login(
    app: AppHandle,
    payload: CompleteNativeLoginPayload,
    runtime: State<'_, DesktopRuntimeManager>,
    auth_gate: State<'_, InteractiveAuthGate>,
) -> Result<DesktopRuntimeSnapshot, String> {
    crate::auth_flow::complete_native_login(app, payload, runtime.inner(), auth_gate.inner()).await
}

#[tauri::command]
pub async fn harvest_native_login_from_auth_window(
    app: AppHandle,
    payload: HarvestNativeLoginPayload,
    runtime: State<'_, DesktopRuntimeManager>,
    auth_gate: State<'_, InteractiveAuthGate>,
) -> Result<DesktopRuntimeSnapshot, String> {
    crate::auth_flow::harvest_native_login_from_auth_window(
        app,
        payload,
        runtime.inner(),
        auth_gate.inner(),
    )
    .await
}

fn cli_wrapper_context(
    app: &AppHandle,
    runtime: &DesktopRuntimeManager,
) -> Result<cli_installer::CliInstallContext, String> {
    let snapshot = runtime.snapshot().map_err(|error| error.to_string())?;
    let data_dir = std::path::PathBuf::from(snapshot.data_dir);
    let resource_dir = app.path().resource_dir().ok();
    let assets = resolve_bundled_sidecar_paths(resource_dir.as_deref())
        .map_err(|error| error.to_string())?;
    let executable =
        std::env::current_exe().unwrap_or_else(|_| std::path::PathBuf::from("zy-mail"));
    Ok(cli_installer::CliInstallContext::new(
        &app.package_info().version.to_string(),
        &data_dir,
        assets.node_binary,
        assets.entry_script,
        executable,
    ))
}

fn ensure_cli_path_for_current_user(
    context: &cli_installer::CliInstallContext,
) -> Result<(), String> {
    let Some(home) = cli_installer::home_directory() else {
        return Ok(());
    };
    let shell = std::env::var("SHELL").ok();
    cli_installer::ensure_cli_path(context, &home, shell.as_deref())
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// Report the app-embedded zy-mail CLI wrapper state. Read-only: never writes
/// to the user's PATH or replaces an existing independent CLI.
#[tauri::command]
pub fn get_cli_wrapper_status(
    app: AppHandle,
    runtime: State<'_, DesktopRuntimeManager>,
) -> Result<cli_installer::CliWrapperStatus, String> {
    let context = cli_wrapper_context(&app, runtime.inner())?;
    Ok(cli_installer::inspect_cli_wrapper(&context))
}

/// Install the app-owned zy-mail wrapper after a user confirmation. When an
/// independent zy-mail already exists, fail with CLI_WRAPPER_CONFLICT unless
/// the caller explicitly passes force=true after showing the user that choice.
#[tauri::command]
pub fn install_cli_wrapper(
    app: AppHandle,
    runtime: State<'_, DesktopRuntimeManager>,
    force: Option<bool>,
) -> Result<cli_installer::CliWrapperStatus, String> {
    install_cli_wrapper_with(&app, runtime.inner(), force.unwrap_or(false))
}

fn install_cli_wrapper_with(
    app: &AppHandle,
    runtime: &DesktopRuntimeManager,
    force: bool,
) -> Result<cli_installer::CliWrapperStatus, String> {
    let context = cli_wrapper_context(app, runtime)?;
    let status = cli_installer::install_cli_wrapper(&context, force).map_err(|e| e.to_string())?;
    if let Err(error) = ensure_cli_path_for_current_user(&context) {
        tracing::warn!(error = %error, "failed to add the zy-mail wrapper directory to the user PATH");
    }
    Ok(status)
}

/// Renew the app-owned wrapper after an app upgrade or move. External CLI
/// installs are still refused.
#[tauri::command]
pub fn renew_cli_wrapper(
    app: AppHandle,
    runtime: State<'_, DesktopRuntimeManager>,
) -> Result<cli_installer::CliWrapperStatus, String> {
    let context = cli_wrapper_context(&app, runtime.inner())?;
    let status = cli_installer::renew_cli_wrapper(&context).map_err(|e| e.to_string())?;
    if let Err(error) = ensure_cli_path_for_current_user(&context) {
        tracing::warn!(error = %error, "failed to add the zy-mail wrapper directory to the user PATH");
    }
    Ok(status)
}

/// Remove only the app-owned wrapper and metadata. Refuses to touch a zy-mail
/// entry that the desktop app did not create.
#[tauri::command]
pub fn uninstall_cli_wrapper(
    app: AppHandle,
    runtime: State<'_, DesktopRuntimeManager>,
) -> Result<cli_installer::CliWrapperStatus, String> {
    let context = cli_wrapper_context(&app, runtime.inner())?;
    cli_installer::uninstall_cli_wrapper(&context).map_err(|e| e.to_string())
}

/// Explicit native menu/tray action. A menu click is user intent, so this
/// install path is allowed, but it never forces past an independent install.
pub fn install_cli_wrapper_from_menu(
    app: &AppHandle,
) -> Result<cli_installer::CliWrapperStatus, String> {
    let runtime = app.state::<DesktopRuntimeManager>();
    install_cli_wrapper_with(app, runtime.inner(), false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dismiss_native_notifications_rejects_unsafe_keys() {
        assert_eq!(
            dismiss_native_notifications(vec!["contains space".to_string()]),
            Err("INVALID_NOTIFICATION_KEY".to_string())
        );
        assert_eq!(
            dismiss_native_notifications(vec!["../escape".to_string()]),
            Err("INVALID_NOTIFICATION_KEY".to_string())
        );
        assert_eq!(
            dismiss_native_notifications(vec!["x".repeat(129)]),
            Err("INVALID_NOTIFICATION_KEY".to_string())
        );
        assert_eq!(
            dismiss_native_notifications((0..65).map(|i| format!("k{i}")).collect()),
            Err("INVALID_NOTIFICATION_KEY".to_string())
        );
    }

    #[test]
    fn dismiss_native_notifications_accepts_safe_keys() {
        assert_eq!(
            dismiss_native_notifications(vec!["thread.A-1_ok".to_string()]),
            Ok(0)
        );
    }

    #[test]
    fn validate_path_within_dir_rejects_outside_and_parent_traversal() {
        let root = tempfile::tempdir().unwrap();
        let downloads = root.path().join("Downloads");
        let outside = root.path().join("outside.txt");
        std::fs::create_dir_all(&downloads).unwrap();
        std::fs::write(&outside, "outside").unwrap();

        assert_eq!(
            validate_path_within_dir(&outside, &downloads),
            Err("DOWNLOAD_PATH_OUT_OF_BOUNDS".to_string())
        );

        let inside = downloads.join("report.pdf");
        std::fs::write(&inside, "download").unwrap();
        let traversal = downloads.join("nested").join("..").join("report.pdf");
        assert_eq!(
            validate_path_within_dir(&traversal, &downloads),
            Err("DOWNLOAD_PATH_OUT_OF_BOUNDS".to_string())
        );
    }

    #[test]
    fn validate_path_within_dir_allows_a_real_file_in_downloads() {
        let root = tempfile::tempdir().unwrap();
        let downloads = root.path().join("Downloads");
        let file = downloads.join("report.pdf");
        std::fs::create_dir_all(&downloads).unwrap();
        std::fs::write(&file, "download").unwrap();

        assert_eq!(
            validate_path_within_dir(&file, &downloads).unwrap(),
            std::fs::canonicalize(&file).unwrap()
        );
    }

    #[test]
    fn compute_badge_count_obeys_mode_floor_and_cap() {
        assert_eq!(compute_badge_count(BadgeMode::Off, 9, 99, 10), None);
        assert_eq!(
            compute_badge_count(BadgeMode::PriorityAndApprovals, 3, 40, 2),
            Some(5)
        );
        assert_eq!(
            compute_badge_count(BadgeMode::AllUnread, 3, 40, 2),
            Some(42)
        );
        assert_eq!(
            compute_badge_count(BadgeMode::PriorityAndApprovals, 0, 40, 0),
            None
        );
        assert_eq!(
            compute_badge_count(BadgeMode::AllUnread, 0, u32::MAX, 1),
            Some(9_999)
        );
    }
}
