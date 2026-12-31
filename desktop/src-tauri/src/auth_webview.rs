//! Native WebView AuthBroker for Coremail login & silent renewal (Scheme B).
//!
//! Architecture invariants:
//! - Uses a single persistent WebView storage partition (Windows `%LOCALAPPDATA%\Zy-Mail\webview2-auth`
//!   / macOS persistent `WKWebsiteDataStore`) so `j-authorize-device` 30-day device trust survives.
//! - Primary completion detection is protocol-level: terminal Origin match + `sid=` in URL +
//!   HttpOnly cookies + session probe; `DOM_PROBE_SCRIPT` is top-frame-only optional UX helper.
//! - Maps all `src/auth/auth-broker-client.js` error codes (`401/403/409/499/503/504`) and destroys
//!   the login window only AFTER credential extraction & import/IPC reply completes (or on timeout).

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use thiserror::Error;
use url::Url;

pub const INTERACTIVE_TIMEOUT: Duration = Duration::from_secs(300);
pub const SILENT_TIMEOUT: Duration = Duration::from_secs(35);
pub const COREMAIL_AUTH_STORAGE_PREFIX: &str = "Coremail.auth.";

/// Top-frame-only UX helper script (never trusted as sole auth completion signal).
/// Watches DOM updates after load so Coremail's client-rendered 2FA/login
/// checkboxes ("trust this device" and "remember username") are checked once
/// while preserving any subsequent manual toggle by the user.
pub const DOM_PROBE_SCRIPT: &str = r#"
(() => {
  if (window !== window.top) return null;
  const authEntries = {};
  try {
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith("Coremail.auth.")) {
        authEntries[k] = window.localStorage.getItem(k);
      }
    }
  } catch {}
  const autoCheck = () => {
    try {
      for (const selector of ["input.j-authorize-device", "input#saveUsername"]) {
        const el = document.querySelector(selector);
        if (!el || el.dataset.zymailAutoChecked === "1") continue;
        el.dataset.zymailAutoChecked = "1";
        if (!el.checked) el.click();
      }
    } catch {}
  };
  autoCheck();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", autoCheck, { once: true });
  }
  try {
    if (typeof MutationObserver === "function") {
      const root = document.documentElement || document.body;
      if (root) {
        const observer = new MutationObserver(autoCheck);
        observer.observe(root, { childList: true, subtree: true });
      }
    }
  } catch {}
  return { url: window.location.href, authEntries };
})();
"#;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AuthMode {
    Silent,
    Interactive,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrokerAuthRequest {
    pub mode: AuthMode,
    #[serde(default)]
    pub account_hint: Option<String>,
    #[serde(default)]
    pub coremail_url: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
    pub request_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrokerAuthSuccess {
    pub ok: bool,
    pub sid: String,
    pub cookie_string: String,
    pub auth: Option<String>,
    pub final_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extracted_account: Option<String>,
}

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum AuthBrokerError {
    #[error("401 AUTH_BROKER_UNAUTHORIZED")]
    Unauthorized,
    #[error("403 COREMAIL_ORIGIN_MISMATCH: expected {expected}, got {actual}")]
    OriginMismatch { expected: String, actual: String },
    #[error("409 AUTH_INTERACTIVE_REQUIRED")]
    InteractiveRequired,
    #[error("409 AUTH_INTERACTIVE_IN_PROGRESS")]
    InteractiveInProgress,
    #[error("499 AUTH_CANCELLED")]
    Cancelled,
    #[error("503 AUTH_NETWORK_UNREACHABLE: {0}")]
    NetworkUnreachable(String),
    #[error("504 AUTH_TIMEOUT")]
    Timeout,
}

impl AuthBrokerError {
    pub fn http_status_and_code(&self) -> (u16, &'static str) {
        match self {
            Self::Unauthorized => (401, "AUTH_BROKER_UNAUTHORIZED"),
            Self::OriginMismatch { .. } => (403, "COREMAIL_ORIGIN_MISMATCH"),
            Self::InteractiveRequired => (409, "AUTH_INTERACTIVE_REQUIRED"),
            Self::InteractiveInProgress => (409, "AUTH_INTERACTIVE_IN_PROGRESS"),
            Self::Cancelled => (499, "AUTH_CANCELLED"),
            Self::NetworkUnreachable(_) => (503, "AUTH_NETWORK_UNREACHABLE"),
            Self::Timeout => (504, "AUTH_TIMEOUT"),
        }
    }
}

/// Resolves the persistent WebView2 UserDataFolder on Windows (`%LOCALAPPDATA%\Zy-Mail\webview2-auth`).
pub fn resolve_windows_webview2_profile_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    base.join("Zy-Mail").join("webview2-auth")
}

