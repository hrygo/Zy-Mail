//! Tauri IPC commands exposed ONLY to the standalone desktop surface (`coremail-standalone`).

use crate::auth_webview::{
    extract_sid_from_cookies, extract_sid_from_url, filter_and_format_cookies_for_origin,
    verify_terminal_origin, AuthBrokerError, AuthMode, BrokerAuthRequest, BrokerAuthSuccess,
    CookieEntry, InteractiveAuthGate, DOM_PROBE_SCRIPT, INTERACTIVE_TIMEOUT,
};
use crate::bootstrap::{DesktopPhase, DesktopRuntimeManager, DesktopRuntimeSnapshot};
use crate::cli_installer;
use crate::cli_migration::{MigrationOutcome, OsLegacyServiceController, TakeoverDecision};
use crate::ipc_server::AuthBrokerHandler;
use crate::keychain::OsKeyringBackend;
use crate::sidecar::{resolve_bundled_sidecar_paths, SessionImportRequest};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::ManagerExt;
use url::Url;

pub const AUTH_WINDOW_LABEL: &str = "coremail-auth";
pub const AUTH_STATE_EVENT: &str = "zymail://auth-window-state";
pub const DESKTOP_PREFERENCES_FILE: &str = "desktop-preferences.json";
pub const WEBUI_REMOTE_CAPABILITY_IDENTIFIER: &str = "desktop-webui-origin";

/// Privileged commands the sidecar WebUI may call after the main window has
/// navigated to this process's own loopback origin. Mirrors the app-command
/// subset of `capabilities/default.json`; plugin capabilities stay local-only.
pub const WEBUI_REMOTE_PERMISSIONS: &[&str] = &[
    "core:default",
    "allow-get-desktop-runtime-status",
    "allow-enter-desktop-webui",
    "allow-confirm-legacy-cli-takeover",
    "allow-open-coremail-login-webview",
    "allow-complete-native-login",
    "allow-harvest-native-login-from-auth-window",
    "allow-get-desktop-preferences",
    "allow-set-tray-enabled",
    "allow-set-autostart-enabled",
    "allow-set-notifications-enabled",
    "allow-export-sanitized-diagnostics",
    "allow-get-cli-wrapper-status",
    "allow-install-cli-wrapper",
    "allow-renew-cli-wrapper",
    "allow-uninstall-cli-wrapper",
];

/// Exact loopback origin granted at runtime (if any); the remote capability is
/// never widened to a second origin within one shell process.
static WEBUI_REMOTE_CAPABILITY_ORIGIN: Mutex<Option<String>> = Mutex::new(None);

/// Payload emitted to the `main` WebView as the native login window advances.
/// Credentials (`sid`, cookies, local API token) are deliberately absent: the
/// frontend only needs the lifecycle state and the sanitized runtime snapshot.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AuthWindowStateEvent {
    state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    snapshot: Option<DesktopRuntimeSnapshot>,
}

fn emit_auth_state(app: &AppHandle, payload: AuthWindowStateEvent) {
    let _ = app.emit_to("main", AUTH_STATE_EVENT, payload);
}

/// Tracks the auth window watcher's terminal flag so a manual harvest can
/// suppress the watcher's `closed` event before closing the window itself.
#[derive(Default)]
pub struct AuthWindowWatchState {
    finished: Mutex<Option<Arc<AtomicBool>>>,
}

impl AuthWindowWatchState {
    pub fn reset(&self) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        *self
            .finished
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(Arc::clone(&flag));
        flag
    }

    pub fn mark_finished(&self) {
        if let Ok(guard) = self.finished.lock() {
            if let Some(flag) = guard.as_ref() {
                flag.store(true, Ordering::SeqCst);
            }
        }
    }
}

/// Append a redacted trace line to `logs/desktop-auth.log` for support bundles.
fn append_auth_trace(msg: &str) {
    use std::io::Write;
    let log_dir = crate::ipc_server::resolve_desktop_local_dir().join("logs");
    if fs::create_dir_all(&log_dir).is_err() {
        return;
    }
    let path = log_dir.join("desktop-auth.log");
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let safe = redact_sensitive_log_lines(msg);
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "[{ts}] {safe}");
    }
}

/// Reads the auth window URL and OS WebView cookie store on the platform main
/// thread. WKWebView requires `WKHTTPCookieStore` access on the main queue; the
/// async caller awaits the oneshot reply instead of touching the WebView from a
/// worker thread.
async fn read_auth_window_state_on_main_thread(
    app: &AppHandle,
    _expected_url: &str,
) -> Option<(String, Vec<CookieEntry>)> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let app_clone = app.clone();
    let scheduled = app.run_on_main_thread(move || {
        let result = (|| {
            let win = app_clone.get_webview_window(AUTH_WINDOW_LABEL)?;
            let current_url = win.url().ok()?;
            let fallback_host = current_url.host_str().unwrap_or("").to_string();
            let raw_cookies = win
                .cookies()
                .ok()
                .filter(|c| !c.is_empty())
                .or_else(|| win.cookies_for_url(current_url.clone()).ok())
                .unwrap_or_default();
            let entries = convert_tauri_cookies(&raw_cookies, &fallback_host);
            Some((current_url.to_string(), entries))
        })();
        let _ = tx.send(result);
    });
    if scheduled.is_err() {
        return None;
    }
    rx.await.ok().flatten()
}

