//! Native WebView login window flow and the Tauri-backed auth broker adapter.
//!
//! The Tauri IPC command wrappers in `commands.rs` only parse parameters and
//! forward here. All WebView window management, polling, cookie harvesting and
//! session-import orchestration lives in this module.

use crate::auth_webview::{
    extract_sid_from_cookies, extract_sid_from_url, filter_and_format_cookies_for_origin,
    is_authenticated_terminal_url, is_two_factor_or_login_transition_url, verify_terminal_origin,
    AuthBrokerError, AuthMode, BrokerAuthRequest, BrokerAuthSuccess, CookieEntry,
    InteractiveAuthGate, DOM_PROBE_SCRIPT, INTERACTIVE_TIMEOUT,
};
use crate::diagnostics::redact_sensitive_log_lines;
use crate::ipc_server::AuthBrokerHandler;
use crate::keychain::{
    credential_fingerprint, read_mail_password_from_os_keychain, resolve_mail_credential_target,
};
use crate::sidecar::{resolve_bundled_sidecar_paths, SessionImportRequest};
use crate::state_machine::{DesktopRuntimeManager, DesktopRuntimeSnapshot};
use crate::webui_navigation::navigate_main_to_webui;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use url::Url;

pub const AUTH_WINDOW_LABEL: &str = "coremail-auth";
pub const SILENT_AUTH_WINDOW_LABEL: &str = "coremail-auth-silent";
pub const AUTH_STATE_EVENT: &str = "zymail://auth-window-state";
/// Bound silent renewal so the Node client (30s default timeout) receives a
/// clean 409 AUTH_INTERACTIVE_REQUIRED instead of aborting mid-flight.
const SILENT_RENEW_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(25);
const SILENT_RENEW_POLL_INTERVAL: std::time::Duration = std::time::Duration::from_millis(500);
const SILENT_AUTOLOGIN_DELAY: std::time::Duration = std::time::Duration::from_millis(1500);
const SILENT_SUBMIT_FAIL_WAIT: std::time::Duration = std::time::Duration::from_secs(8);
const MAIN_THREAD_OP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// In-memory circuit breaker preventing repeated silent auto-logins with a
/// rejected password (which could lock an enterprise mailbox account).
#[derive(Debug)]
pub struct SilentAuthCircuitBreaker {
    salt: [u64; 2],
    rejected_fingerprint: Mutex<Option<[u64; 2]>>,
}

impl Default for SilentAuthCircuitBreaker {
    fn default() -> Self {
        let mut bytes = [0u8; 16];
        let _ = getrandom::getrandom(&mut bytes);
        let s0 = u64::from_le_bytes(bytes[..8].try_into().unwrap_or([0; 8]));
        let s1 = u64::from_le_bytes(bytes[8..16].try_into().unwrap_or([0; 8]));
        Self {
            salt: [s0, s1],
            rejected_fingerprint: Mutex::new(None),
        }
    }
}

impl SilentAuthCircuitBreaker {
    pub fn fingerprint(&self, service: &str, account: &str, password: &str) -> [u64; 2] {
        credential_fingerprint(self.salt, service, account, password)
    }

    pub fn is_blocked(&self, fingerprint: [u64; 2]) -> bool {
        self.rejected_fingerprint
            .lock()
            .map(|guard| *guard == Some(fingerprint))
            .unwrap_or(false)
    }

    pub fn record_rejection(&self, fingerprint: [u64; 2]) {
        if let Ok(mut guard) = self.rejected_fingerprint.lock() {
            *guard = Some(fingerprint);
        }
    }

    pub fn clear(&self) {
        if let Ok(mut guard) = self.rejected_fingerprint.lock() {
            *guard = None;
        }
    }
}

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

/// Runs a closure on the platform main thread and waits up to `timeout`.
/// WKWebView APIs (`url`, `cookies`, `delete_cookie`, window build/close) must
/// execute on the main queue on macOS.
fn run_on_main_thread_blocking<T, F>(
    app: &AppHandle,
    timeout: std::time::Duration,
    f: F,
) -> Option<T>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    let (tx, rx) = std::sync::mpsc::channel();
    let scheduled = app.run_on_main_thread(move || {
        let _ = tx.send(f());
    });
    if scheduled.is_err() {
        return None;
    }
    rx.recv_timeout(timeout).ok()
}

