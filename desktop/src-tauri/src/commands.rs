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
    AppearanceMode, BadgeMode, DesktopPreferences, DesktopPreferencesState, NotificationPrivacyMode,
};
use crate::keychain::OsKeyringBackend;
use crate::sidecar::resolve_bundled_sidecar_paths;
use crate::state_machine::{DesktopPhase, DesktopRuntimeManager, DesktopRuntimeSnapshot};
use crate::tray::DesktopCounters;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_autostart::ManagerExt;

const MAX_DROPPED_FILES_PER_BATCH: usize = 20;
const MAX_DROPPED_FILE_BYTES: u64 = 30 * 1024 * 1024;
const DROPPED_BATCH_TTL: Duration = Duration::from_secs(60);
const MAX_ALLOWED_PREVIEW_PATHS: usize = 256;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DroppedFileMeta {
    pub name: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DroppedAttachmentPayload {
    pub name: String,
    pub mime_type: String,
    pub base64_data: String,
    pub local_path: String,
}

struct DroppedBatch {
    created_at: Instant,
    files: Vec<PathBuf>,
}

/// Ephemeral registry for OS drag-drop attachment batches and Quick Look paths.
/// Only canonical regular files handed over by the OS window drag event enter
/// this map; page JavaScript never supplies arbitrary paths to read back.
#[derive(Default)]
pub struct DroppedFilesState {
    inner: Mutex<DroppedFilesInner>,
}

#[derive(Default)]
struct DroppedFilesInner {
    batches: HashMap<String, DroppedBatch>,
    allowed_preview_paths: HashSet<PathBuf>,
}

impl DroppedFilesState {
    pub fn register_drop(&self, paths: &[PathBuf]) -> Option<(String, Vec<DroppedFileMeta>)> {
        let now = Instant::now();
        let mut accepted = Vec::new();
        let mut metas = Vec::new();
        for raw in paths.iter().take(MAX_DROPPED_FILES_PER_BATCH) {
            let Ok(canonical) = std::fs::canonicalize(raw) else {
                continue;
            };
            let Ok(meta) = std::fs::metadata(&canonical) else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let name = canonical
                .file_name()
                .map(|v| v.to_string_lossy().into_owned())
                .unwrap_or_else(|| "attachment".to_string());
            metas.push(DroppedFileMeta {
                name,
                size: meta.len(),
            });
            accepted.push(canonical);
        }
        if accepted.is_empty() {
            return None;
        }
        let mut token_bytes = [0u8; 16];
        let _ = getrandom::getrandom(&mut token_bytes);
        let token = token_bytes
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .batches
            .retain(|_, batch| now.duration_since(batch.created_at) < DROPPED_BATCH_TTL);
        for path in &accepted {
            if guard.allowed_preview_paths.len() >= MAX_ALLOWED_PREVIEW_PATHS {
                if let Some(first) = guard.allowed_preview_paths.iter().next().cloned() {
                    guard.allowed_preview_paths.remove(&first);
                }
            }
            guard.allowed_preview_paths.insert(path.clone());
        }
        guard.batches.insert(
            token.clone(),
            DroppedBatch {
                created_at: now,
                files: accepted,
            },
        );
        Some((token, metas))
    }

    pub fn is_allowed_preview_path(&self, canonical: &Path) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .allowed_preview_paths
            .contains(canonical)
    }

    pub fn read_file(&self, token: &str, index: usize) -> Result<DroppedAttachmentPayload, String> {
        let now = Instant::now();
        let target = {
            let mut guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard
                .batches
                .retain(|_, batch| now.duration_since(batch.created_at) < DROPPED_BATCH_TTL);
            let batch = guard
                .batches
                .get(token)
                .ok_or_else(|| "DROPPED_BATCH_EXPIRED".to_string())?;
            batch
                .files
                .get(index)
                .cloned()
                .ok_or_else(|| "DROPPED_FILE_INDEX_OUT_OF_RANGE".to_string())?
        };
        let meta = std::fs::metadata(&target).map_err(|_| "DROPPED_FILE_UNAVAILABLE".to_string())?;
        if !meta.is_file() {
            return Err("DROPPED_FILE_NOT_REGULAR".to_string());
        }
        if meta.len() > MAX_DROPPED_FILE_BYTES {
            return Err("DROPPED_FILE_TOO_LARGE".to_string());
        }
        let bytes = std::fs::read(&target).map_err(|_| "DROPPED_FILE_READ_FAILED".to_string())?;
        let name = target
            .file_name()
            .map(|v| v.to_string_lossy().into_owned())
            .unwrap_or_else(|| "attachment".to_string());
        let mime_type = guess_mime_from_name(&name).to_string();
        Ok(DroppedAttachmentPayload {
            name,
            mime_type,
            base64_data: base64::engine::general_purpose::STANDARD.encode(bytes),
            local_path: target.to_string_lossy().into_owned(),
        })
    }
}