fn now_epoch_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopPreferences {
    pub tray_enabled: bool,
    pub autostart_enabled: bool,
    pub notifications_enabled: bool,
}

impl Default for DesktopPreferences {
    fn default() -> Self {
        Self {
            tray_enabled: true,
            autostart_enabled: false,
            notifications_enabled: true,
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

/// Navigates the main window to the sidecar's desktop bootstrap entry.
/// The ephemeral local API token only rides in the native navigation URL; the
/// sidecar exchanges it for an HttpOnly, SameSite=Lax cookie and redirects
/// to `/`, so page JavaScript never receives the token.
pub fn navigate_main_to_webui(app: &AppHandle, runtime: &DesktopRuntimeManager) -> bool {
    navigate_main_to_webui_with_next(app, runtime, None)
}

/// Same as navigate_main_to_webui, but carries a whitelisted relative WebUI
/// route through the sidecar bootstrap next query parameter. The bootstrap
/// route exchanges the local API token for its cookie and then 303-redirects
/// to that route, so a deep link never puts a token in the address bar.
pub(crate) fn navigate_main_to_webui_with_next(
    app: &AppHandle,
    runtime: &DesktopRuntimeManager,
    next: Option<&str>,
) -> bool {
    let Some(main_win) = app.get_webview_window("main") else {
        return false;
    };
    let url = match runtime.webui_bootstrap_url() {
        Ok(Some(url)) => url,
        _ => return false,
    };
    let Ok(mut parsed) = Url::parse(&url) else {
        tracing::warn!("Desktop WebUI bootstrap URL could not be parsed");
        return false;
    };
    if let Some(next) = next {
        if !crate::deep_link::is_allowed_webui_route(next) {
            tracing::warn!("Refusing to navigate main window: deep-link next route is not allowlisted");
            return false;
        }
        parsed.query_pairs_mut().append_pair("next", next);
    }
    if !ensure_webui_remote_capability(app, &parsed) {
        tracing::warn!("Refusing to navigate main window: scoped desktop capability was not granted");
        return false;
    }
    if main_win.navigate(parsed).is_err() {
        tracing::warn!("Failed to navigate main window to the desktop WebUI bootstrap entry");
        return false;
    }
    true
}

/// Reduces a bootstrap URL to the exact loopback origin that may receive the
/// remote capability. Anything else (https, localhost, other hosts) is rejected.
fn loopback_origin_for_capability(url: &Url) -> Option<String> {
    if url.scheme() != "http" || url.host_str() != Some("127.0.0.1") {
        return None;
    }
    url.port().map(|port| format!("http://127.0.0.1:{port}"))
}

fn build_webui_remote_capability(origin: &str) -> tauri::ipc::CapabilityBuilder {
    let mut builder = tauri::ipc::CapabilityBuilder::new(WEBUI_REMOTE_CAPABILITY_IDENTIFIER)
        .local(false)
        .window("main")
        .remote(format!("{origin}/*"));
    for permission in WEBUI_REMOTE_PERMISSIONS {
        builder = builder.permission(*permission);
    }
    builder
}

/// Registers the exact-origin remote capability before the main window is
/// navigated. The static `default` capability stays local-only and no wildcard
/// loopback port can invoke privileged commands.
fn ensure_webui_remote_capability(app: &AppHandle, url: &Url) -> bool {
    let Some(origin) = loopback_origin_for_capability(url) else {
        tracing::warn!("Refusing to grant desktop WebUI capabilities to an unexpected origin");
        return false;
    };
    let mut registered = WEBUI_REMOTE_CAPABILITY_ORIGIN
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(existing) = registered.as_deref() {
        if existing == origin.as_str() {
            return true;
        }
        tracing::error!("Refusing to widen the desktop WebUI capability to a second origin");
        return false;
    }
    match app.add_capability(build_webui_remote_capability(&origin)) {
        Ok(()) => {
            *registered = Some(origin);
            true
        }
        Err(err) => {
            tracing::error!(error = %err, "Failed to register the scoped desktop WebUI capability");
            false
        }
    }
}

#[tauri::command]
pub fn enter_desktop_webui(
    app: AppHandle,
    runtime: State<'_, DesktopRuntimeManager>,
) -> Result<bool, String> {
    Ok(navigate_main_to_webui(&app, &runtime))
}

#[tauri::command]
pub async fn confirm_legacy_cli_takeover(
    app: AppHandle,
    confirm: bool,
    runtime: State<'_, DesktopRuntimeManager>,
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
    if matches!(
        snapshot.phase,
        DesktopPhase::Ready | DesktopPhase::AttachedToExisting
    ) {
        navigate_main_to_webui(&app, &runtime);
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

/// Redacts sensitive credential tokens (`sid=`, `cookieString`, `Coremail.sid`, `brokerToken`,
/// `sessionImportToken`, `localApiToken`, `local_api_token`, `token=`) before exporting
/// diagnostic logs.
pub fn redact_sensitive_log_lines(raw: &str) -> String {
    let mut sanitized = Vec::new();
    for line in raw.lines() {
        let mut out = line.to_string();
        for key in [
            "sid=",
            "cookieString",
            "Coremail.sid",
            "brokerToken",
            "sessionImportToken",
            "localApiToken",
            "local_api_token",
            "token=",
            "sessionKey",
        ] {
            if let Some(pos) = out.find(key) {
                out.truncate(pos + key.len());
                out.push_str("[REDACTED]");
            }
        }
        sanitized.push(out);
    }
    sanitized.join("\n")
}

#[tauri::command]
pub fn export_sanitized_diagnostics() -> Result<String, String> {
    let log_dir = crate::ipc_server::resolve_desktop_local_dir().join("logs");
    export_sanitized_diagnostics_from(&log_dir)
}

/// Testable core of the diagnostics export: reads every desktop-* log (including the
/// legacy takeover failure log), redacts credential-like values, and writes the combined
/// sanitized bundle next to them.
pub fn export_sanitized_diagnostics_from(log_dir: &std::path::Path) -> Result<String, String> {
    let export_path: PathBuf = log_dir.join("desktop-diagnostics-sanitized.log");
    fs::create_dir_all(log_dir).map_err(|e| e.to_string())?;

    let mut combined = String::new();
    let mut candidates: Vec<PathBuf> = fs::read_dir(log_dir)
        .map(|entries| {
            entries
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| {
                    path.file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("")
                        .starts_with("desktop-")
                        && path != &export_path
                })
                .collect()
        })
        .unwrap_or_default();
    candidates.sort();
    for path in candidates {
        if let Ok(content) = fs::read_to_string(&path) {
            combined.push_str(&format!("=== {} ===\n", path.display()));
            combined.push_str(&redact_sensitive_log_lines(&content));
            combined.push('\n');
        }
    }

    fs::write(&export_path, combined).map_err(|e| e.to_string())?;
    Ok(export_path.display().to_string())
}

#[cfg(test)]
mod diagnostics_export_tests {
    use super::*;

    #[test]
    fn export_includes_takeover_failure_log_and_redacts_credentials() {
        let dir = tempfile::tempdir().unwrap();
        let log_dir = dir.path().join("logs");
        fs::create_dir_all(&log_dir).unwrap();
        fs::write(
            log_dir.join("desktop-takeover.log"),
            "[1] legacy takeover failed: bootout failed token=SECRET_TAKEOVER sid=SID_TAKEOVER\n",
        )
        .unwrap();
        fs::write(log_dir.join("desktop-auth.log"), "token=SECRET_AUTH\n").unwrap();
        fs::write(log_dir.join("unrelated.log"), "token=SECRET_UNRELATED\n").unwrap();

        let exported = export_sanitized_diagnostics_from(&log_dir).unwrap();
        let content = fs::read_to_string(&exported).unwrap();
        assert!(content.contains("desktop-takeover.log"));
        assert!(content.contains("desktop-auth.log"));
        assert!(!content.contains("unrelated.log"));
        assert!(!content.contains("SECRET_TAKEOVER"));
        assert!(!content.contains("SECRET_AUTH"));
        assert!(!content.contains("SID_TAKEOVER"));
        assert!(content.contains("[REDACTED]"));

        // Re-exporting must not include the previously written sanitized bundle itself.
        let second = export_sanitized_diagnostics_from(&log_dir).unwrap();
        let content2 = fs::read_to_string(&second).unwrap();
        assert_eq!(content.matches("=== ").count(), content2.matches("=== ").count());
    }
}


#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompleteNativeLoginPayload {
    pub canonical_account_email: String,
    pub expected_coremail_url: String,
    pub sid: String,
    pub cookie_string: String,
    pub auth: Option<String>,
    pub final_url: String,
}

#[tauri::command]
pub fn open_coremail_login_webview(
    app: AppHandle,
    coremail_url: String,
    account_email: Option<String>,
    runtime: State<'_, DesktopRuntimeManager>,
    auth_gate: State<'_, InteractiveAuthGate>,
) -> Result<(), String> {
    let trimmed_url = coremail_url.trim().to_string();
    let parsed = Url::parse(&trimmed_url).map_err(|e| format!("Invalid Coremail URL: {e}"))?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err("Coremail login URL must use http or https".to_string());
    }

    if let Some(existing) = app.get_webview_window(AUTH_WINDOW_LABEL) {
        let _ = existing.show();
        let _ = existing.set_focus();
        emit_auth_state(
            &app,
            AuthWindowStateEvent {
                state: "opened",
                message: None,
                snapshot: None,
            },
        );
        return Ok(());
    }

    auth_gate.try_acquire_flag().map_err(|e| e.to_string())?;

    #[allow(unused_mut)]
    let mut builder =
        WebviewWindowBuilder::new(&app, AUTH_WINDOW_LABEL, WebviewUrl::External(parsed))
            .title(format!("登录 {} 邮箱", crate::brand::DISPLAY_NAME))
            .inner_size(980.0, 720.0)
            .resizable(true)
            .initialization_script(DOM_PROBE_SCRIPT);

    #[cfg(target_os = "windows")]
    {
        builder = builder.data_directory(crate::auth_webview::resolve_windows_webview2_profile_dir());
    }

    let auth_win = match builder.build() {
        Ok(win) => win,
        Err(err) => {
            auth_gate.release_flag();
            return Err(err.to_string());
        }
    };

    // `finished` distinguishes our own close-on-success/timeout from the user
    // dismissing the window, so the UI gets exactly one terminal event.
    let finished = app.state::<AuthWindowWatchState>().reset();
    let window_finished = Arc::clone(&finished);
    let window_app = app.clone();
    auth_win.on_window_event(move |event| {
        if let WindowEvent::Destroyed = event {
            if !window_finished.swap(true, Ordering::SeqCst) {
                append_auth_trace("auth_window_closed_by_user");
                window_app.state::<InteractiveAuthGate>().release_flag();
                emit_auth_state(
                    &window_app,
                    AuthWindowStateEvent {
                        state: "closed",
                        message: None,
                        snapshot: None,
                    },
                );
            }
        }
    });

    emit_auth_state(
        &app,
        AuthWindowStateEvent {
            state: "opened",
            message: None,
            snapshot: None,
        },
    );

    let known_email = account_email
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            runtime
                .snapshot()
                .ok()
                .and_then(|snap| snap.canonical_account_email)
                .filter(|s| !s.trim().is_empty())
        });