/// Strictly compares `scheme + host + port` for terminal credential harvesting.
pub fn verify_terminal_origin(
    final_url: &str,
    expected_coremail_url: &str,
) -> Result<(), AuthBrokerError> {
    let actual = Url::parse(final_url).map_err(|_| AuthBrokerError::OriginMismatch {
        expected: expected_coremail_url.to_string(),
        actual: final_url.to_string(),
    })?;
    let expected =
        Url::parse(expected_coremail_url).map_err(|_| AuthBrokerError::OriginMismatch {
            expected: expected_coremail_url.to_string(),
            actual: final_url.to_string(),
        })?;
    if actual.origin() != expected.origin() {
        return Err(AuthBrokerError::OriginMismatch {
            expected: expected.origin().ascii_serialization(),
            actual: actual.origin().ascii_serialization(),
        });
    }
    Ok(())
}

/// Returns true when the URL represents an intermediate login or 2FA verification
/// page (for example `/coremail/index.jsp?sid=...#verify`), even if `sid=` is
/// already present in the query string.
pub fn is_two_factor_or_login_transition_url(url_str: &str) -> bool {
    let Ok(parsed) = Url::parse(url_str) else {
        return true;
    };
    let path = parsed.path().to_ascii_lowercase();
    let fragment = parsed.fragment().unwrap_or("").to_ascii_lowercase();
    if path.contains("/login") || path.contains("/auth/") || path.ends_with("/auth") {
        return true;
    }
    let frag_markers = [
        "verify",
        "twofactor",
        "two-factor",
        "two_factor",
        "sms",
        "2fa",
        "secondfactor",
        "otp",
    ];
    if frag_markers.iter().any(|marker| fragment.contains(marker)) {
        return true;
    }
    if let Some(query) = parsed.query() {
        let lower_query = query.to_ascii_lowercase();
        if lower_query.contains("verify=1") || lower_query.contains("action=login") {
            return true;
        }
    }
    false
}

/// Returns true only when `url_str` is on the expected Coremail origin, is not
/// in a login/2FA transition state, and either sits under a Coremail mail app
/// path (`/XT5/`, `/XJS/`, `/coremail/s/`) or carries a `sid=` token.
pub fn is_authenticated_terminal_url(url_str: &str, expected_coremail_url: &str) -> bool {
    if verify_terminal_origin(url_str, expected_coremail_url).is_err() {
        return false;
    }
    if is_two_factor_or_login_transition_url(url_str) {
        return false;
    }
    let Ok(parsed) = Url::parse(url_str) else {
        return false;
    };
    let path_lower = parsed.path().to_ascii_lowercase();
    let in_mail_app = path_lower.contains("/xt5/")
        || path_lower.contains("/xjs/")
        || path_lower.contains("/coremail/s/");
    in_mail_app || extract_sid_from_url(url_str).is_some()
}

/// Extracts `sid=` from the authenticated Coremail URL query or fragment.
pub fn extract_sid_from_url(url_str: &str) -> Option<String> {
    let parsed = Url::parse(url_str).ok()?;
    for (k, v) in parsed.query_pairs() {
        if k == "sid" && !v.trim().is_empty() {
            return Some(v.into_owned());
        }
    }
    if let Some(frag) = parsed.fragment() {
        let query_part = frag.split_once('?').map(|(_, q)| q).unwrap_or(frag);
        for (k, v) in url::form_urlencoded::parse(query_part.as_bytes()) {
            if k == "sid" && !v.trim().is_empty() {
                return Some(v.into_owned());
            }
        }
    }
    None
}

/// Extracts `(extracted_account, auth_value)` from `localStorage["Coremail.auth.<email>"]` entries.
pub fn extract_account_and_auth<'a, I>(entries: I) -> (Option<String>, Option<String>)
where
    I: IntoIterator<Item = (&'a str, &'a str)>,
{
    for (key, value) in entries {
        if let Some(account) = key.strip_prefix(COREMAIL_AUTH_STORAGE_PREFIX) {
            let trimmed = account.trim().to_lowercase();
            if !trimmed.is_empty() && trimmed.contains('@') {
                return (Some(trimmed), Some(value.to_string()));
            }
        }
    }
    (None, None)
}

