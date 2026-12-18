//! Tauri IPC commands exposed ONLY to the standalone desktop surface (`coremail-standalone`).

use crate::auth_webview::{
    extract_sid_from_cookies, extract_sid_from_url, filter_and_format_cookies_for_origin,
    verify_terminal_origin, AuthBrokerError, AuthMode, BrokerAuthRequest, BrokerAuthSuccess,
    CookieEntry, InteractiveAuthGate, DOM_PROBE_SCRIPT, INTERACTIVE_TIMEOUT,
};
use crate::bootstrap::{DesktopRuntimeManager, DesktopRuntimeSnapshot};
use crate::cli_migration::{MigrationOutcome, OsLegacyServiceController, TakeoverDecision};
use crate::ipc_server::AuthBrokerHandler;
use crate::keychain::OsKeyringBackend;
use crate::sidecar::{resolve_bundled_sidecar_paths, SessionImportRequest};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::ManagerExt;
use url::Url;

pub const AUTH_WINDOW_LABEL: &str = "coremail-auth";
pub const AUTH_STATE_EVENT: &str = "zymail://auth-window-state";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AuthWindowStateEvent {
    state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    final_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    snapshot: Option<DesktopRuntimeSnapshot>,
}

fn emit_auth_state(app: &AppHandle, payload: AuthWindowStateEvent) {
    let _ = app.emit_to("main", AUTH_STATE_EVENT, payload);
}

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