/// Reads a WebView window's URL and OS cookie store on the platform main thread.
fn read_webview_state_sync(
    app: &AppHandle,
    label: &str,
) -> Option<(String, Vec<CookieEntry>)> {
    let app_clone = app.clone();
    let label = label.to_string();
    run_on_main_thread_blocking(app, MAIN_THREAD_OP_TIMEOUT, move || {
        let win = app_clone.get_webview_window(&label)?;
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
    })
    .flatten()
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

pub fn open_coremail_login_webview(
    app: AppHandle,
    coremail_url: String,
    account_email: Option<String>,
    runtime: &DesktopRuntimeManager,
    auth_gate: &InteractiveAuthGate,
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

    auth_gate.preempt_silent();
    if let Some(silent_win) = app.get_webview_window(SILENT_AUTH_WINDOW_LABEL) {
        let _ = silent_win.close();
    }
    auth_gate.try_acquire_flag().map_err(|e| e.to_string())?;

    #[allow(unused_mut)]
    let mut builder =
        WebviewWindowBuilder::new(&app, AUTH_WINDOW_LABEL, WebviewUrl::External(parsed.clone()))
            .title(format!("登录 {} 邮箱", crate::brand::DISPLAY_NAME))
            .inner_size(980.0, 720.0)
            .min_inner_size(760.0, 560.0)
            .center()
            .resizable(true)
            .initialization_script(DOM_PROBE_SCRIPT);

    #[cfg(target_os = "windows")]
    {
        builder =
            builder.data_directory(crate::auth_webview::resolve_windows_webview2_profile_dir());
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
        // A previously saved session (for example the SID seeded into the OS
        // WebView store at startup) leaves an unexpired `Coremail.sid` cookie
        // behind. The watcher would harvest that stale SID as soon as the
        // window reaches the Coremail origin and close the window before the
        // user can sign in. Drop it first so only a fresh login is detected.
        let cleared = clear_stale_coremail_session_cookies(&watcher_app, &parsed);
        if cleared > 0 {
            append_auth_trace(&format!(
                "auth_stale_session_cookies_cleared count={cleared}"
            ));
        }
        let deadline = std::time::Instant::now() + INTERACTIVE_TIMEOUT;
        let mut awaiting_email_emitted = false;
        let mut last_trace_key = String::new();
        let mut last_rejected_sid: Option<String> = None;
        while std::time::Instant::now() < deadline {
            tokio::time::sleep(std::time::Duration::from_millis(600)).await;
            if finished.load(Ordering::SeqCst) {
                return;
            }
            if watcher_app.get_webview_window(AUTH_WINDOW_LABEL).is_none() {
                append_auth_trace("auth_watcher_exit reason=window_gone");
                if !finished.swap(true, Ordering::SeqCst) {
                    watcher_app.state::<InteractiveAuthGate>().release_flag();
                    emit_auth_state(
                        &watcher_app,
                        AuthWindowStateEvent {
                            state: "closed",
                            message: None,
                            snapshot: None,
                        },
                    );
                }
                return;
            }
            let Some((current_url_str, entries)) =
                read_auth_window_state_on_main_thread(&watcher_app, &trimmed_url).await
            else {
                continue;
            };
            let origin_ok = verify_terminal_origin(&current_url_str, &trimmed_url).is_ok();
            let terminal_ok = is_authenticated_terminal_url(&current_url_str, &trimmed_url);
            let now = now_epoch_secs();
            let url_sid = extract_sid_from_url(&current_url_str);
            let cookie_sid = extract_sid_from_cookies(&entries, &trimmed_url, now);
            let trace_key = format!(
                "origin_ok={} terminal_ok={} has_url_sid={} has_cookie_sid={} cookie_count={}",
                origin_ok,
                terminal_ok,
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
            if !terminal_ok {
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
            if last_rejected_sid.as_deref() == Some(sid.as_str()) {
                continue;
            }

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

            // Verify the candidate session against Coremail API BEFORE closing
            // the login window so a half-authenticated 2FA SID never forces the
            // user to restart sign-in from scratch.
            append_auth_trace("auth_state=detected");
            emit_auth_state(
                &watcher_app,
                AuthWindowStateEvent {
                    state: "detected",
                    message: Some("已检测到登录跳转，正在验证会话并启动本地引擎…".to_string()),
                    snapshot: None,
                },
            );

            let resource_dir = watcher_app.path().resource_dir().ok();
            let assets = match resolve_bundled_sidecar_paths(resource_dir.as_deref()) {
                Ok(a) => a,
                Err(err) => {
                    append_auth_trace(&format!("auth_sidecar_paths_error err={err}"));
                    if !finished.swap(true, Ordering::SeqCst) {
                        if let Some(win) = watcher_app.get_webview_window(AUTH_WINDOW_LABEL) {
                            let _ = win.close();
                        }
                        watcher_app.state::<InteractiveAuthGate>().release_flag();
                        emit_auth_state(
                            &watcher_app,
                            AuthWindowStateEvent {
                                state: "error",
                                message: Some(err.to_string()),
                                snapshot: None,
                            },
                        );
                    }
                    return;
                }
            };

            let session_req = SessionImportRequest {
                sid: sid.clone(),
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
                    if finished.swap(true, Ordering::SeqCst) {
                        return;
                    }
                    if let Some(breaker) = watcher_app.try_state::<SilentAuthCircuitBreaker>() {
                        breaker.clear();
                    }
                    if let Some(win) = watcher_app.get_webview_window(AUTH_WINDOW_LABEL) {
                        let _ = win.close();
                    }
                    watcher_app.state::<InteractiveAuthGate>().release_flag();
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
                    return;
                }
                Err(err) => {
                    if watcher_app.get_webview_window(AUTH_WINDOW_LABEL).is_some()
                        && !finished.load(Ordering::SeqCst)
                    {
                        last_rejected_sid = Some(sid);
                        append_auth_trace(&format!(
                            "auth_candidate_verify_failed_keep_waiting err={err}"
                        ));
                        continue;
                    }
                    append_auth_trace(&format!("auth_complete_error err={err}"));
                    if !finished.swap(true, Ordering::SeqCst) {
                        watcher_app.state::<InteractiveAuthGate>().release_flag();
                        emit_auth_state(
                            &watcher_app,
                            AuthWindowStateEvent {
                                state: "error",
                                message: Some(err.to_string()),
                                snapshot: None,
                            },
                        );
                    }
                    return;
                }
            }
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
                    message: Some("登录等待超时，请重新打开原生登录窗口重试。".to_string()),
                    snapshot: None,
                },
            );
        }
    });

    Ok(())
}

