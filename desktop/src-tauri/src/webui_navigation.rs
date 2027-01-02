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
    "core:window:allow-start-dragging",
    "core:window:allow-minimize",
    "core:window:allow-toggle-maximize",
    "core:window:allow-close",
    "core:window:allow-is-maximized",
    "core:window:allow-is-fullscreen",
    "core:window:allow-is-focused",
    "core:window:allow-show",
    "allow-get-desktop-runtime-status",
    "allow-get-desktop-integration-status",
    "allow-retry-desktop-integration",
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
    "allow-set-auto-update-enabled",
    "allow-get-desktop-update-status",
    "allow-check-desktop-update",
    "allow-restart-to-apply-desktop-update",
    "allow-set-onboarding-completed",
    "allow-set-badge-mode",
    "allow-set-notification-privacy-mode",
    "allow-set-appearance-mode",
    "allow-set-dnd-until",
    "allow-sync-desktop-badge",
    "allow-dismiss-native-notifications",
    "allow-reveal-downloaded-file",
    "allow-read-dropped-attachment",
    "allow-quick-look-file",
    "allow-open-agent-install-page",
    "allow-export-sanitized-diagnostics",
    "allow-get-cli-wrapper-status",
    "allow-install-cli-wrapper",
    "allow-renew-cli-wrapper",
    "allow-uninstall-cli-wrapper",
];

/// What the main window should do with a top-level (or iframe) navigation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MainWindowNavigation {
    /// Own-shell content and the exact-granted WebUI origin stay in the window.
    Allow,
    /// Web and mail links leave the app and go to the system browser/mail handler.
    OpenExternal,
    /// Everything else (javascript:, file:, unknown schemes) is cancelled.
    Block,
}

/// Exact loopback origin granted at runtime (if any); the remote capability is
/// never widened to a second origin within one shell process.
static WEBUI_REMOTE_CAPABILITY_ORIGIN: Mutex<Option<String>> = Mutex::new(None);

fn is_bundled_shell_url(url: &Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        // Tauri's custom protocol is http://tauri.localhost on Windows.
        "http" | "https" => url.host_str() == Some("tauri.localhost"),
        _ => false,
    }
}

fn is_internal_frame_url(url: &Url) -> bool {
    // `on_navigation` covers subframes too. The WebUI renders mail and draft
    // previews in `<iframe srcdoc>` and sandboxed attachment frames, whose
    // initial navigations are about:srcdoc / about:blank.
    matches!(url.as_str(), "about:srcdoc" | "about:blank")
}

fn is_externally_openable_url(url: &Url) -> bool {
    match url.scheme() {
        "http" | "https" => url.host_str().is_some(),
        "mailto" | "tel" => !url.path().is_empty(),
        _ => false,
    }
}

fn classify_main_window_navigation_with_origin(
    url: &Url,
    granted_origin: Option<&str>,
) -> MainWindowNavigation {
    if is_bundled_shell_url(url) || is_internal_frame_url(url) {
        return MainWindowNavigation::Allow;
    }
    if granted_origin
        .is_some_and(|origin| loopback_origin_for_capability(url).as_deref() == Some(origin))
    {
        return MainWindowNavigation::Allow;
    }
    if is_externally_openable_url(url) {
        MainWindowNavigation::OpenExternal
    } else {
        MainWindowNavigation::Block
    }
}

/// Classifies a navigation against the exact WebUI origin granted for this
/// process. Nothing outside the bundled shell, that origin, or the two
/// internal iframe URLs may stay in the privileged main window.
pub fn classify_main_window_navigation(url: &Url) -> MainWindowNavigation {
    let granted = WEBUI_REMOTE_CAPABILITY_ORIGIN
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    classify_main_window_navigation_with_origin(url, granted.as_deref())
}

/// Sends an allowed web/mail link to the system default handler. Unknown or
/// dangerous schemes are never handed to the OS. Never log the URL itself:
/// email links can contain signed-in tokens or personal query parameters.
pub fn open_external_url(url: &Url) -> bool {
    if !is_externally_openable_url(url) {
        return false;
    }
    // Use the plugin's Rust helper without registering its IPC commands, so
    // the WebUI never gains a generic "open any URL" command from this change.
    match tauri_plugin_opener::open_url(url.as_str(), None::<&str>) {
        Ok(()) => true,
        Err(_) => {
            // The opener's Display text can include the URL; log only the scheme.
            tracing::warn!(
                scheme = url.scheme(),
                "Could not open external URL with the system handler"
            );
            false
        }
    }
}