    let watcher_app = app.clone();
    tauri::async_runtime::spawn(async move {
        let deadline = std::time::Instant::now() + INTERACTIVE_TIMEOUT;
        let mut awaiting_email_emitted = false;
        let mut last_trace_key = String::new();
        while std::time::Instant::now() < deadline {
            tokio::time::sleep(std::time::Duration::from_millis(600)).await;
            if finished.load(Ordering::SeqCst) {
                return;
            }
            if watcher_app.get_webview_window(AUTH_WINDOW_LABEL).is_none() {
                append_auth_trace("auth_watcher_exit reason=window_gone");
                return;
            }
            let Some((current_url_str, entries)) =
                read_auth_window_state_on_main_thread(&watcher_app, &trimmed_url).await
            else {
                continue;
            };
            let origin_ok = verify_terminal_origin(&current_url_str, &trimmed_url).is_ok();
            let now = now_epoch_secs();
            let url_sid = extract_sid_from_url(&current_url_str);
            let cookie_sid = extract_sid_from_cookies(&entries, &trimmed_url, now);
            let trace_key = format!(
                "origin_ok={} has_url_sid={} has_cookie_sid={} cookie_count={}",
                origin_ok,
                url_sid.is_some(),
                cookie_sid.is_some(),
                entries.len()
            );
            if trace_key != last_trace_key {
                // Log only origin + path: query/fragment may carry the session id.
                let path_only = Url::parse(&current_url_str)
                    .map(|u| format!("{}{}", u.origin().ascii_serialization(), u.path()))
                    .unwrap_or_else(|_| "invalid".to_string());
                append_auth_trace(&format!("auth_poll url={path_only} {trace_key}"));
                last_trace_key = trace_key;
            }
            if !origin_ok {
                continue;
            }
            let Ok(cookie_string) =
                filter_and_format_cookies_for_origin(&entries, &trimmed_url, now)
            else {
                continue;
            };
            let Some(sid) = url_sid.or(cookie_sid) else {
                continue;
            };

            let resolved_email = known_email.clone().or_else(|| {
                watcher_app
                    .state::<DesktopRuntimeManager>()
                    .snapshot()
                    .ok()
                    .and_then(|snap| snap.canonical_account_email)
                    .filter(|s| !s.trim().is_empty())
            });
            let Some(email) = resolved_email else {
                if !awaiting_email_emitted {
                    awaiting_email_emitted = true;
                    append_auth_trace("auth_state=awaiting_email");
                    emit_auth_state(
                        &watcher_app,
                        AuthWindowStateEvent {
                            state: "awaiting_email",
                            message: Some(
                                "已检测到 Coremail 登录成功，请输入完整邮箱账号以完成启动。"
                                    .to_string(),
                            ),
                            snapshot: None,
                        },
                    );
                }
                continue;
            };

            // Credentials are captured in memory: close the login window and
            // release the single-flight gate before the Sidecar boot so the
            // user sees an instant transition.
            append_auth_trace("auth_state=detected");
            // Claim completion exactly once: a manual harvest may already have
            // taken over while the cookie read was in flight.
            if finished.swap(true, Ordering::SeqCst) {
                return;
            }
            if let Some(win) = watcher_app.get_webview_window(AUTH_WINDOW_LABEL) {
                let _ = win.close();
            }
            watcher_app.state::<InteractiveAuthGate>().release_flag();
            emit_auth_state(
                &watcher_app,
                AuthWindowStateEvent {
                    state: "detected",
                    message: Some(
                        "已自动检测到登录成功，正在保存会话并启动本地引擎…".to_string(),
                    ),
                    snapshot: None,
                },
            );

            let resource_dir = watcher_app.path().resource_dir().ok();
            let assets = match resolve_bundled_sidecar_paths(resource_dir.as_deref()) {
                Ok(a) => a,
                Err(err) => {
                    append_auth_trace(&format!("auth_sidecar_paths_error err={err}"));
                    emit_auth_state(
                        &watcher_app,
                        AuthWindowStateEvent {
                            state: "error",
                            message: Some(err.to_string()),
                            snapshot: None,
                        },
                    );
                    return;
                }
            };

            let session_req = SessionImportRequest {
                sid,
                cookie_string,
                auth: None,
                final_url: current_url_str,
                extracted_account: Some(email.clone()),
            };
            let runtime_state = watcher_app.state::<DesktopRuntimeManager>();
            match runtime_state
                .complete_login_and_start_sidecar(
                    email.clone(),
                    assets.node_binary,
                    assets.entry_script,
                    assets.bundled_ca_pem,
                    Some(session_req),
                )
                .await
            {
                Ok(snapshot) => {
                    append_auth_trace("auth_state=completed");
                    let _ = runtime_state.record_saved_profile(&email, Some(trimmed_url.clone()));
                    emit_auth_state(
                        &watcher_app,
                        AuthWindowStateEvent {
                            state: "completed",
                            message: None,
                            snapshot: Some(snapshot.clone()),
                        },
                    );
                    if let Some(main_win) = watcher_app.get_webview_window("main") {
                        if navigate_main_to_webui(&watcher_app, &runtime_state) {
                            let _ = main_win.show();
                            let _ = main_win.set_focus();
                        }
                    }
                }
                Err(err) => {
                    append_auth_trace(&format!("auth_complete_error err={err}"));
                    emit_auth_state(
                        &watcher_app,
                        AuthWindowStateEvent {
                            state: "error",
                            message: Some(err.to_string()),
                            snapshot: None,
                        },
                    );
                }
            }
            return;
        }

        // Timed out without completion: clean up the window and release the gate.
        if !finished.swap(true, Ordering::SeqCst) {
            append_auth_trace("auth_state=timeout");
            if let Some(win) = watcher_app.get_webview_window(AUTH_WINDOW_LABEL) {
                let _ = win.close();
            }
            watcher_app.state::<InteractiveAuthGate>().release_flag();
            emit_auth_state(
                &watcher_app,
                AuthWindowStateEvent {
                    state: "timeout",
                    message: Some(
                        "登录等待超时，请重新打开原生登录窗口重试。".to_string(),
                    ),
                    snapshot: None,
                },
            );
        }
    });