/// Single-flight lock preventing concurrent interactive login windows (`409 AUTH_INTERACTIVE_IN_PROGRESS`),
/// while allowing user-initiated interactive login to preempt background silent renewal.
#[derive(Default, Debug)]
pub struct InteractiveAuthGate {
    in_flight: AtomicBool,
    silent_in_flight: AtomicBool,
    silent_preempted: AtomicBool,
}

impl InteractiveAuthGate {
    pub fn try_acquire_flag(&self) -> Result<(), AuthBrokerError> {
        self.preempt_silent();
        if self
            .in_flight
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err(AuthBrokerError::InteractiveInProgress);
        }
        Ok(())
    }

    pub fn release_flag(&self) {
        self.in_flight.store(false, Ordering::SeqCst);
    }

    pub fn is_interactive_in_flight(&self) -> bool {
        self.in_flight.load(Ordering::SeqCst)
    }

    pub fn try_enter(&self) -> Result<InteractiveAuthGuard<'_>, AuthBrokerError> {
        self.try_acquire_flag()?;
        Ok(InteractiveAuthGuard { gate: self })
    }

    /// Requests any in-flight background silent renewal to abort immediately so
    /// an explicit user click on "去登录" never fails with `409 AUTH_INTERACTIVE_IN_PROGRESS`.
    pub fn preempt_silent(&self) {
        self.silent_preempted.store(true, Ordering::SeqCst);
    }

    pub fn is_silent_preempted(&self) -> bool {
        self.silent_preempted.load(Ordering::SeqCst) || self.in_flight.load(Ordering::SeqCst)
    }

    pub fn try_enter_silent(&self) -> Result<SilentAuthGuard<'_>, AuthBrokerError> {
        if self.in_flight.load(Ordering::SeqCst) {
            return Err(AuthBrokerError::InteractiveInProgress);
        }
        if self
            .silent_in_flight
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err(AuthBrokerError::InteractiveInProgress);
        }
        self.silent_preempted.store(false, Ordering::SeqCst);
        if self.in_flight.load(Ordering::SeqCst) {
            self.silent_in_flight.store(false, Ordering::SeqCst);
            return Err(AuthBrokerError::InteractiveInProgress);
        }
        Ok(SilentAuthGuard { gate: self })
    }
}

#[derive(Debug)]
pub struct InteractiveAuthGuard<'a> {
    gate: &'a InteractiveAuthGate,
}

impl Drop for InteractiveAuthGuard<'_> {
    fn drop(&mut self) {
        self.gate.in_flight.store(false, Ordering::SeqCst);
    }
}

#[derive(Debug)]
pub struct SilentAuthGuard<'a> {
    gate: &'a InteractiveAuthGate,
}

impl Drop for SilentAuthGuard<'_> {
    fn drop(&mut self) {
        self.gate.silent_in_flight.store(false, Ordering::SeqCst);
    }
}

pub fn timeout_for_mode(mode: AuthMode) -> Duration {
    match mode {
        AuthMode::Interactive => INTERACTIVE_TIMEOUT,
        AuthMode::Silent => SILENT_TIMEOUT,
    }
}

/// Platform-neutral representation of a cookie extracted from WKHTTPCookieStore or WebView2.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CookieEntry {
    pub name: String,
    pub value: String,
    pub domain: String,
    pub path: String,
    pub secure: bool,
    pub http_only: bool,
    pub expires_epoch_secs: Option<i64>,
}

fn cookie_domain_matches(cookie_domain: &str, target_host: &str) -> bool {
    let cd = cookie_domain
        .trim()
        .trim_start_matches('.')
        .to_ascii_lowercase();
    let th = target_host.trim().to_ascii_lowercase();
    if cd.is_empty() || th.is_empty() {
        return false;
    }
    th == cd || th.ends_with(&format!(".{cd}"))
}