/// Main-window `on_navigation`: keep the shell/WebUI local, route web links
/// to the system browser, and cancel everything else.
pub fn allow_main_window_navigation(url: &Url) -> bool {
    match classify_main_window_navigation(url) {
        MainWindowNavigation::Allow => true,
        MainWindowNavigation::OpenExternal => {
            let _ = open_external_url(url);
            false
        }
        MainWindowNavigation::Block => {
            tracing::warn!(
                scheme = url.scheme(),
                "Blocked a main-window navigation to an unsupported URL scheme"
            );
            false
        }
    }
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
            tracing::warn!(
                "Refusing to navigate main window: deep-link next route is not allowlisted"
            );
            return false;
        }
        parsed.query_pairs_mut().append_pair("next", next);
    }
    if !ensure_webui_remote_capability(app, &parsed) {
        tracing::warn!(
            "Refusing to navigate main window: scoped desktop capability was not granted"
        );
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
        let ok =
            Url::parse("http://127.0.0.1:43123/__zymail/desktop-bootstrap?token=secret").unwrap();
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
        assert!(!granted
            .iter()
            .any(|p| p.starts_with("autostart:") || p.starts_with("notification:")));
    }

    #[test]
    fn default_capability_has_no_remote_wildcard_and_keeps_the_local_command_allowlist() {
        let raw = include_str!("../capabilities/default.json");
        let capability: serde_json::Value = serde_json::from_str(raw).unwrap();
        assert!(
            capability.get("remote").is_none(),
            "static default capability must not grant any remote origin"
        );
        assert!(
            !raw.contains("127.0.0.1:*"),
            "no wildcard loopback port may remain"
        );
        assert!(
            !raw.contains("localhost:*"),
            "no wildcard localhost port may remain"
        );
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
        let allow_count = permissions
            .iter()
            .filter(|p| p.starts_with("allow-"))
            .count();
        let expected_allow_count = WEBUI_REMOTE_PERMISSIONS
            .iter()
            .filter(|p| p.starts_with("allow-"))
            .count();
        assert_eq!(
            allow_count, expected_allow_count,
            "the allowlist must stay limited to the desktop shell commands"
        );
    }

    #[test]
    fn main_window_navigation_stays_on_the_shell_and_the_exact_webui_origin() {
        for allowed in [
            "tauri://localhost/index.html",
            "http://tauri.localhost/index.html",
            "about:srcdoc",
            "about:blank",
        ] {
            assert_eq!(
                classify_main_window_navigation_with_origin(&Url::parse(allowed).unwrap(), None),
                MainWindowNavigation::Allow,
                "{allowed} must stay inside the main window"
            );
        }

        let origin = Some("http://127.0.0.1:43123");
        for allowed in [
            "http://127.0.0.1:43123/",
            "http://127.0.0.1:43123/?view=mail&mail_id=42",
            "http://127.0.0.1:43123/assets/app.js",
            "http://127.0.0.1:43123/api/attachment/1?download=1",
        ] {
            assert_eq!(
                classify_main_window_navigation_with_origin(&Url::parse(allowed).unwrap(), origin),
                MainWindowNavigation::Allow,
                "{allowed} is the granted WebUI origin"
            );
        }
        for denied in [
            "http://127.0.0.1:43124/",
            "http://localhost:43123/",
            "https://127.0.0.1:43123/",
            "http://127.0.0.1.evil.test:43123/",
        ] {
            assert_ne!(
                classify_main_window_navigation_with_origin(&Url::parse(denied).unwrap(), origin),
                MainWindowNavigation::Allow,
                "{denied} must not keep the privileged main window"
            );
        }
    }

    #[test]
    fn main_window_navigation_routes_web_and_mail_links_outside_the_app() {
        for external in [
            "https://example.test/path?q=1",
            "http://example.test/",
            "mailto:fixture",
            "tel:+4901234",
        ] {
            assert_eq!(
                classify_main_window_navigation_with_origin(&Url::parse(external).unwrap(), None),
                MainWindowNavigation::OpenExternal,
                "{external} must leave the main window through the system handler"
            );
        }
    }

    #[test]
    fn main_window_navigation_blocks_non_web_schemes_instead_of_handing_them_to_the_os() {
        for blocked in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,hello",
            "blob:https://example.test/opaque",
            "about:config",
            "custom-scheme:payload",
        ] {
            let parsed = Url::parse(blocked).unwrap();
            assert_eq!(
                classify_main_window_navigation_with_origin(&parsed, None),
                MainWindowNavigation::Block,
                "{blocked} must be blocked"
            );
            assert!(!is_externally_openable_url(&parsed));
        }
    }
}