pub async fn complete_native_login(
    app: AppHandle,
    payload: CompleteNativeLoginPayload,
    runtime: &DesktopRuntimeManager,
    auth_gate: &InteractiveAuthGate,
) -> Result<DesktopRuntimeSnapshot, String> {
    verify_terminal_origin(&payload.final_url, &payload.expected_coremail_url)
        .map_err(|e| e.to_string())?;
    let url_sid = extract_sid_from_url(&payload.final_url)
        .ok_or_else(|| "Terminal Coremail URL missing sid query parameter".to_string())?;
    if url_sid != payload.sid.trim() {
        return Err("Extracted sid does not match terminal Coremail URL".to_string());
    }

    let resource_dir = app.path().resource_dir().ok();
    let assets =
        resolve_bundled_sidecar_paths(resource_dir.as_deref()).map_err(|e| e.to_string())?;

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
    if let Some(breaker) = app.try_state::<SilentAuthCircuitBreaker>() {
        breaker.clear();
    }

    if let Some(auth_win) = app.get_webview_window(AUTH_WINDOW_LABEL) {
        let _ = auth_win.close();
    }
    auth_gate.release_flag();

    if let Some(main_win) = app.get_webview_window("main") {
        navigate_main_to_webui(&app, runtime);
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

/// Split a stored `Cookie:` header into `(name, value)` pairs. Values may
/// contain `=` (base64 tokens do), so only the first separator counts.
pub fn parse_cookie_header(cookie_string: &str) -> Vec<(String, String)> {
    cookie_string
        .split(';')
        .filter_map(|pair| {
            let pair = pair.trim();
            let (name, value) = pair.split_once('=')?;
            let name = name.trim();
            if name.is_empty() {
                return None;
            }
            Some((name.to_string(), value.trim().to_string()))
        })
        .collect()
}

/// Decides whether a cookie from the saved session mirror should be seeded
/// into the OS WebView cookie store. Only missing/expired session-id cookies
/// are seeded so persistent device-trust, remember-me, and non-HttpOnly
/// cookies managed by WKWebView/WebView2 are never clobbered.
pub fn should_seed_cookie(name: &str, existing_valid_names: &HashSet<String>) -> bool {
    is_coremail_session_cookie_name(name) && !existing_valid_names.contains(name.trim())
}

/// Seed the OS WebView cookie store from the saved session mirror so silent
/// renewal can still harvest the HttpOnly `Coremail.sid` after an app restart.
///
/// Only seeds missing/expired `Coremail.sid` / `sid` cookies and never
/// overwrites persistent non-SID cookies (such as 30-day device-trust or
/// remember-me cookies). Returns the number of cookies accepted by the WebView.
/// Never logs cookie names or values.
pub fn seed_cookie_store_from_saved_session(
    win: &tauri::WebviewWindow,
    data_dir: &std::path::Path,
    coremail_url: &str,
) -> usize {
    let Ok(parsed_url) = Url::parse(coremail_url) else {
        return 0;
    };
    let Some(host) = parsed_url.host_str() else {
        return 0;
    };
    let session_path = data_dir.join("data").join("api-session.json");
    let Ok(raw) = fs::read_to_string(&session_path) else {
        return 0;
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return 0;
    };
    let Some(cookie_string) = value.get("cookieString").and_then(|v| v.as_str()) else {
        return 0;
    };
    let now = now_epoch_secs();
    let existing_valid_names: HashSet<String> = win
        .cookies_for_url(parsed_url.clone())
        .unwrap_or_default()
        .into_iter()
        .filter(|cookie| {
            cookie
                .expires_datetime()
                .map(|dt| dt.unix_timestamp() > now)
                .unwrap_or(true)
        })
        .map(|cookie| cookie.name().trim().to_string())
        .collect();
    let secure = parsed_url.scheme() == "https";
    let mut injected = 0;
    for (name, cookie_value) in parse_cookie_header(cookie_string) {
        if !should_seed_cookie(&name, &existing_valid_names) {
            continue;
        }
        let mut cookie = tauri::webview::Cookie::new(name, cookie_value);
        cookie.set_domain(host.to_string());
        cookie.set_path("/");
        cookie.set_secure(secure);
        cookie.set_http_only(true);
        if win.set_cookie(cookie).is_ok() {
            injected += 1;
        }
    }
    injected
}

/// Cookie names that carry a Coremail session id. Mirrors what
/// [`crate::auth_webview::extract_sid_from_cookies`] accepts as a session.
pub fn is_coremail_session_cookie_name(name: &str) -> bool {
    let trimmed = name.trim();
    trimmed == "Coremail.sid" || trimmed == "sid"
}

/// Deletes previously stored Coremail session cookies from the shared OS
/// WebView cookie store before an interactive login window opens.
///
/// Both the startup seed ([`seed_cookie_store_from_saved_session`]) and earlier
/// interactive logins leave an unexpired `Coremail.sid` cookie behind. The
/// login watchers treat any unexpired SID on the Coremail origin as a finished
/// login, so that stale cookie closed the login window almost immediately and
/// the import failed API verification. Clearing it first means only a fresh
/// login can be harvested. Returns the number of cookies removed.
pub fn clear_stale_coremail_session_cookies(app: &AppHandle, target: &Url) -> usize {
    let Some(win) = app
        .get_webview_window("main")
        .or_else(|| app.get_webview_window(AUTH_WINDOW_LABEL))
    else {
        return 0;
    };
    let Ok(cookies) = win.cookies_for_url(target.clone()) else {
        return 0;
    };
    let mut cleared = 0;
    for cookie in cookies {
        if !is_coremail_session_cookie_name(cookie.name()) {
            continue;
        }
        if win.delete_cookie(cookie).is_ok() {
            cleared += 1;
        }
    }
    cleared
}

/// Harvests terminal URL `sid` and HttpOnly/Secure cookies directly from the native OS WebView
/// cookie store (`WKHTTPCookieStore` on macOS / `ICoreWebView2CookieManager` on Windows),
/// starts the Node 24 LTS Sidecar (Scheme B), imports the session, and navigates `main` to WebUI.
pub async fn harvest_native_login_from_auth_window(
    app: AppHandle,
    payload: HarvestNativeLoginPayload,
    runtime: &DesktopRuntimeManager,
    auth_gate: &InteractiveAuthGate,
) -> Result<DesktopRuntimeSnapshot, String> {
    let _auth_win = app
        .get_webview_window(AUTH_WINDOW_LABEL)
        .ok_or_else(|| "Coremail login window is not open".to_string())?;

    let (current_url_str, entries) =
        read_auth_window_state_on_main_thread(&app, &payload.expected_coremail_url)
            .await
            .ok_or_else(|| "Failed to read OS WebView auth window state".to_string())?;

    verify_terminal_origin(&current_url_str, &payload.expected_coremail_url)
        .map_err(|e| e.to_string())?;

    let now = now_epoch_secs();
    let cookie_string =
        filter_and_format_cookies_for_origin(&entries, &payload.expected_coremail_url, now)
            .map_err(|e| e.to_string())?;
    let sid = extract_sid_from_url(&current_url_str)
        .or_else(|| extract_sid_from_cookies(&entries, &payload.expected_coremail_url, now))
        .ok_or_else(|| {
            "Coremail login has not completed yet (missing sid in URL and cookies)".to_string()
        })?;

    let resource_dir = app.path().resource_dir().ok();
    let assets =
        resolve_bundled_sidecar_paths(resource_dir.as_deref()).map_err(|e| e.to_string())?;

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
    if let Some(breaker) = app.try_state::<SilentAuthCircuitBreaker>() {
        breaker.clear();
    }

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
        navigate_main_to_webui(&app, runtime);
        let _ = main_win.show();
        let _ = main_win.set_focus();
    }

    Ok(snapshot)
}

/// Evaluates a single poll snapshot from the hidden silent-renewal WebView.
///
/// Only accepts a freshly issued session id on the expected Coremail origin
/// that differs from `stale_sid` (the session id that was already rejected by
/// the API before renewal started). Returns `None` while the page is still
/// redirecting or waiting on device-trust SSO.
fn evaluate_silent_auth_poll(
    current_url: &str,
    entries: &[CookieEntry],
    expected_coremail_url: &str,
    stale_sid: Option<&str>,
    account_hint: Option<String>,
    now_epoch_secs: i64,
) -> Option<BrokerAuthSuccess> {
    if !is_authenticated_terminal_url(current_url, expected_coremail_url) {
        return None;
    }
    let cookie_string =
        filter_and_format_cookies_for_origin(entries, expected_coremail_url, now_epoch_secs)
            .ok()?;
    let sid = extract_sid_from_url(current_url)
        .or_else(|| extract_sid_from_cookies(entries, expected_coremail_url, now_epoch_secs))?;
    if stale_sid.is_some_and(|old| !old.is_empty() && sid == old) {
        return None;
    }
    Some(BrokerAuthSuccess {
        ok: true,
        sid,
        cookie_string,
        auth: None,
        final_url: current_url.to_string(),
        extracted_account: account_hint,
    })
}

/// Builds a strictly scoped one-shot IIFE to submit the Coremail login form
/// inside the hidden silent-renewal WebView. Credentials are JSON-escaped and
/// never attached to `window`; graphical captcha or SMS verification pages are
/// left untouched.
fn build_silent_autologin_script(account: &str, password: &str) -> String {
    let account_json = serde_json::to_string(account).unwrap_or_else(|_| "\"\"".to_string());
    let password_json = serde_json::to_string(password).unwrap_or_else(|_| "\"\"".to_string());
    format!(
        r##"(() => {{
  const isVisible = (el) => Boolean(el && el.offsetParent !== null);
  if (isVisible(document.querySelector(".sms-verify-wrap"))) return;
  if (isVisible(document.querySelector("input.j-vc-verify-code"))) return;
  const uid = document.querySelector("#uid");
  const pwd = document.querySelector("#fakePassword");
  const submit = document.querySelector("button.j-submit");
  if (!uid || !pwd || !submit) return;
  const emit = (el) => {{
    el.dispatchEvent(new Event("input", {{ bubbles: true }}));
    el.dispatchEvent(new Event("change", {{ bubbles: true }}));
  }};
  uid.value = {account_json};
  emit(uid);
  pwd.value = {password_json};
  emit(pwd);
  for (const selector of ["input#saveUsername", "input.j-authorize-device"]) {{
    const box = document.querySelector(selector);
    if (box && !box.checked) box.click();
  }}
  submit.click();
}})();"##
    )
}