async fn read_auth_window_state_on_main_thread(
    app: &AppHandle,
    expected_url: &str,
) -> Option<(String, Vec<CookieEntry>)> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let app_clone = app.clone();
    let expected = expected_url.to_string();
    let scheduled = app.run_on_main_thread(move || {
        let result = (|| {
            let win = app_clone.get_webview_window(AUTH_WINDOW_LABEL)?;
            let current_url = win.url().ok()?;
            let fallback_host = current_url.host_str().unwrap_or("");
            let raw_cookies = win
                .cookies()
                .ok()
                .filter(|c| !c.is_empty())
                .or_else(|| win.cookies_for_url(current_url.clone()).ok())
                .unwrap_or_default();
            let entries = convert_tauri_cookies(&raw_cookies, fallback_host);
            let _ = &expected;
            Some((current_url.to_string(), entries))
        })();
        let _ = tx.send(result);
    });
    if scheduled.is_err() {
        return None;
    }
    rx.await.ok().flatten()
}
pub const DESKTOP_PREFERENCES_FILE: &str = "desktop-preferences.json";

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

    if snapshot.phase == crate::bootstrap::DesktopPhase::NeedsLogin {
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
                if let (Some(origin), Some(main_win)) =
                    (&snapshot.webui_origin, app.get_webview_window("main"))
                {
                    if let Ok(url) = Url::parse(origin) {
                        let _ = main_win.navigate(url);
                    }
                }
            }
        }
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
/// `sessionImportToken`, `localApiToken`) before exporting diagnostic logs.
pub fn redact_sensitive_log_lines(raw: &str) -> String {
    let mut sanitized = Vec::new();
    for line in raw.lines() {
        let mut out = line.to_string();
        for key in [
            "?sid=",
            "&sid=",
            "#sid=",
            " sid=",
            "cookieString",
            "Coremail.sid",
            "brokerToken",
            "sessionImportToken",
            "localApiToken",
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
    let export_path: PathBuf = log_dir.join("desktop-diagnostics-sanitized.log");
    fs::create_dir_all(&log_dir).map_err(|e| e.to_string())?;

    let mut combined = String::new();
    if let Ok(entries) = fs::read_dir(&log_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("")
                .starts_with("desktop-")
                && path != export_path
            {
                if let Ok(content) = fs::read_to_string(&path) {
                    combined.push_str(&format!("=== {} ===\n", path.display()));
                    combined.push_str(&redact_sensitive_log_lines(&content));
                    combined.push('\n');
                }
            }
        }
    }

    fs::write(&export_path, combined).map_err(|e| e.to_string())?;
    Ok(export_path.display().to_string())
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
    let trimmed_url = if coremail_url.trim().is_empty() {
        crate::bootstrap::baked_coremail_url().unwrap_or_default()
    } else {
        coremail_url.trim().to_string()
    };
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
                final_url: None,
                message: None,
                snapshot: None,
            },
        );
        return Ok(());
    }

    auth_gate.try_acquire_flag().map_err(|e| e.to_string())?;

    #[allow(unused_mut)]
    let mut builder =
        WebviewWindowBuilder::new(&app, AUTH_WINDOW_LABEL, WebviewUrl::External(parsed.clone()))
            .title("登录 Coremail 邮箱")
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

    let destroyed_app = app.clone();
    auth_win.on_window_event(move |event| {
        if let WindowEvent::Destroyed = event {
            destroyed_app.state::<InteractiveAuthGate>().release_flag();
            emit_auth_state(
                &destroyed_app,
                AuthWindowStateEvent {
                    state: "closed",
                    final_url: None,
                    message: None,
                    snapshot: None,
                },
            );
        }
    });

    emit_auth_state(
        &app,
        AuthWindowStateEvent {
            state: "opened",
            final_url: None,
            message: None,
            snapshot: None,
        },
    );

    let known_email = account_email
        .map(|s| {
            let trimmed = s.trim().to_string();
            if !trimmed.is_empty() && !trimmed.contains('@') {
                if let Some(domain) = crate::bootstrap::baked_email_domain() {
                    return format!("{trimmed}@{domain}");
                }
            }
            trimmed
        })
        .filter(|s| !s.is_empty())
        .or_else(|| {
            runtime
                .snapshot()
                .ok()
                .and_then(|snap| snap.canonical_account_email)
                .filter(|s| !s.trim().is_empty())
        });

    append_auth_trace(&format!(
        "auth_open target={} has_email={}",
        parsed.origin().ascii_serialization(),
        known_email.is_some()
    ));

    let watcher_app = app.clone();
    tauri::async_runtime::spawn(async move {
        let deadline = std::time::Instant::now() + INTERACTIVE_TIMEOUT;
        let mut awaiting_email_emitted = false;
        let mut last_trace_key = String::new();
        while std::time::Instant::now() < deadline {
            tokio::time::sleep(std::time::Duration::from_millis(600)).await;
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
            let now_epoch_secs = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            let url_sid = extract_sid_from_url(&current_url_str);
            let cookie_sid = extract_sid_from_cookies(&entries, &trimmed_url, now_epoch_secs);
            let cookie_names: Vec<&str> = entries.iter().map(|c| c.name.as_str()).collect();
            let trace_key = format!(
                "origin_ok={} has_url_sid={} has_cookie_sid={} cookies={}",
                origin_ok,
                url_sid.is_some(),
                cookie_sid.is_some(),
                cookie_names.join(",")
            );
            if trace_key != last_trace_key {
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
                filter_and_format_cookies_for_origin(&entries, &trimmed_url, now_epoch_secs)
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
                            final_url: Some(current_url_str),
                            message: Some("已检测到 Coremail 登录成功，请输入完整邮箱账号以完成启动。".to_string()),
                            snapshot: None,
                        },
                    );
                }
                continue;
            };

            append_auth_trace("auth_state=detected closing_auth_window");
            // Close the login window immediately once credentials are captured in memory
            // so the user sees an instant transition even while the sidecar boots.
            if let Some(win) = watcher_app.get_webview_window(AUTH_WINDOW_LABEL) {
                let _ = win.close();
            }
            watcher_app.state::<InteractiveAuthGate>().release_flag();

            emit_auth_state(
                &watcher_app,
                AuthWindowStateEvent {
                    state: "detected",
                    final_url: Some(current_url_str.clone()),
                    message: Some("已自动检测到登录成功，正在保存会话并启动本地引擎…".to_string()),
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
                            final_url: Some(current_url_str),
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
                final_url: current_url_str.clone(),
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
                            final_url: Some(current_url_str),
                            message: None,
                            snapshot: Some(snapshot.clone()),
                        },
                    );
                    if let (Some(origin), Some(main_win)) =
                        (&snapshot.webui_origin, watcher_app.get_webview_window("main"))
                    {
                        if let Ok(url) = Url::parse(origin) {
                            let _ = main_win.navigate(url);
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
                            final_url: Some(current_url_str),
                            message: Some(err.to_string()),
                            snapshot: None,
                        },
                    );
                }
            }
            return;
        }

        append_auth_trace("auth_state=timeout");
        if let Some(win) = watcher_app.get_webview_window(AUTH_WINDOW_LABEL) {
            let _ = win.close();
        }
        watcher_app.state::<InteractiveAuthGate>().release_flag();
        emit_auth_state(
            &watcher_app,
            AuthWindowStateEvent {
                state: "timeout",
                final_url: None,
                message: Some("登录等待超时，请重新打开原生登录窗口重试。".to_string()),
                snapshot: None,
            },
        );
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

    if let (Some(origin), Some(main_win)) = (&snapshot.webui_origin, app.get_webview_window("main")) {
        if let Ok(url) = Url::parse(origin) {
            let _ = main_win.navigate(url);
            let _ = main_win.show();
            let _ = main_win.set_focus();
        }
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
    let auth_win = app
        .get_webview_window(AUTH_WINDOW_LABEL)
        .ok_or_else(|| "Coremail login window is not open".to_string())?;

    let current_url = auth_win.url().map_err(|e| e.to_string())?;
    verify_terminal_origin(current_url.as_str(), &payload.expected_coremail_url)
        .map_err(|e| e.to_string())?;

    let raw_cookies = auth_win
        .cookies_for_url(current_url.clone())
        .map_err(|e| format!("Failed to read OS WebView cookies: {e}"))?;
    let fallback_host = current_url.host_str().unwrap_or("");
    let entries = convert_tauri_cookies(&raw_cookies, fallback_host);

    let now_epoch_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let cookie_string = filter_and_format_cookies_for_origin(
        &entries,
        &payload.expected_coremail_url,
        now_epoch_secs,
    )
    .map_err(|e| e.to_string())?;
    let sid = extract_sid_from_url(current_url.as_str())
        .or_else(|| extract_sid_from_cookies(&entries, &payload.expected_coremail_url, now_epoch_secs))
        .ok_or_else(|| "Coremail login has not completed yet (missing sid in URL and cookies)".to_string())?;

    let resource_dir = app.path().resource_dir().ok();
    let assets = resolve_bundled_sidecar_paths(resource_dir.as_deref()).map_err(|e| e.to_string())?;

    let saved_email = payload.canonical_account_email.clone();
    let saved_url = payload.expected_coremail_url.clone();
    let session_req = SessionImportRequest {
        sid,
        cookie_string,
        auth: payload.auth,
        final_url: current_url.to_string(),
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

    let _ = auth_win.close();
    auth_gate.release_flag();
    emit_auth_state(
        &app,
        AuthWindowStateEvent {
            state: "completed",
            final_url: Some(current_url.to_string()),
            message: None,
            snapshot: Some(snapshot.clone()),
        },
    );

    if let (Some(origin), Some(main_win)) = (&snapshot.webui_origin, app.get_webview_window("main")) {
        if let Ok(url) = Url::parse(origin) {
            let _ = main_win.navigate(url);
            let _ = main_win.show();
            let _ = main_win.set_focus();
        }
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
            .title("Zy-Mail — Coremail 登录")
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
}