fn guess_mime_from_name(name: &str) -> &'static str {
    let ext = Path::new(name)
        .extension()
        .and_then(|v| v.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("pdf") => "application/pdf",
        Some("txt" | "md" | "log" | "csv") => "text/plain",
        Some("json") => "application/json",
        Some("doc") => "application/msword",
        Some("docx") => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        Some("xls") => "application/vnd.ms-excel",
        Some("xlsx") => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        Some("ppt") => "application/vnd.ms-powerpoint",
        Some("pptx") => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        Some("zip") => "application/zip",
        _ => "application/octet-stream",
    }
}

fn validate_quick_look_path(
    target: &Path,
    allowed_roots: &[PathBuf],
    dropped: &DroppedFilesState,
) -> Result<PathBuf, String> {
    if has_parent_directory_component(target) {
        return Err("QUICK_LOOK_PATH_OUT_OF_BOUNDS".to_string());
    }
    let canonical_target =
        std::fs::canonicalize(target).map_err(|_| "QUICK_LOOK_FILE_NOT_FOUND".to_string())?;
    if !canonical_target.is_file() {
        return Err("QUICK_LOOK_PATH_OUT_OF_BOUNDS".to_string());
    }
    if dropped.is_allowed_preview_path(&canonical_target) {
        return Ok(canonical_target);
    }
    for root in allowed_roots {
        if let Ok(canonical_root) = std::fs::canonicalize(root) {
            if canonical_target != canonical_root && canonical_target.starts_with(&canonical_root) {
                return Ok(canonical_target);
            }
        }
    }
    Err("QUICK_LOOK_PATH_OUT_OF_BOUNDS".to_string())
}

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
    let status = desktop_integration::converge_startup_integration(&app, &data_dir).await;
    crate::tray::refresh_system_tray(&app);
    Ok(status)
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
pub fn set_auto_update_enabled(
    app: AppHandle,
    enabled: bool,
    state: State<'_, DesktopPreferencesState>,
    updater: State<'_, crate::desktop_updater::DesktopUpdaterState>,
) -> Result<DesktopPreferences, String> {
    let (was_enabled, updated) = {
        let mut guard = state
            .inner
            .lock()
            .map_err(|_| "desktop preferences lock poisoned".to_string())?;
        let prev = guard.auto_update_enabled;
        guard.auto_update_enabled = enabled;
        (prev, guard.clone())
    };
    state.persist(&updated);
    let snap = updater.update_auto_flag(enabled);
    use tauri::Emitter;
    let _ = app.emit_to(
        "main",
        crate::desktop_updater::DESKTOP_UPDATE_EVENT,
        snap,
    );
    if !was_enabled && enabled {
        crate::desktop_updater::spawn_background_check(&app);
    }
    Ok(updated)
}

#[tauri::command]
pub fn get_desktop_update_status(
    state: State<'_, DesktopPreferencesState>,
    updater: State<'_, crate::desktop_updater::DesktopUpdaterState>,
) -> crate::desktop_updater::DesktopUpdateSnapshot {
    updater.snapshot(state.is_auto_update_enabled())
}

#[tauri::command]
pub async fn check_desktop_update(
    app: AppHandle,
    download_now: Option<bool>,
) -> crate::desktop_updater::DesktopUpdateSnapshot {
    let auto_override = if download_now == Some(true) {
        Some(true)
    } else {
        None
    };
    crate::desktop_updater::run_check_and_stage(&app, true, auto_override).await
}