const SILENT_TRUST_DEVICE_SCRIPT: &str = r#"(() => {
  const isVisible = (el) => Boolean(el && el.offsetParent !== null);
  if (isVisible(document.querySelector(".sms-verify-wrap"))) return;
  if (isVisible(document.querySelector("input.j-vc-verify-code"))) return;
  if (isVisible(document.querySelector("input.j-verify-cell-code"))) return;
  const trust = document.querySelector("input.j-trust");
  if (trust && isVisible(trust)) trust.click();
})();"#;

fn eval_silent_window_script(app: &AppHandle, script: String) {
    let app_clone = app.clone();
    let _ = run_on_main_thread_blocking(app, MAIN_THREAD_OP_TIMEOUT, move || {
        if let Some(win) = app_clone.get_webview_window(SILENT_AUTH_WINDOW_LABEL) {
            let _ = win.eval(&script);
        }
    });
}

/// Ensures the hidden silent-renewal WebView is always closed on exit.
struct SilentWindowGuard {
    app: AppHandle,
}

impl Drop for SilentWindowGuard {
    fn drop(&mut self) {
        let app = self.app.clone();
        let _ = self.app.run_on_main_thread(move || {
            if let Some(win) = app.get_webview_window(SILENT_AUTH_WINDOW_LABEL) {
                let _ = win.close();
            }
        });
    }
}