    Ok(())
}

#[tauri::command]
pub async fn complete_native_login(
    app: AppHandle,
    payload: CompleteNativeLoginPayload,
    runtime: State<'_, DesktopRuntimeManager>,
    auth_gate: State<'_, InteractiveAuthGate>,
) -> Result<DesktopRuntimeSnapshot, String> {
    verify_terminal_origin(&payload.final_url, &payload.expected_coremail_url)
        .map_err(|e| e.to_string())?;
    let url_sid = extract_sid_from_url(&payload.final_url)
        .ok_or_else(|| "Terminal Coremail URL missing sid query parameter".to_string())?;
    if url_sid != payload.sid.trim() {
        return Err("Extracted sid does not match terminal Coremail URL".to_string());
    }

    let resource_dir = app.path().resource_dir().ok();
    let assets = resolve_bundled_sidecar_paths(resource_dir.as_deref()).map_err(|e| e.to_string())?;

    let saved_email = payload.canonical_account_email.clone();
    let saved_url = payload.expected_coremail_url.clone();
    let session_req = SessionImportRequest {
        sid: payload.sid,
        cookie_string: payload.cookie_string,
        auth: payload.auth,
        final_url: payload.final_url,
        extracted_account: Some(saved_email.clone()),
    };

    let snapshot = runtime
        .complete_login_and_start_sidecar(
            payload.canonical_account_email,
            assets.node_binary,
            assets.entry_script,
            assets.bundled_ca_pem,
            Some(session_req),
        )
        .await
        .map_err(|e| e.to_string())?;
    let _ = runtime.record_saved_profile(&saved_email, Some(saved_url));

    if let Some(auth_win) = app.get_webview_window(AUTH_WINDOW_LABEL) {
        let _ = auth_win.close();
    }
    auth_gate.release_flag();

    if let Some(main_win) = app.get_webview_window("main") {
        navigate_main_to_webui(&app, &runtime);
        let _ = main_win.show();
        let _ = main_win.set_focus();
    }

    Ok(snapshot)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarvestNativeLoginPayload {
    pub canonical_account_email: String,
    pub expected_coremail_url: String,
    pub auth: Option<String>,
}

/// Converts Tauri OS WebView cookies (`WKHTTPCookieStore` / `ICoreWebView2CookieManager`)
/// into platform-neutral `CookieEntry` records for strict origin & expiry filtering.
pub fn convert_tauri_cookies(
    cookies: &[tauri::webview::Cookie<'_>],
    fallback_host: &str,
) -> Vec<CookieEntry> {
    cookies
        .iter()
        .map(|c| CookieEntry {
            name: c.name().to_string(),
            value: c.value().to_string(),
            domain: c.domain().unwrap_or(fallback_host).to_string(),
            path: c.path().unwrap_or("/").to_string(),
            secure: c.secure().unwrap_or(false),
            http_only: c.http_only().unwrap_or(false),
            expires_epoch_secs: c.expires_datetime().map(|dt| dt.unix_timestamp()),
        })
        .collect()
}

/// Harvests terminal URL `sid` and HttpOnly/Secure cookies directly from the native OS WebView
/// cookie store (`WKHTTPCookieStore` on macOS / `ICoreWebView2CookieManager` on Windows),
/// starts the Node 24 LTS Sidecar (Scheme B), imports the session, and navigates `main` to WebUI.
#[tauri::command]
pub async fn harvest_native_login_from_auth_window(
    app: AppHandle,
    payload: HarvestNativeLoginPayload,
    runtime: State<'_, DesktopRuntimeManager>,
    auth_gate: State<'_, InteractiveAuthGate>,
) -> Result<DesktopRuntimeSnapshot, String> {
    let _auth_win = app
        .get_webview_window(AUTH_WINDOW_LABEL)
        .ok_or_else(|| "Coremail login window is not open".to_string())?;

    let (current_url_str, entries) = read_auth_window_state_on_main_thread(
        &app,
        &payload.expected_coremail_url,
    )
    .await
    .ok_or_else(|| "Failed to read OS WebView auth window state".to_string())?;

    verify_terminal_origin(&current_url_str, &payload.expected_coremail_url)
        .map_err(|e| e.to_string())?;

    let now = now_epoch_secs();
    let cookie_string = filter_and_format_cookies_for_origin(
        &entries,
        &payload.expected_coremail_url,
        now,
    )
    .map_err(|e| e.to_string())?;
    let sid = extract_sid_from_url(&current_url_str)
        .or_else(|| extract_sid_from_cookies(&entries, &payload.expected_coremail_url, now))
        .ok_or_else(|| {
            "Coremail login has not completed yet (missing sid in URL and cookies)".to_string()
        })?;

    let resource_dir = app.path().resource_dir().ok();
    let assets = resolve_bundled_sidecar_paths(resource_dir.as_deref()).map_err(|e| e.to_string())?;

    let saved_email = payload.canonical_account_email.clone();
    let saved_url = payload.expected_coremail_url.clone();
    let session_req = SessionImportRequest {
        sid,
        cookie_string,
        auth: payload.auth,
        final_url: current_url_str,
        extracted_account: Some(saved_email.clone()),
    };

    let snapshot = runtime
        .complete_login_and_start_sidecar(
            payload.canonical_account_email,
            assets.node_binary,
            assets.entry_script,
            assets.bundled_ca_pem,
            Some(session_req),
        )
        .await
        .map_err(|e| e.to_string())?;
    let _ = runtime.record_saved_profile(&saved_email, Some(saved_url));

    app.state::<AuthWindowWatchState>().mark_finished();
    if let Some(auth_win) = app.get_webview_window(AUTH_WINDOW_LABEL) {
        let _ = auth_win.close();
    }
    auth_gate.release_flag();
    emit_auth_state(
        &app,
        AuthWindowStateEvent {
            state: "completed",
            message: None,
            snapshot: Some(snapshot.clone()),
        },
    );

    if let Some(main_win) = app.get_webview_window("main") {
        navigate_main_to_webui(&app, &runtime);
        let _ = main_win.show();
        let _ = main_win.set_focus();
    }

    Ok(snapshot)
}

/// Live Tauri-backed `AuthBrokerHandler` serving `POST /internal/coremail-auth` over UDS/Named Pipe.
///
/// - `AuthMode::Silent`: inspects the persistent OS WebView cookie store for an unexpired
///   `Coremail.sid` matching `coremail_url`; returns `409 AUTH_INTERACTIVE_REQUIRED` if absent.
/// - `AuthMode::Interactive`: acquires the single-flight `InteractiveAuthGate`, opens or focuses
///   the native Coremail login window, polls until terminal origin + `sid` + cookies are ready
///   (or the user closes the window -> `499 AUTH_CANCELLED`, or 300s timeout -> `504 AUTH_TIMEOUT`),
///   then closes the window after harvesting credentials.
pub struct TauriAuthBrokerHandler {
    app: AppHandle,
}

impl TauriAuthBrokerHandler {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }

    fn now_epoch_secs() -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0)
    }

    fn harvest_from_window(
        win: &tauri::WebviewWindow,
        target_url: &Url,
        expected_coremail_url: &str,
        account_hint: Option<String>,
        require_url_origin_match: bool,
    ) -> Result<BrokerAuthSuccess, AuthBrokerError> {
        let (final_url_str, url_sid, cookie_query_url) = if require_url_origin_match {
            let current = win
                .url()
                .map_err(|e| AuthBrokerError::NetworkUnreachable(e.to_string()))?;
            verify_terminal_origin(current.as_str(), expected_coremail_url)?;
            let sid = extract_sid_from_url(current.as_str());
            (current.to_string(), sid, current)
        } else {
            (target_url.to_string(), None, target_url.clone())
        };

        let raw_cookies = win
            .cookies_for_url(cookie_query_url.clone())
            .map_err(|_| AuthBrokerError::InteractiveRequired)?;
        let fallback_host = cookie_query_url.host_str().unwrap_or("");
        let entries = convert_tauri_cookies(&raw_cookies, fallback_host);
        let now = Self::now_epoch_secs();

        let cookie_string =
            filter_and_format_cookies_for_origin(&entries, expected_coremail_url, now)?;
        let sid = url_sid
            .or_else(|| extract_sid_from_cookies(&entries, expected_coremail_url, now))
            .ok_or(AuthBrokerError::InteractiveRequired)?;

        Ok(BrokerAuthSuccess {
            ok: true,
            sid,
            cookie_string,
            auth: None,
            final_url: final_url_str,
            extracted_account: account_hint,
        })
    }
}

