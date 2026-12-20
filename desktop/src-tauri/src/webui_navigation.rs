//! WebUI navigation and the exact-origin Tauri remote capability.
//!
//! The main window may only navigate to this shell's own loopback WebUI, and
//! only the exact loopback origin granted once at runtime may invoke the
//! privileged desktop command allowlist. Everything else stays local-only.

use crate::state_machine::DesktopRuntimeManager;
use std::sync::Mutex;
use tauri::{AppHandle, Manager};
use url::Url;

pub const WEBUI_REMOTE_CAPABILITY_IDENTIFIER: &str = "desktop-webui-origin";

/// Privileged commands the sidecar WebUI may call after the main window has
/// navigated to this process's own loopback origin. Mirrors the app-command
/// subset of `capabilities/default.json`; plugin capabilities stay local-only.
pub const WEBUI_REMOTE_PERMISSIONS: &[&str] = &[
    "core:default",
    "allow-get-desktop-runtime-status",
    "allow-save-public-product-profile",
    "allow-enter-desktop-webui",
    "allow-confirm-legacy-cli-takeover",
    "allow-open-coremail-login-webview",
    "allow-complete-native-login",
    "allow-harvest-native-login-from-auth-window",
    "allow-get-desktop-preferences",
    "allow-set-tray-enabled",
    "allow-set-autostart-enabled",
    "allow-set-notifications-enabled",
    "allow-set-onboarding-completed",
    "allow-export-sanitized-diagnostics",
    "allow-get-cli-wrapper-status",
    "allow-install-cli-wrapper",
    "allow-renew-cli-wrapper",
    "allow-uninstall-cli-wrapper",
];

/// Exact loopback origin granted at runtime (if any); the remote capability is
/// never widened to a second origin within one shell process.
static WEBUI_REMOTE_CAPABILITY_ORIGIN: Mutex<Option<String>> = Mutex::new(None);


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


#[cfg(test)]
mod tests {
    use super::*;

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
        let allow_count = permissions.iter().filter(|p| p.starts_with("allow-")).count();
        let expected_allow_count = WEBUI_REMOTE_PERMISSIONS
            .iter()
            .filter(|p| p.starts_with("allow-"))
            .count();
        assert_eq!(
            allow_count, expected_allow_count,
            "the allowlist must stay limited to the desktop shell commands"
        );
    }
}