/// Reads the current Coremail session id (if any) from the shared cookie store
/// without clearing it, so silent renewal can reject re-harvesting the same
/// expired SID. Never logs the SID value.
fn snapshot_existing_session_sid(app: &AppHandle, target: &Url, expected_url: &str) -> Option<String> {
    let app_clone = app.clone();
    let target_clone = target.clone();
    let expected_owned = expected_url.to_string();
    run_on_main_thread_blocking(app, MAIN_THREAD_OP_TIMEOUT, move || {
        let win = app_clone
            .get_webview_window("main")
            .or_else(|| app_clone.get_webview_window(AUTH_WINDOW_LABEL))?;
        let cookies = win.cookies_for_url(target_clone.clone()).ok()?;
        let fallback_host = target_clone.host_str().unwrap_or("");
        let entries = convert_tauri_cookies(&cookies, fallback_host);
        extract_sid_from_cookies(&entries, &expected_owned, now_epoch_secs())
    })
    .flatten()
}

/// Deletes stale Coremail session cookies on the platform main thread, leaving
/// device-trust / SSO / remember-me cookies intact.
fn clear_stale_coremail_session_cookies_sync(app: &AppHandle, target: &Url) -> usize {
    let app_clone = app.clone();
    let target_clone = target.clone();
    run_on_main_thread_blocking(app, MAIN_THREAD_OP_TIMEOUT, move || {
        clear_stale_coremail_session_cookies(&app_clone, &target_clone)
    })
    .unwrap_or(0)
}