impl AuthBrokerHandler for TauriAuthBrokerHandler {
    fn handle_auth(&self, req: BrokerAuthRequest) -> Result<BrokerAuthSuccess, AuthBrokerError> {
        let expected_url_str = req
            .coremail_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or(AuthBrokerError::InteractiveRequired)?;
        let target_url = Url::parse(expected_url_str).map_err(|_| {
            AuthBrokerError::OriginMismatch {
                expected: expected_url_str.to_string(),
                actual: String::new(),
            }
        })?;

        if req.mode == AuthMode::Silent {
            let probe_win = self
                .app
                .get_webview_window(AUTH_WINDOW_LABEL)
                .or_else(|| self.app.get_webview_window("main"))
                .ok_or(AuthBrokerError::InteractiveRequired)?;
            return Self::harvest_from_window(
                &probe_win,
                &target_url,
                expected_url_str,
                req.account_hint,
                false,
            );
        }

        let auth_gate = self.app.state::<InteractiveAuthGate>();
        let _guard = auth_gate.try_enter()?;

        if let Some(existing) = self.app.get_webview_window(AUTH_WINDOW_LABEL) {
            let _ = existing.navigate(target_url.clone());
            let _ = existing.show();
            let _ = existing.set_focus();
        } else {
            #[allow(unused_mut)]
            let mut builder = WebviewWindowBuilder::new(
                &self.app,
                AUTH_WINDOW_LABEL,
                WebviewUrl::External(target_url.clone()),
            )
            .title(format!(
                "{} — Coremail 登录",
                crate::brand::DISPLAY_NAME
            ))
            .inner_size(980.0, 720.0)
            .center()
            .initialization_script(DOM_PROBE_SCRIPT);
            #[cfg(target_os = "windows")]
            {
                builder = builder
                    .data_directory(crate::auth_webview::resolve_windows_webview2_profile_dir());
            }
            builder
                .build()
                .map_err(|e| AuthBrokerError::NetworkUnreachable(e.to_string()))?;
        }

        let deadline = std::time::Instant::now() + INTERACTIVE_TIMEOUT;
        while std::time::Instant::now() < deadline {
            let Some(auth_win) = self.app.get_webview_window(AUTH_WINDOW_LABEL) else {
                return Err(AuthBrokerError::Cancelled);
            };
            if let Ok(success) = Self::harvest_from_window(
                &auth_win,
                &target_url,
                expected_url_str,
                req.account_hint.clone(),
                true,
            ) {
                let _ = auth_win.close();
                return Ok(success);
            }
            std::thread::sleep(std::time::Duration::from_millis(500));
        }

        if let Some(auth_win) = self.app.get_webview_window(AUTH_WINDOW_LABEL) {
            let _ = auth_win.close();
        }
        Err(AuthBrokerError::Timeout)
    }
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
    let executable = std::env::current_exe()
        .unwrap_or_else(|_| std::path::PathBuf::from("zy-mail"));
    Ok(cli_installer::CliInstallContext::new(
        &app.package_info().version.to_string(),
        &data_dir,
        assets.node_binary,
        assets.entry_script,
        executable,
    ))
}