#[tauri::command]
pub async fn restart_to_apply_desktop_update(app: AppHandle) -> Result<(), String> {
    crate::desktop_updater::prepare_restart_to_apply(app).await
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
    app: AppHandle,
    mode: BadgeMode,
    state: State<'_, DesktopPreferencesState>,
    counters: State<'_, crate::tray::DesktopCountersState>,
) -> Result<DesktopPreferences, String> {
    let mut guard = state
        .inner
        .lock()
        .map_err(|_| "desktop preferences lock poisoned".to_string())?;
    guard.badge_mode = mode;
    let updated = guard.clone();
    drop(guard);
    state.persist(&updated);
    apply_desktop_badge(&app, &state, counters.snapshot())?;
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
pub fn set_appearance_mode(
    app: AppHandle,
    mode: AppearanceMode,
    state: State<'_, DesktopPreferencesState>,
) -> Result<DesktopPreferences, String> {
    let mut guard = state
        .inner
        .lock()
        .map_err(|_| "desktop preferences lock poisoned".to_string())?;
    guard.appearance_mode = mode;
    let updated = guard.clone();
    drop(guard);
    state.persist(&updated);
    if let Some(window) = app.get_webview_window("main") {
        crate::window_state::apply_appearance_mode(&window, mode);
    }
    Ok(updated)
}

#[tauri::command]
pub fn set_dnd_until(
    app: AppHandle,
    epoch_ms: Option<u64>,
    state: State<'_, DesktopPreferencesState>,
    counters: State<'_, crate::tray::DesktopCountersState>,
) -> Result<DesktopPreferences, String> {
    state.set_dnd_until_epoch_ms(epoch_ms);
    let updated = state
        .inner
        .lock()
        .map_err(|_| "desktop preferences lock poisoned".to_string())?
        .clone();
    apply_desktop_badge(&app, &state, counters.snapshot())?;
    crate::tray::refresh_system_tray(&app);
    Ok(updated)
}

/// Compute and render the effective badge from the latest bounded counters.
/// Shared by WebUI syncs, tray DND toggles and background event updates.
pub fn apply_desktop_badge(
    app: &AppHandle,
    state: &DesktopPreferencesState,
    counters: DesktopCounters,
) -> Result<Option<u32>, String> {
    let (mode, dnd_until_epoch_ms) = state
        .inner
        .lock()
        .map(|guard| (guard.badge_mode, guard.dnd_until_epoch_ms))
        .map_err(|_| "desktop preferences lock poisoned".to_string())?;
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or_default();
    let dnd_active = dnd_until_epoch_ms.is_some_and(|until| until > now_ms);
    let count = crate::badge::compute_effective_badge(
        mode,
        dnd_active,
        counters.unread_priority,
        counters.unread_total,
        counters.awaiting_approvals,
    );
    crate::badge::apply_badge(app, count);
    Ok(count)
}

/// Derive the visible badge count without letting stale or malformed counts
/// overflow or expose a zero badge, then hand it to the native renderer.
#[tauri::command]
pub fn sync_desktop_badge(
    app: AppHandle,
    unread_priority: u32,
    unread_total: u32,
    awaiting_approvals: u32,
    state: State<'_, DesktopPreferencesState>,
    counters: State<'_, crate::tray::DesktopCountersState>,
) -> Result<Option<u32>, String> {
    let latest = counters.update(unread_priority, unread_total, awaiting_approvals);
    let count = apply_desktop_badge(&app, &state, latest)?;
    crate::tray::refresh_system_tray(&app);
    Ok(count)
}

/// Validate a bounded batch of notification identifiers, then remove the
/// corresponding entries from the OS notification center.
#[tauri::command]
pub async fn dismiss_native_notifications(
    app: AppHandle,
    keys: Vec<String>,
    engine: State<'_, crate::notifications::NotificationEngineState>,
) -> Result<usize, String> {
    crate::notifications::validate_dismiss_keys(&keys)?;
    Ok(engine.dismiss(&app, &keys).await)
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
pub fn read_dropped_attachment(
    token: String,
    index: usize,
    dropped: State<'_, DroppedFilesState>,
) -> Result<DroppedAttachmentPayload, String> {
    dropped.read_file(&token, index)
}

fn quick_look_data_roots(data_dir: &Path) -> Vec<PathBuf> {
    vec![
        data_dir.join("data").join("attachments"),
        data_dir.join("data").join("downloads"),
        data_dir.join("attachments"),
        data_dir.join("compose-attachments"),
    ]
}

#[tauri::command]
pub fn quick_look_file(
    app: AppHandle,
    path: String,
    runtime: State<'_, DesktopRuntimeManager>,
    dropped: State<'_, DroppedFilesState>,
) -> Result<(), String> {
    let mut allowed_roots = Vec::new();
    if let Ok(downloads) = app.path().download_dir() {
        allowed_roots.push(downloads);
    }
    if let Ok(snapshot) = runtime.snapshot() {
        let data_dir = PathBuf::from(snapshot.data_dir);
        allowed_roots.extend(quick_look_data_roots(&data_dir));
    }
    let canonical = validate_quick_look_path(Path::new(&path), &allowed_roots, dropped.inner())?;
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("/usr/bin/qlmanage")
            .arg("-p")
            .arg(&canonical)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|_| "QUICK_LOOK_FAILED".to_string())?;
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        tauri_plugin_opener::open_path(&canonical, None::<&str>)
            .map_err(|_| "QUICK_LOOK_FAILED".to_string())
    }
}