/// Filters extracted WebView cookies to the exact Coremail origin, drops expired cookies,
/// deduplicates by name, formats a `Cookie:` header string, and verifies `Coremail.sid` or `sid`.
pub fn filter_and_format_cookies_for_origin(
    cookies: &[CookieEntry],
    expected_coremail_url: &str,
    now_epoch_secs: i64,
) -> Result<String, AuthBrokerError> {
    let parsed =
        Url::parse(expected_coremail_url).map_err(|_| AuthBrokerError::OriginMismatch {
            expected: expected_coremail_url.to_string(),
            actual: String::new(),
        })?;
    let target_host = parsed.host_str().unwrap_or("");
    let is_https = parsed.scheme() == "https";

    let mut by_name: std::collections::BTreeMap<String, String> = std::collections::BTreeMap::new();
    for c in cookies {
        if c.name.trim().is_empty() {
            continue;
        }
        if !cookie_domain_matches(&c.domain, target_host) {
            continue;
        }
        if c.secure && !is_https {
            continue;
        }
        if let Some(exp) = c.expires_epoch_secs {
            if exp > 0 && exp <= now_epoch_secs {
                continue;
            }
        }
        by_name.insert(c.name.trim().to_string(), c.value.clone());
    }

    let has_sid_cookie = by_name.contains_key("Coremail.sid") || by_name.contains_key("sid");
    if !has_sid_cookie {
        return Err(AuthBrokerError::InteractiveRequired);
    }

    let joined = by_name
        .into_iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("; ");
    Ok(joined)
}