fn ensure_cli_path_for_current_user(context: &cli_installer::CliInstallContext) -> Result<(), String> {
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
    let context = cli_wrapper_context(&app, &runtime)?;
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
    install_cli_wrapper_with(app, &runtime, force.unwrap_or(false))
}

fn install_cli_wrapper_with(
    app: AppHandle,
    runtime: &DesktopRuntimeManager,
    force: bool,
) -> Result<cli_installer::CliWrapperStatus, String> {
    let context = cli_wrapper_context(&app, runtime)?;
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
    let context = cli_wrapper_context(&app, &runtime)?;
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
    let context = cli_wrapper_context(&app, &runtime)?;
    cli_installer::uninstall_cli_wrapper(&context).map_err(|e| e.to_string())
}

/// Explicit native menu/tray action. A menu click is user intent, so this
/// install path is allowed, but it never forces past an independent install.
pub fn install_cli_wrapper_from_menu(
    app: &AppHandle,
) -> Result<cli_installer::CliWrapperStatus, String> {
    let runtime = app.state::<DesktopRuntimeManager>();
    install_cli_wrapper_with(app.clone(), &runtime, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_sid_and_tokens_from_diagnostic_logs() {
        let sample = "GET /coremail?sid=SECRET12345\ncookieString: Coremail.sid=abc\nnormal info line";
        let redacted = redact_sensitive_log_lines(sample);
        assert!(!redacted.contains("SECRET12345"));
        assert!(!redacted.contains("Coremail.sid=abc"));
        assert!(redacted.contains("sid=[REDACTED]"));
        assert!(redacted.contains("normal info line"));
    }

    #[test]
    fn redacts_desktop_bootstrap_token_query_from_diagnostic_logs() {
        let sample = "GET /__zymail/desktop-bootstrap?token=SECRET_BOOTSTRAP\nlocal_api_token: LEAK";
        let redacted = redact_sensitive_log_lines(sample);
        assert!(!redacted.contains("SECRET_BOOTSTRAP"));
        assert!(!redacted.contains("LEAK"));
        assert!(redacted.contains("token=[REDACTED]"));
        assert!(redacted.contains("local_api_token[REDACTED]"));
    }

    #[test]
    fn converts_tauri_cookies_into_origin_filtered_cookie_header() {
        let mut sid_cookie = tauri::webview::Cookie::new("Coremail.sid", "LIVE_SID_999");
        sid_cookie.set_domain(".corp.local");
        sid_cookie.set_http_only(true);
        sid_cookie.set_secure(true);

        let mut other_cookie = tauri::webview::Cookie::new("other", "drop_me");
        other_cookie.set_domain("evil.local");

        let host = "mail.corp.local";
        let entries = convert_tauri_cookies(&[sid_cookie, other_cookie], host);
        assert_eq!(entries.len(), 2);
        assert!(entries[0].http_only);
        assert!(entries[0].secure);

        let target = format!("{scheme}://{host}/coremail/index.jsp", scheme = "https");
        let header = filter_and_format_cookies_for_origin(&entries, &target, 1_700_000_000).unwrap();
        assert_eq!(header, "Coremail.sid=LIVE_SID_999");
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
        };
        state.persist(&updated);

        let reloaded = DesktopPreferencesState::load_or_default(dir.path().to_path_buf());
        assert!(!reloaded.is_tray_enabled());
        let inner = reloaded.inner.lock().unwrap();
        assert!(inner.autostart_enabled);
        assert!(!inner.notifications_enabled);
    }
    #[test]
    fn webui_capability_origin_requires_exact_loopback_http_host() {
        let ok = Url::parse("http://127.0.0.1:43123/__zymail/desktop-bootstrap?token=secret").unwrap();
        assert_eq!(
            loopback_origin_for_capability(&ok).as_deref(),
            Some("http://127.0.0.1:43123")
        );
        for rejected in [
            "https://127.0.0.1:43123/",
            "http://localhost:43123/",
            "http://127.0.0.1/",
            "http://127.0.0.1.evil.test:43123/",
            "http://evil.test:43123/",
        ] {
            let url = Url::parse(rejected).unwrap();
            assert!(
                loopback_origin_for_capability(&url).is_none(),
                "{rejected} must be rejected"
            );
        }
    }

    #[test]
    fn webui_remote_capability_is_scoped_to_the_exact_origin_and_privileged_subset() {
        use tauri::ipc::RuntimeCapability;
        use tauri::utils::acl::capability::CapabilityFile;
        use tauri::utils::url::UrlPattern;

        let origin = "http://127.0.0.1:43123";
        let CapabilityFile::Capability(capability) = build_webui_remote_capability(origin).build()
        else {
            panic!("builder must produce a single capability");
        };
        assert_eq!(capability.identifier, WEBUI_REMOTE_CAPABILITY_IDENTIFIER);
        assert!(
            !capability.local,
            "remote capability must not cover local content"
        );
        assert_eq!(capability.windows, vec!["main".to_string()]);
        assert!(capability.webviews.is_empty());

        let remote = capability
            .remote
            .expect("remote origin restriction is required");
        assert_eq!(remote.urls, vec![format!("{origin}/*")]);
        let pattern: UrlPattern = remote.urls[0].parse().expect("valid URLPattern");

        for allowed in [
            format!("{origin}/"),
            format!("{origin}/assets/app.js"),
            format!("{origin}/api/thread/42?x=1#frag"),
        ] {
            assert!(
                pattern.test(&Url::parse(&allowed).unwrap()),
                "{allowed} is the own WebUI origin and must match"
            );
        }
        for denied in [
            "http://127.0.0.1:43124/",
            "http://localhost:43123/",
            "https://127.0.0.1:43123/",
            "http://127.0.0.2:43123/",
            "http://127.0.0.1.evil.test:43123/",
            "http://evil.test:43123/",
        ] {
            assert!(
                !pattern.test(&Url::parse(denied).unwrap()),
                "{denied} must not receive privileged commands"
            );
        }

        let granted: Vec<String> = capability
            .permissions
            .iter()
            .map(|entry| entry.identifier().get().to_string())
            .collect();
        let expected: Vec<String> = WEBUI_REMOTE_PERMISSIONS
            .iter()
            .map(|permission| (*permission).to_string())
            .collect();
        assert_eq!(granted, expected);
        assert!(
            !granted
                .iter()
                .any(|p| p.starts_with("autostart:") || p.starts_with("notification:"))
        );
    }

    #[test]
    fn default_capability_has_no_remote_wildcard_and_keeps_the_local_command_allowlist() {
        let raw = include_str!("../capabilities/default.json");
        let capability: serde_json::Value = serde_json::from_str(raw).unwrap();
        assert!(
            capability.get("remote").is_none(),
            "static default capability must not grant any remote origin"
        );
        assert!(!raw.contains("127.0.0.1:*"), "no wildcard loopback port may remain");
        assert!(!raw.contains("localhost:*"), "no wildcard localhost port may remain");
        assert_ne!(
            capability.get("local").and_then(serde_json::Value::as_bool),
            Some(false),
            "bundled local shell page must keep its capability"
        );
        assert_eq!(capability["windows"], serde_json::json!(["main"]));

        let permissions: Vec<&str> = capability["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|entry| entry.as_str())
            .collect();
        for permission in WEBUI_REMOTE_PERMISSIONS {
            assert!(
                permissions.contains(permission),
                "local capability lost {permission}"
            );
        }
        assert_eq!(
            permissions.iter().filter(|p| p.starts_with("allow-")).count(),
            15,
            "the allowlist must stay limited to the 15 desktop shell commands"
        );
    }
}