/// Resolve the official HTTPS install page for a known AI Agent provider.
/// Only the 5 allowlisted provider IDs are accepted; arbitrary URLs are rejected.
pub fn resolve_agent_install_page_url(provider_id: &str) -> Result<&'static str, String> {
    match provider_id {
        "workbuddy" => Ok("https://www.workbuddy.ai/download"),
        "codex" => Ok("https://developers.openai.com/codex"),
        "claude" => Ok("https://docs.anthropic.com/en/docs/claude-code/overview"),
        "antigravity" => Ok("https://antigravity.google/download"),
        "opencode" => Ok("https://opencode.ai"),
        _ => Err("UNKNOWN_AGENT_PROVIDER".to_string()),
    }
}

/// Open an allowlisted AI Agent official install page in the system browser.
#[tauri::command]
pub fn open_agent_install_page(_app: AppHandle, provider_id: String) -> Result<(), String> {
    let url = resolve_agent_install_page_url(&provider_id)?;
    tauri_plugin_opener::open_url(url, None::<&str>)
        .map_err(|_| "OPEN_AGENT_INSTALL_PAGE_FAILED".to_string())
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
            crate::notifications::validate_dismiss_keys(&["contains space".to_string()]),
            Err("INVALID_NOTIFICATION_KEY".to_string())
        );
        assert_eq!(
            crate::notifications::validate_dismiss_keys(&["../escape".to_string()]),
            Err("INVALID_NOTIFICATION_KEY".to_string())
        );
        assert_eq!(
            crate::notifications::validate_dismiss_keys(&["x".repeat(129)]),
            Err("INVALID_NOTIFICATION_KEY".to_string())
        );
        assert_eq!(
            crate::notifications::validate_dismiss_keys(
                &(0..65).map(|i| format!("k{i}")).collect::<Vec<_>>()
            ),
            Err("INVALID_NOTIFICATION_KEY".to_string())
        );
    }

    #[test]
    fn dismiss_native_notifications_accepts_safe_keys() {
        assert_eq!(
            crate::notifications::validate_dismiss_keys(&["thread.A-1_ok".to_string()]),
            Ok(())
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
    fn dropped_files_state_tracks_batch_reads_and_rejects_bad_index_or_token() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("brief.txt");
        std::fs::write(&file, "hello").unwrap();

        let state = DroppedFilesState::default();
        let (token, metas) = state.register_drop(std::slice::from_ref(&file)).expect("drop registered");
        assert_eq!(metas.len(), 1);
        assert_eq!(metas[0].name, "brief.txt");
        assert_eq!(metas[0].size, 5);

        let payload = state.read_file(&token, 0).expect("read dropped file");
        assert_eq!(payload.name, "brief.txt");
        assert_eq!(payload.mime_type, "text/plain");
        assert_eq!(payload.base64_data, "aGVsbG8=");

        assert_eq!(state.read_file(&token, 1).unwrap_err(), "DROPPED_FILE_INDEX_OUT_OF_RANGE");
        assert_eq!(state.read_file("missing", 0).unwrap_err(), "DROPPED_BATCH_EXPIRED");
        assert!(state.is_allowed_preview_path(&std::fs::canonicalize(&file).unwrap()));
    }

    #[test]
    fn validate_quick_look_path_rejects_traversal_and_unapproved_paths() {
        let root = tempfile::tempdir().unwrap();
        let downloads = root.path().join("Downloads");
        let outside = root.path().join("secret.txt");
        let inside = downloads.join("doc.pdf");
        std::fs::create_dir_all(&downloads).unwrap();
        std::fs::write(&outside, "secret").unwrap();
        std::fs::write(&inside, "pdf").unwrap();

        let state = DroppedFilesState::default();
        assert_eq!(
            validate_quick_look_path(&outside, std::slice::from_ref(&downloads), &state),
            Err("QUICK_LOOK_PATH_OUT_OF_BOUNDS".to_string())
        );
        let traversal = downloads.join("..").join("secret.txt");
        assert_eq!(
            validate_quick_look_path(&traversal, std::slice::from_ref(&downloads), &state),
            Err("QUICK_LOOK_PATH_OUT_OF_BOUNDS".to_string())
        );
        assert_eq!(
            validate_quick_look_path(&inside, &[downloads], &state).unwrap(),
            std::fs::canonicalize(&inside).unwrap()
        );
    }

    #[test]
    fn quick_look_data_roots_cover_canonical_attachments_and_downloads() {
        let root = tempfile::tempdir().unwrap();
        let attachments_file = root.path().join("data").join("attachments").join("a.pdf");
        let downloads_file = root.path().join("data").join("downloads").join("b.txt");
        let outside_file = root.path().join("outside.txt");
        std::fs::create_dir_all(attachments_file.parent().unwrap()).unwrap();
        std::fs::create_dir_all(downloads_file.parent().unwrap()).unwrap();
        std::fs::write(&attachments_file, "pdf").unwrap();
        std::fs::write(&downloads_file, "txt").unwrap();
        std::fs::write(&outside_file, "secret").unwrap();

        let roots = quick_look_data_roots(root.path());
        let state = DroppedFilesState::default();
        assert_eq!(
            validate_quick_look_path(&attachments_file, &roots, &state).unwrap(),
            std::fs::canonicalize(&attachments_file).unwrap()
        );
        assert_eq!(
            validate_quick_look_path(&downloads_file, &roots, &state).unwrap(),
            std::fs::canonicalize(&downloads_file).unwrap()
        );
        assert_eq!(
            validate_quick_look_path(&outside_file, &roots, &state),
            Err("QUICK_LOOK_PATH_OUT_OF_BOUNDS".to_string())
        );
        let traversal = root.path().join("data").join("attachments").join("..").join("..").join("outside.txt");
        assert_eq!(
            validate_quick_look_path(&traversal, &roots, &state),
            Err("QUICK_LOOK_PATH_OUT_OF_BOUNDS".to_string())
        );
    }

    #[test]
    fn open_agent_install_page_resolves_only_allowlisted_providers() {
        assert_eq!(
            resolve_agent_install_page_url("workbuddy"),
            Ok("https://www.workbuddy.ai/download")
        );
        assert_eq!(
            resolve_agent_install_page_url("codex"),
            Ok("https://developers.openai.com/codex")
        );
        assert_eq!(
            resolve_agent_install_page_url("claude"),
            Ok("https://docs.anthropic.com/en/docs/claude-code/overview")
        );
        assert_eq!(
            resolve_agent_install_page_url("antigravity"),
            Ok("https://antigravity.google/download")
        );
        assert_eq!(
            resolve_agent_install_page_url("opencode"),
            Ok("https://opencode.ai")
        );

        for rejected in [
            "",
            "unknown",
            "WorkBuddy",
            "https://www.workbuddy.ai/download",
            "https://evil.example/install",
            "javascript:alert(1)",
            "file:///etc/passwd",
        ] {
            assert!(
                resolve_agent_install_page_url(rejected).is_err(),
                "{rejected} must be rejected"
            );
        }
    }
}