/// Extracts `Coremail.sid` (preferred) or `sid` from valid, unexpired origin cookies.
pub fn extract_sid_from_cookies(
    cookies: &[CookieEntry],
    expected_coremail_url: &str,
    now_epoch_secs: i64,
) -> Option<String> {
    let target = Url::parse(expected_coremail_url).ok()?;
    let target_host = target.host_str()?;
    let is_https = target.scheme() == "https";
    let mut fallback_sid: Option<String> = None;

    for c in cookies {
        let name = c.name.trim();
        if name != "Coremail.sid" && name != "sid" {
            continue;
        }
        if c.value.trim().is_empty() {
            continue;
        }
        if !cookie_domain_matches(&c.domain, target_host) {
            continue;
        }
        if c.secure && !is_https {
            continue;
        }
        if let Some(exp) = c.expires_epoch_secs {
            if exp > 0 && exp <= now_epoch_secs {
                continue;
            }
        }
        if name == "Coremail.sid" {
            return Some(c.value.trim().to_string());
        }
        fallback_sid = Some(c.value.trim().to_string());
    }

    fallback_sid
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_exact_terminal_origin_and_extracts_sid() {
        assert!(verify_terminal_origin(
            "https://mail.corp.example/coremail/XT5/index.jsp?sid=BAx123",
            "https://mail.corp.example/coremail/"
        )
        .is_ok());

        let err = verify_terminal_origin(
            "https://sso.corp.example/login?sid=BAx123",
            "https://mail.corp.example/coremail/",
        )
        .unwrap_err();
        assert_eq!(
            err.http_status_and_code(),
            (403, "COREMAIL_ORIGIN_MISMATCH")
        );

        assert_eq!(
            extract_sid_from_url(
                "https://mail.corp.example/coremail/XT5/index.jsp?sid=BAx123#mail"
            ),
            Some("BAx123".to_string())
        );
        assert_eq!(
            extract_sid_from_url(
                "https://mail.corp.example/coremail/XT5/index.jsp#/mail?sid=FRAG456"
            ),
            Some("FRAG456".to_string())
        );
    }

    #[test]
    fn extracts_coremail_auth_account_from_local_storage_prefix() {
        let entries = [
            ("other.key", "ignored"),
            ("Coremail.auth.Alice@Example.Com", "{\"token\":\"ok\"}"),
        ];
        let (account, auth) = extract_account_and_auth(entries);
        assert_eq!(account.as_deref(), Some("alice@example.com"));
        assert_eq!(auth.as_deref(), Some("{\"token\":\"ok\"}"));
    }

    #[test]
    fn enforces_single_flight_interactive_lock() {
        let gate = InteractiveAuthGate::default();
        let guard = gate.try_enter().unwrap();
        let err = gate.try_enter().unwrap_err();
        assert_eq!(
            err.http_status_and_code(),
            (409, "AUTH_INTERACTIVE_IN_PROGRESS")
        );
        assert_eq!(
            gate.try_enter_silent().unwrap_err().http_status_and_code(),
            (409, "AUTH_INTERACTIVE_IN_PROGRESS")
        );
        drop(guard);
        assert!(gate.try_enter().is_ok());
    }

    #[test]
    fn interactive_login_preempts_in_flight_silent_renewal() {
        let gate = InteractiveAuthGate::default();
        let silent_guard = gate.try_enter_silent().unwrap();
        assert!(!gate.is_silent_preempted());
        assert_eq!(
            gate.try_enter_silent().unwrap_err().http_status_and_code(),
            (409, "AUTH_INTERACTIVE_IN_PROGRESS")
        );

        // Explicit interactive login must never be blocked by a background silent renewal.
        let interactive_guard = gate.try_enter().unwrap();
        assert!(gate.is_silent_preempted());
        drop(silent_guard);
        assert!(gate.is_interactive_in_flight());
        drop(interactive_guard);
        assert!(gate.try_enter_silent().is_ok());
    }

    #[test]
    fn filters_origin_cookies_drops_expired_and_requires_coremail_sid() {
        let now = 1_700_000_000;
        let cookies = vec![
            CookieEntry {
                name: "Coremail.sid".into(),
                value: "SID_VALID_1".into(),
                domain: ".corp.example".into(),
                path: "/".into(),
                secure: true,
                http_only: true,
                expires_epoch_secs: Some(now + 3600),
            },
            CookieEntry {
                name: "other_domain".into(),
                value: "LEAK".into(),
                domain: "evil.example".into(),
                path: "/".into(),
                secure: true,
                http_only: false,
                expires_epoch_secs: None,
            },
            CookieEntry {
                name: "expired_tok".into(),
                value: "OLD".into(),
                domain: "mail.corp.example".into(),
                path: "/".into(),
                secure: true,
                http_only: true,
                expires_epoch_secs: Some(now - 10),
            },
        ];

        let formatted = filter_and_format_cookies_for_origin(
            &cookies,
            "https://mail.corp.example/coremail/",
            now,
        )
        .unwrap();
        assert_eq!(formatted, "Coremail.sid=SID_VALID_1");

        let missing_sid = filter_and_format_cookies_for_origin(
            &cookies[1..],
            "https://mail.corp.example/coremail/",
            now,
        )
        .unwrap_err();
        assert_eq!(
            missing_sid.http_status_and_code(),
            (409, "AUTH_INTERACTIVE_REQUIRED")
        );
    }

    #[test]
    fn extracts_sid_from_origin_cookies_when_present_and_unexpired() {
        let now = 1_700_000_000;
        let cookies = vec![
            CookieEntry {
                name: "sid".into(),
                value: "FALLBACK_SID".into(),
                domain: "mail.corp.example".into(),
                path: "/".into(),
                secure: true,
                http_only: true,
                expires_epoch_secs: Some(now + 600),
            },
            CookieEntry {
                name: "Coremail.sid".into(),
                value: "PRIMARY_SID".into(),
                domain: ".corp.example".into(),
                path: "/".into(),
                secure: true,
                http_only: true,
                expires_epoch_secs: Some(now + 600),
            },
        ];
        let target = format!("{scheme}://mail.corp.example/coremail/", scheme = "https");
        assert_eq!(
            extract_sid_from_cookies(&cookies, &target, now).as_deref(),
            Some("PRIMARY_SID")
        );
        assert_eq!(
            extract_sid_from_cookies(&cookies[..1], &target, now).as_deref(),
            Some("FALLBACK_SID")
        );
        assert_eq!(
            extract_sid_from_cookies(&cookies, &target, now + 1000),
            None
        );
    }

    #[test]
    fn distinguishes_authenticated_terminal_urls_from_two_factor_pages() {
        let expected = "https://mail.corp.example/coremail/index.jsp";
        assert!(!is_authenticated_terminal_url(
            "https://mail.corp.example/coremail/index.jsp",
            expected
        ));
        assert!(!is_authenticated_terminal_url(
            "https://mail.corp.example/coremail/index.jsp?sid=HALF123#verify",
            expected
        ));
        assert!(!is_authenticated_terminal_url(
            "https://mail.corp.example/coremail/index.jsp?sid=HALF123#sms",
            expected
        ));
        assert!(!is_authenticated_terminal_url(
            "https://mail.corp.example/coremail/login.jsp?sid=HALF123",
            expected
        ));
        assert!(!is_authenticated_terminal_url(
            "https://evil.example/coremail/XT5/index.jsp?sid=OK123",
            expected
        ));
        assert!(is_authenticated_terminal_url(
            "https://mail.corp.example/coremail/XT5/index.jsp?sid=OK123",
            expected
        ));
        assert!(is_authenticated_terminal_url(
            "https://mail.corp.example/coremail/XT5/index.jsp#mail.list",
            expected
        ));
        assert!(is_authenticated_terminal_url(
            "https://mail.corp.example/coremail/XJS/index.jsp",
            expected
        ));
        assert!(is_authenticated_terminal_url(
            "https://mail.corp.example/coremail/index.jsp?sid=FULL123#mail",
            expected
        ));
    }
}