/// Live Tauri-backed `AuthBrokerHandler` serving `POST /internal/coremail-auth` over UDS/Named Pipe.
///
/// - `AuthMode::Silent`: clears the already-rejected `Coremail.sid` cookie (keeping
///   device-trust/SSO cookies intact), opens a hidden OS WebView against `coremail_url`
///   with no focus steal or auto-click script, and waits up to `SILENT_RENEW_TIMEOUT`
///   for a fresh session id on the expected origin; returns `409 AUTH_INTERACTIVE_REQUIRED`
///   when Coremail requires interactive login/2FA.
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
        let now = now_epoch_secs();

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

    fn handle_silent_renewal(
        &self,
        target_url: &Url,
        expected_url_str: &str,
        account_hint: Option<String>,
    ) -> Result<BrokerAuthSuccess, AuthBrokerError> {
        if self.app.get_webview_window(AUTH_WINDOW_LABEL).is_some() {
            append_auth_trace("silent_auth_skipped reason=interactive_window_open");
            return Err(AuthBrokerError::InteractiveInProgress);
        }

        let auth_gate = self.app.state::<InteractiveAuthGate>();
        let _gate_guard = auth_gate.try_enter_silent()?;
        let started = std::time::Instant::now();

        if auth_gate.is_silent_preempted() {
            append_auth_trace("silent_auth_aborted reason=preempted_before_start");
            return Err(AuthBrokerError::InteractiveInProgress);
        }

        let stale_sid = snapshot_existing_session_sid(&self.app, target_url, expected_url_str);
        let cleared = clear_stale_coremail_session_cookies_sync(&self.app, target_url);
        append_auth_trace(&format!(
            "silent_auth_start cleared={cleared} had_stale_sid={}",
            stale_sid.is_some()
        ));

        let app_for_build = self.app.clone();
        let target_for_build = target_url.clone();
        let build_result = run_on_main_thread_blocking(
            &self.app,
            MAIN_THREAD_OP_TIMEOUT,
            move || -> Result<(), String> {
                if let Some(existing) = app_for_build.get_webview_window(SILENT_AUTH_WINDOW_LABEL) {
                    let _ = existing.close();
                }
                #[allow(unused_mut)]
                let mut builder = WebviewWindowBuilder::new(
                    &app_for_build,
                    SILENT_AUTH_WINDOW_LABEL,
                    WebviewUrl::External(target_for_build),
                )
                .title(format!("{} — 会话续期", crate::brand::DISPLAY_NAME))
                .inner_size(980.0, 720.0)
                .visible(false)
                .focused(false)
                .skip_taskbar(true);
                #[cfg(target_os = "windows")]
                {
                    builder = builder
                        .data_directory(crate::auth_webview::resolve_windows_webview2_profile_dir());
                }
                builder.build().map(|_| ()).map_err(|e| e.to_string())
            },
        );
        match build_result {
            Some(Ok(())) => {}
            Some(Err(err)) => {
                append_auth_trace(&format!("silent_auth_build_error err={err}"));
                return Err(AuthBrokerError::NetworkUnreachable(err));
            }
            None => {
                append_auth_trace("silent_auth_build_error err=main_thread_timeout");
                return Err(AuthBrokerError::NetworkUnreachable(
                    "main thread timed out creating silent renewal WebView".to_string(),
                ));
            }
        }
        let _window_guard = SilentWindowGuard {
            app: self.app.clone(),
        };

        let data_dir = crate::ipc_server::resolve_desktop_local_dir();
        let breaker = self.app.try_state::<SilentAuthCircuitBreaker>();
        let mut submitted = false;
        let mut submitted_at: Option<std::time::Instant> = None;
        let mut submitted_fingerprint: Option<[u64; 2]> = None;
        let mut trust_clicked = false;
        let deadline = started + SILENT_RENEW_TIMEOUT;
        while std::time::Instant::now() < deadline {
            if auth_gate.is_silent_preempted() {
                append_auth_trace(&format!(
                    "silent_auth_aborted reason=preempted_by_interactive elapsed_ms={}",
                    started.elapsed().as_millis()
                ));
                return Err(AuthBrokerError::InteractiveInProgress);
            }
            std::thread::sleep(SILENT_RENEW_POLL_INTERVAL);
            if auth_gate.is_silent_preempted() {
                append_auth_trace(&format!(
                    "silent_auth_aborted reason=preempted_by_interactive elapsed_ms={}",
                    started.elapsed().as_millis()
                ));
                return Err(AuthBrokerError::InteractiveInProgress);
            }
            let Some((current_url_str, entries)) =
                read_webview_state_sync(&self.app, SILENT_AUTH_WINDOW_LABEL)
            else {
                continue;
            };
            let now = now_epoch_secs();
            if let Some(success) = evaluate_silent_auth_poll(
                &current_url_str,
                &entries,
                expected_url_str,
                stale_sid.as_deref(),
                account_hint.clone(),
                now,
            ) {
                if let Some(cb) = breaker.as_ref() {
                    cb.clear();
                }
                append_auth_trace(&format!(
                    "silent_auth_state=completed submitted={submitted} elapsed_ms={} cleared={cleared}",
                    started.elapsed().as_millis()
                ));
                return Ok(success);
            }

            if !submitted
                && started.elapsed() >= SILENT_AUTOLOGIN_DELAY
                && verify_terminal_origin(&current_url_str, expected_url_str).is_ok()
                && !is_two_factor_or_login_transition_url(&current_url_str)
            {
                if let Some((service, account)) =
                    resolve_mail_credential_target(&data_dir, account_hint.as_deref())
                {
                    if let Some(password) = read_mail_password_from_os_keychain(&service, &account)
                    {
                        let fp = breaker
                            .as_ref()
                            .map(|cb| cb.fingerprint(&service, &account, &password));
                        if fp.is_some_and(|val| breaker.as_ref().is_some_and(|cb| cb.is_blocked(val)))
                        {
                            append_auth_trace("silent_auth_skipped reason=credential_circuit_open");
                        } else {
                            let script = build_silent_autologin_script(&account, &password);
                            eval_silent_window_script(&self.app, script);
                            submitted = true;
                            submitted_at = Some(std::time::Instant::now());
                            submitted_fingerprint = fp;
                            append_auth_trace("silent_auth_autologin_submitted");
                        }
                    }
                }
            } else if submitted
                && !trust_clicked
                && verify_terminal_origin(&current_url_str, expected_url_str).is_ok()
            {
                eval_silent_window_script(&self.app, SILENT_TRUST_DEVICE_SCRIPT.to_string());
                trust_clicked = true;
            }

            if submitted
                && submitted_at.is_some_and(|t| t.elapsed() >= SILENT_SUBMIT_FAIL_WAIT)
                && !is_two_factor_or_login_transition_url(&current_url_str)
                && !is_authenticated_terminal_url(&current_url_str, expected_url_str)
            {
                if let (Some(cb), Some(fp)) = (breaker.as_ref(), submitted_fingerprint) {
                    cb.record_rejection(fp);
                    append_auth_trace("silent_auth_credential_circuit_opened");
                }
                append_auth_trace(&format!(
                    "silent_auth_state=interactive_required submitted=true elapsed_ms={} cleared={cleared}",
                    started.elapsed().as_millis()
                ));
                return Err(AuthBrokerError::InteractiveRequired);
            }
        }

        if submitted {
            if let Some((current_url_str, _)) =
                read_webview_state_sync(&self.app, SILENT_AUTH_WINDOW_LABEL)
            {
                if !is_two_factor_or_login_transition_url(&current_url_str)
                    && !is_authenticated_terminal_url(&current_url_str, expected_url_str)
                {
                    if let (Some(cb), Some(fp)) = (breaker.as_ref(), submitted_fingerprint) {
                        cb.record_rejection(fp);
                        append_auth_trace("silent_auth_credential_circuit_opened");
                    }
                }
            }
        }

        append_auth_trace(&format!(
            "silent_auth_state=interactive_required submitted={submitted} elapsed_ms={} cleared={cleared}",
            started.elapsed().as_millis()
        ));
        Err(AuthBrokerError::InteractiveRequired)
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
        let target_url =
            Url::parse(expected_url_str).map_err(|_| AuthBrokerError::OriginMismatch {
                expected: expected_url_str.to_string(),
                actual: String::new(),
            })?;
        if target_url.scheme() != "https" && target_url.scheme() != "http" {
            return Err(AuthBrokerError::OriginMismatch {
                expected: expected_url_str.to_string(),
                actual: target_url.scheme().to_string(),
            });
        }

        if req.mode == AuthMode::Silent {
            return self.handle_silent_renewal(&target_url, expected_url_str, req.account_hint);
        }

        let auth_gate = self.app.state::<InteractiveAuthGate>();
        auth_gate.preempt_silent();
        let app_for_close = self.app.clone();
        let _ = run_on_main_thread_blocking(&self.app, MAIN_THREAD_OP_TIMEOUT, move || {
            if let Some(silent_win) = app_for_close.get_webview_window(SILENT_AUTH_WINDOW_LABEL) {
                let _ = silent_win.close();
            }
        });
        let _guard = auth_gate.try_enter()?;

        // Drop a stale SID (saved session or an earlier login) before the
        // interactive window loads so the harvest loop cannot mistake it for
        // a completed login and close the window before the user signs in.
        let cleared = clear_stale_coremail_session_cookies(&self.app, &target_url);
        if cleared > 0 {
            append_auth_trace(&format!(
                "auth_stale_session_cookies_cleared count={cleared}"
            ));
        }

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
            .title(format!("{} — Coremail 登录", crate::brand::DISPLAY_NAME))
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
        let header =
            filter_and_format_cookies_for_origin(&entries, &target, 1_700_000_000).unwrap();
        assert_eq!(header, "Coremail.sid=LIVE_SID_999");
    }

    #[test]
    fn parses_stored_cookie_header_without_truncating_values() {
        let pairs = parse_cookie_header("Coremail.sid=abc=def==; Coremail=xyz; ; broken");
        assert_eq!(pairs.len(), 2);
        assert_eq!(pairs[0], ("Coremail.sid".to_string(), "abc=def==".to_string()));
        assert_eq!(pairs[1], ("Coremail".to_string(), "xyz".to_string()));
    }

    #[test]
    fn stale_session_cookie_predicate_matches_only_session_ids() {
        assert!(is_coremail_session_cookie_name("Coremail.sid"));
        assert!(is_coremail_session_cookie_name(" sid "));
        assert!(!is_coremail_session_cookie_name("Coremail"));
        assert!(!is_coremail_session_cookie_name("Coremail.sid.extra"));
        assert!(!is_coremail_session_cookie_name(""));
    }

    #[test]
    fn silent_auth_poll_rejects_stale_sid_and_accepts_fresh_sid_on_origin() {
        let expected = "https://email.corp.local/coremail/index.jsp";
        let now = 1_700_000_000;
        let stale_entries = vec![CookieEntry {
            name: "Coremail.sid".to_string(),
            value: "OLD_EXPIRED_SID".to_string(),
            domain: "email.corp.local".to_string(),
            path: "/".to_string(),
            secure: true,
            http_only: true,
            expires_epoch_secs: Some(now + 3600),
        }];
        assert!(
            evaluate_silent_auth_poll(
                "https://email.corp.local/coremail/XT5/index.jsp?sid=OLD_EXPIRED_SID",
                &stale_entries,
                expected,
                Some("OLD_EXPIRED_SID"),
                Some("owner@example.test".to_string()),
                now,
            )
            .is_none()
        );

        let fresh_entries = vec![CookieEntry {
            name: "Coremail.sid".to_string(),
            value: "FRESH_RENEWED_SID".to_string(),
            domain: "email.corp.local".to_string(),
            path: "/".to_string(),
            secure: true,
            http_only: true,
            expires_epoch_secs: Some(now + 3600),
        }];
        let res = evaluate_silent_auth_poll(
            "https://email.corp.local/coremail/XT5/index.jsp?sid=FRESH_RENEWED_SID",
            &fresh_entries,
            expected,
            Some("OLD_EXPIRED_SID"),
            Some("owner@example.test".to_string()),
            now,
        )
        .expect("fresh SID on expected origin must succeed");
        assert_eq!(res.sid, "FRESH_RENEWED_SID");
        assert_eq!(res.cookie_string, "Coremail.sid=FRESH_RENEWED_SID");
        assert_eq!(res.extracted_account.as_deref(), Some("owner@example.test"));

        // Wrong origin must never be harvested even if a sid is present.
        assert!(
            evaluate_silent_auth_poll(
                "https://evil.local/coremail/XT5/index.jsp?sid=FRESH_RENEWED_SID",
                &fresh_entries,
                expected,
                Some("OLD_EXPIRED_SID"),
                None,
                now,
            )
            .is_none()
        );

        // 2FA transition pages must never be accepted even with a fresh SID.
        assert!(
            evaluate_silent_auth_poll(
                "https://email.corp.local/coremail/index.jsp?sid=FRESH_RENEWED_SID#verify",
                &fresh_entries,
                expected,
                Some("OLD_EXPIRED_SID"),
                None,
                now,
            )
            .is_none()
        );
    }

    #[test]
    fn seed_cookie_predicate_only_backfills_missing_session_id_cookies() {
        let mut existing = HashSet::new();
        existing.insert("Coremail".to_string());
        assert!(should_seed_cookie("Coremail.sid", &existing));
        assert!(should_seed_cookie("sid", &existing));
        assert!(!should_seed_cookie("Coremail", &existing));
        assert!(!should_seed_cookie("CoremailReferer", &existing));

        existing.insert("Coremail.sid".to_string());
        assert!(!should_seed_cookie("Coremail.sid", &existing));
    }

    #[test]
    fn silent_auth_circuit_breaker_blocks_rejected_secret_until_rotated_or_cleared() {
        let breaker = SilentAuthCircuitBreaker::default();
        let old_fp = breaker.fingerprint("svc", "user@example.test", "old-pw");
        let new_fp = breaker.fingerprint("svc", "user@example.test", "new-pw");
        assert!(!breaker.is_blocked(old_fp));
        breaker.record_rejection(old_fp);
        assert!(breaker.is_blocked(old_fp));
        assert!(!breaker.is_blocked(new_fp));
        breaker.clear();
        assert!(!breaker.is_blocked(old_fp));
    }

    #[test]
    fn silent_autologin_script_escapes_credentials_and_avoids_globals() {
        let script = build_silent_autologin_script(
            "user\"@example.test",
            "p'w\"\\`$(alert(1))",
        );
        assert!(script.contains(r#"uid.value = "user\"@example.test";"#));
        assert!(script.contains(r#"pwd.value = "p'w\"\\`$(alert(1))";"#));
        assert!(!script.contains("window.__"));
        assert!(script.contains("j-authorize-device"));
        assert!(script.contains("saveUsername"));
        assert!(script.contains(".sms-verify-wrap"));
        assert!(script.contains("input.j-vc-verify-code"));
    }
}
