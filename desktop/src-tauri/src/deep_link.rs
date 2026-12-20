//! zy-mail:// deep-link whitelist parsing and cold-start delivery.
//!
//! The deep link surface is deliberately tiny and object-ID only:
//!   zy-mail://open
//!   zy-mail://mail/<mail_id>
//!   zy-mail://draft/<draft_id>/approve
//!   zy-mail://auth/login
//!   zy-mail://view/<view>
//!
//! Query strings, fragments, credentials, ports, percent escapes and any route
//! outside this list are rejected. A link can never carry a session token, a
//! credential, message content or an approval grant, and opening the review
//! route only selects the protected review page; it never approves or sends.
//!
//! Cold start: launches triggered by a deep link can arrive before the Node
//! sidecar is ready, so valid routes stay in a small bounded FIFO and are
//! consumed once the desktop runtime reaches a ready phase. Hot start: a valid
//! route focuses the main window immediately before navigating it.

use crate::state_machine::{DesktopPhase, DesktopRuntimeManager};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use tauri::{AppHandle, Manager};
use tauri_plugin_deep_link::DeepLinkExt;
use thiserror::Error;
use url::Url;

pub const DEEP_LINK_SCHEME: &str = "zy-mail";
pub const MAX_DEEP_LINK_URL_BYTES: usize = 512;
pub const MAX_PENDING_DEEP_LINKS: usize = 8;

const MAX_TARGET_ID_BYTES: usize = 128;
const MAX_SAFE_MAIL_ID: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum DeepLinkError {
    #[error("deep link is empty")]
    Empty,
    #[error("deep link exceeds the maximum URL length")]
    TooLong,
    #[error("deep link is not a valid hierarchical URL")]
    Malformed,
    #[error("deep link scheme must be zy-mail")]
    UnsupportedScheme,
    #[error("deep link must not carry credentials")]
    CredentialsNotAllowed,
    #[error("deep link must not carry query or fragment data")]
    SensitiveParametersNotAllowed,
    #[error("deep link route is not in the v1 whitelist")]
    UnknownRoute,
    #[error("deep link target id is invalid")]
    InvalidTargetId,
}

/// The only actions accepted by the zy-mail:// deep-link contract v1.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeepLinkRoute {
    Open,
    Mail { target_id: String },
    DraftApprove { target_id: String },
    AuthLogin,
    View { target_id: String },
}

impl DeepLinkRoute {
    pub fn action_name(&self) -> &'static str {
        match self {
            DeepLinkRoute::Open => "open",
            DeepLinkRoute::Mail { .. } => "mail",
            DeepLinkRoute::DraftApprove { .. } => "draft-approve",
            DeepLinkRoute::AuthLogin => "auth-login",
            DeepLinkRoute::View { .. } => "view",
        }
    }

    pub fn target_id(&self) -> Option<&str> {
        match self {
            DeepLinkRoute::Mail { target_id } | DeepLinkRoute::DraftApprove { target_id } => {
                Some(target_id)
            }
            DeepLinkRoute::View { target_id } => Some(target_id),
            _ => None,
        }
    }

    /// Relative, same-origin WebUI location for the route. None means the
    /// route is handled by the native login surface rather than a WebUI path.
    pub fn webui_path(&self) -> Option<String> {
        match self {
            DeepLinkRoute::Open => Some("/".to_string()),
            DeepLinkRoute::Mail { target_id } => Some(format!("/?view=mail&mail_id={target_id}")),
            DeepLinkRoute::DraftApprove { target_id } => {
                Some(format!("/?mail_draft_id={target_id}"))
            }
            DeepLinkRoute::AuthLogin => None,
            DeepLinkRoute::View { target_id } => Some(format!("/?view={target_id}")),
        }
    }
}

/// Parses one raw zy-mail:// URL. This function is pure and side-effect free.
pub fn parse_deep_link_url(raw: &str) -> Result<DeepLinkRoute, DeepLinkError> {
    if raw.is_empty() {
        return Err(DeepLinkError::Empty);
    }
    if raw.len() > MAX_DEEP_LINK_URL_BYTES {
        return Err(DeepLinkError::TooLong);
    }
    if raw.chars().any(|ch| ch.is_control() || ch.is_whitespace()) {
        return Err(DeepLinkError::Malformed);
    }
    let url = Url::parse(raw).map_err(|_| DeepLinkError::Malformed)?;
    if url.scheme() != DEEP_LINK_SCHEME {
        return Err(DeepLinkError::UnsupportedScheme);
    }
    // The contract fixes the hierarchical zy-mail:// form. zy-mail:open parses
    // as an opaque URL, so require the literal scheme delimiter as well.
    let has_scheme_delimiter = raw
        .get(..10)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("zy-mail://"));
    if !has_scheme_delimiter {
        return Err(DeepLinkError::Malformed);
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(DeepLinkError::CredentialsNotAllowed);
    }
    if url.port().is_some() {
        return Err(DeepLinkError::Malformed);
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err(DeepLinkError::SensitiveParametersNotAllowed);
    }
    let host = url.host_str().ok_or(DeepLinkError::Malformed)?;
    let path = url.path();

    match host.to_ascii_lowercase().as_str() {
        "open" => {
            if path.is_empty() || path == "/" {
                Ok(DeepLinkRoute::Open)
            } else {
                Err(DeepLinkError::UnknownRoute)
            }
        }
        "auth" => {
            if path == "/login" || path == "/login/" {
                Ok(DeepLinkRoute::AuthLogin)
            } else {
                Err(DeepLinkError::UnknownRoute)
            }
        }
        "mail" => {
            let segments = path_segments(path).ok_or(DeepLinkError::UnknownRoute)?;
            if segments.len() != 1 {
                return Err(DeepLinkError::UnknownRoute);
            }
            if !is_mail_target_id(segments[0]) {
                return Err(DeepLinkError::InvalidTargetId);
            }
            Ok(DeepLinkRoute::Mail {
                target_id: segments[0].to_string(),
            })
        }
        "draft" => {
            let segments = path_segments(path).ok_or(DeepLinkError::UnknownRoute)?;
            if segments.len() != 2 || segments[1] != "approve" {
                return Err(DeepLinkError::UnknownRoute);
            }
            if !is_draft_target_id(segments[0]) {
                return Err(DeepLinkError::InvalidTargetId);
            }
            Ok(DeepLinkRoute::DraftApprove {
                target_id: segments[0].to_string(),
            })
        }
        "view" => {
            let segments = path_segments(path).ok_or(DeepLinkError::UnknownRoute)?;
            if segments.len() != 1 {
                return Err(DeepLinkError::UnknownRoute);
            }
            if !is_view_target_id(segments[0]) {
                return Err(DeepLinkError::InvalidTargetId);
            }
            Ok(DeepLinkRoute::View {
                target_id: segments[0].to_string(),
            })
        }
        _ => Err(DeepLinkError::UnknownRoute),
    }
}

fn path_segments(path: &str) -> Option<Vec<&str>> {
    let rest = path.strip_prefix('/')?;
    if rest.is_empty() {
        return Some(Vec::new());
    }
    let rest = rest.strip_suffix('/').unwrap_or(rest);
    let parts: Vec<&str> = rest.split('/').collect();
    if parts.iter().any(|part| part.is_empty()) {
        return None;
    }
    Some(parts)
}

/// mail_id is the numeric local mail id used by the WebUI mail route. It is
/// stricter than the contract targetId pattern because a non-numeric value
/// could not locate a message and must not silently drop the user on a list.
fn is_mail_target_id(value: &str) -> bool {
    if value.is_empty() || value.len() > 18 || value.starts_with('0') {
        return false;
    }
    if value.bytes().any(|byte| !byte.is_ascii_digit()) {
        return false;
    }
    value
        .parse::<u64>()
        .is_ok_and(|id| (1..=MAX_SAFE_MAIL_ID).contains(&id))
}

/// Draft ids use the same dr_ shape the protected approval review page reads
/// from mail_draft_id, so an accepted link always selects a real review target.
fn is_draft_target_id(value: &str) -> bool {
    if value.len() > MAX_TARGET_ID_BYTES {
        return false;
    }
    let Some(rest) = value.strip_prefix("dr_") else {
        return false;
    };
    !rest.is_empty()
        && rest.len() <= 120
        && rest
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// The canonical 1.x workbench views the WebUI still accepts as ?view=.
/// Only these seven fixed names are navigation targets; never free text.
fn is_view_target_id(value: &str) -> bool {
    matches!(
        value,
        "today" | "mail" | "search" | "compose" | "mail-drafts" | "actions" | "knowledge-workbench"
    )
}

/// Defense-in-depth re-check for a WebUI route before it is appended as the
/// bootstrap next parameter. Only the canonical shapes produced by
/// DeepLinkRoute::webui_path pass.
pub fn is_allowed_webui_route(path: &str) -> bool {
    if path == "/" {
        return true;
    }
    if let Some(id) = path.strip_prefix("/?view=mail&mail_id=") {
        return is_mail_target_id(id);
    }
    if let Some(id) = path.strip_prefix("/?mail_draft_id=") {
        return is_draft_target_id(id);
    }
    if let Some(view) = path.strip_prefix("/?view=") {
        return !view.contains('&') && is_view_target_id(view);
    }
    false
}

/// Bounded FIFO of routes that arrived before the sidecar was ready.
#[derive(Debug, Default)]
pub struct DeepLinkState {
    pending: Mutex<VecDeque<DeepLinkRoute>>,
    dispatch_enabled: AtomicBool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnqueueOutcome {
    Queued,
    Duplicate,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeepLinkOutcome {
    Delivered,
    Queued,
}

impl DeepLinkState {
    fn lock(&self) -> MutexGuard<'_, VecDeque<DeepLinkRoute>> {
        self.pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Queues a route unless the identical route is already pending. A full
    /// queue drops its oldest entry; repeated/oversized input can never grow
    /// memory without bound.
    pub fn enqueue(&self, route: DeepLinkRoute) -> EnqueueOutcome {
        let mut pending = self.lock();
        if pending.iter().any(|queued| queued == &route) {
            return EnqueueOutcome::Duplicate;
        }
        while pending.len() >= MAX_PENDING_DEEP_LINKS {
            pending.pop_front();
        }
        pending.push_back(route);
        EnqueueOutcome::Queued
    }

    /// Removes and returns, in FIFO order, every pending route allowed to run
    /// in the given runtime phase. Routes for a later phase stay queued.
    pub fn drain_ready(&self, phase: DesktopPhase) -> Vec<DeepLinkRoute> {
        let mut pending = self.lock();
        let mut ready = Vec::new();
        let mut remaining = VecDeque::new();
        while let Some(route) = pending.pop_front() {
            if route_ready_for_phase(&route, phase) {
                ready.push(route);
            } else {
                remaining.push_back(route);
            }
        }
        *pending = remaining;
        ready
    }

    pub fn pending_len(&self) -> usize {
        self.lock().len()
    }

    pub fn clear(&self) {
        self.lock().clear();
    }

    /// Enables immediate (hot start) delivery. Until the startup task enables
    /// this after its first flush, every route is queued: an event arriving
    /// while initialization is in its final step can never race the startup
    /// navigation and be lost.
    pub fn enable_dispatch(&self) {
        self.dispatch_enabled.store(true, Ordering::SeqCst);
    }

    pub fn dispatch_enabled(&self) -> bool {
        self.dispatch_enabled.load(Ordering::SeqCst)
    }
}

/// A route may be delivered only when the target surface exists. Navigation
/// routes need a ready sidecar; auth-login can also land on the bootstrap
/// login screen, but not while initialization is still in flight.
pub fn route_ready_for_phase(route: &DeepLinkRoute, phase: DesktopPhase) -> bool {
    match route {
        DeepLinkRoute::AuthLogin => !matches!(
            phase,
            DesktopPhase::Initializing | DesktopPhase::StartingSidecar
        ),
        _ => matches!(
            phase,
            DesktopPhase::Ready | DesktopPhase::AttachedToExisting
        ),
    }
}

/// The shell-side effects a deep link needs. Kept as a trait so the ordering
/// and readiness rules can be tested without a Tauri event loop.
pub trait DeepLinkSink {
    fn phase(&self) -> DesktopPhase;
    fn focus_main_window(&self);
    fn navigate_webui(&self, route: &DeepLinkRoute) -> bool;
    fn open_login(&self) -> bool;
}

/// Handles one parsed route: deliver immediately when the runtime is ready
/// (hot start), otherwise park it for a later flush (cold start).
pub fn accept_route(
    sink: &impl DeepLinkSink,
    state: &DeepLinkState,
    route: DeepLinkRoute,
) -> DeepLinkOutcome {
    if state.dispatch_enabled() && route_ready_for_phase(&route, sink.phase()) {
        sink.focus_main_window();
        deliver_after_focus(sink, &route);
        DeepLinkOutcome::Delivered
    } else {
        state.enqueue(route);
        DeepLinkOutcome::Queued
    }
}

/// Delivers every pending route now allowed by the runtime phase. Returns the
/// number of routes consumed. Focus happens once per flush, before navigation.
pub fn flush_ready_routes(sink: &impl DeepLinkSink, state: &DeepLinkState) -> usize {
    let routes = state.drain_ready(sink.phase());
    if routes.is_empty() {
        return 0;
    }
    sink.focus_main_window();
    for route in &routes {
        deliver_after_focus(sink, route);
    }
    routes.len()
}

fn deliver_after_focus(sink: &impl DeepLinkSink, route: &DeepLinkRoute) {
    match route {
        DeepLinkRoute::AuthLogin => {
            if matches!(
                sink.phase(),
                DesktopPhase::Ready | DesktopPhase::AttachedToExisting
            ) {
                sink.open_login();
            }
        }
        _ => {
            sink.navigate_webui(route);
        }
    }
}

fn runtime_phase(app: &AppHandle) -> DesktopPhase {
    app.state::<DesktopRuntimeManager>()
        .snapshot()
        .map(|snapshot| snapshot.phase)
        .unwrap_or(DesktopPhase::Initializing)
}

struct TauriDeepLinkSink<'a> {
    app: &'a AppHandle,
}

impl DeepLinkSink for TauriDeepLinkSink<'_> {
    fn phase(&self) -> DesktopPhase {
        runtime_phase(self.app)
    }

    fn focus_main_window(&self) {
        crate::focus_main_window(self.app);
    }

    fn navigate_webui(&self, route: &DeepLinkRoute) -> bool {
        let Some(path) = route.webui_path() else {
            return false;
        };
        if !is_allowed_webui_route(&path) {
            tracing::warn!("Refusing to navigate main window: deep-link route is not allowlisted");
            return false;
        }
        let runtime = self.app.state::<DesktopRuntimeManager>();
        crate::webui_navigation::navigate_main_to_webui_with_next(self.app, &runtime, Some(&path))
    }

    fn open_login(&self) -> bool {
        open_saved_login_window(self.app)
    }
}

fn open_saved_login_window(app: &AppHandle) -> bool {
    let runtime = app.state::<DesktopRuntimeManager>();
    let snapshot = match runtime.snapshot() {
        Ok(snapshot) => snapshot,
        Err(_) => return false,
    };
    let Some(saved_url) = snapshot.saved_coremail_url else {
        return false;
    };
    let auth_gate = app.state::<crate::auth_webview::InteractiveAuthGate>();
    match crate::commands::open_coremail_login_webview(
        app.clone(),
        saved_url,
        snapshot.canonical_account_email,
        runtime,
        auth_gate,
    ) {
        Ok(()) => true,
        Err(error) => {
            tracing::warn!(error = %error, "Deep-link login request could not open the native login window");
            false
        }
    }
}

/// Takes one raw URL from the OS/plugin boundary, validates it, then delivers
/// or queues it. Invalid or sensitive URLs are rejected without any focus or
/// navigation side effect.
pub fn handle_incoming_url(app: &AppHandle, raw: &str) {
    let route = match parse_deep_link_url(raw) {
        Ok(route) => route,
        Err(error) => {
            tracing::warn!(error = %error, "Rejected zy-mail:// deep link");
            return;
        }
    };
    let action = route.action_name();
    let state = app.state::<DeepLinkState>();
    let outcome = accept_route(&TauriDeepLinkSink { app }, &state, route);
    match outcome {
        DeepLinkOutcome::Delivered => tracing::info!(action, "Delivered zy-mail:// deep link"),
        DeepLinkOutcome::Queued => {
            tracing::info!(
                action,
                "Queued zy-mail:// deep link until the desktop runtime is ready"
            )
        }
    }
}

/// Flushes pending routes using the current runtime phase. Safe to call often.
pub fn flush_ready_routes_for_app(app: &AppHandle) -> usize {
    let state = app.state::<DeepLinkState>();
    flush_ready_routes(&TauriDeepLinkSink { app }, &state)
}

/// Allows hot-start delivery once the startup task has finished its own
/// initial flush. Call after the first flush so a route arriving during the
/// final initialization step cannot race the startup navigation.
pub fn enable_dispatch(app: &AppHandle) {
    app.state::<DeepLinkState>().enable_dispatch();
}

/// Registers the deep-link listeners and consumes the initial launch URL.
/// Called once from the Tauri setup hook after plugins are initialized. All
/// routes stay queued until enable_dispatch is called by the startup task.
pub fn install(app: &AppHandle) {
    let listener_app = app.clone();
    app.deep_link().on_open_url(move |event| {
        for url in event.urls() {
            handle_incoming_url(&listener_app, url.as_str());
        }
    });

    // Windows protocol registration belongs to the current user (HKCU): no
    // elevation, no admin prompt. The NSIS installer also writes this key.
    #[cfg(target_os = "windows")]
    if let Err(error) = app.deep_link().register_all() {
        tracing::warn!(error = %error, "Failed to register the zy-mail:// protocol in the current-user registry");
    }

    // Windows/Linux: the plugin recorded the cold-start URL from argv. macOS
    // delivers it through RunEvent::Opened after setup; the listener above
    // catches that path. Reading get_current covers the recorded case.
    match app.deep_link().get_current() {
        Ok(Some(urls)) => {
            for url in urls {
                handle_incoming_url(app, url.as_str());
            }
        }
        Ok(None) => {}
        Err(error) => tracing::warn!(error = %error, "Failed to read the launch deep link"),
    }
}

/// Light polling watcher for routes parked while the runtime was not ready
/// (for example a mail link that arrived before login completed). Started by
/// the startup task after its first flush.
pub fn start_ready_watcher(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            if app.state::<DeepLinkState>().pending_len() == 0 {
                continue;
            }
            let _ = flush_ready_routes_for_app(&app);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    struct MockSink {
        phase: Cell<DesktopPhase>,
        focus_calls: Cell<usize>,
        navigations: RefCell<Vec<String>>,
        login_calls: Cell<usize>,
    }

    impl MockSink {
        fn new(phase: DesktopPhase) -> Self {
            Self {
                phase: Cell::new(phase),
                focus_calls: Cell::new(0),
                navigations: RefCell::new(Vec::new()),
                login_calls: Cell::new(0),
            }
        }

        fn set_phase(&self, phase: DesktopPhase) {
            self.phase.set(phase);
        }
    }

    impl DeepLinkSink for MockSink {
        fn phase(&self) -> DesktopPhase {
            self.phase.get()
        }

        fn focus_main_window(&self) {
            self.focus_calls.set(self.focus_calls.get() + 1);
        }

        fn navigate_webui(&self, route: &DeepLinkRoute) -> bool {
            self.navigations
                .borrow_mut()
                .push(route.webui_path().unwrap_or_default());
            true
        }

        fn open_login(&self) -> bool {
            self.login_calls.set(self.login_calls.get() + 1);
            true
        }
    }

    fn mail(id: &str) -> DeepLinkRoute {
        DeepLinkRoute::Mail {
            target_id: id.to_string(),
        }
    }

    fn draft(id: &str) -> DeepLinkRoute {
        DeepLinkRoute::DraftApprove {
            target_id: id.to_string(),
        }
    }

    #[test]
    fn parses_the_whitelisted_routes_and_maps_them_to_canonical_webui_paths() {
        assert_eq!(
            parse_deep_link_url("zy-mail://open").unwrap(),
            DeepLinkRoute::Open
        );
        assert_eq!(
            parse_deep_link_url("zy-mail://open/").unwrap(),
            DeepLinkRoute::Open
        );
        assert_eq!(
            parse_deep_link_url("zy-mail://mail/42").unwrap(),
            mail("42")
        );
        assert_eq!(
            parse_deep_link_url("zy-mail://mail/42/").unwrap(),
            mail("42")
        );
        assert_eq!(
            parse_deep_link_url("zy-mail://draft/dr_abc123/approve").unwrap(),
            draft("dr_abc123")
        );
        assert_eq!(
            parse_deep_link_url("zy-mail://draft/dr_abc123/approve/").unwrap(),
            draft("dr_abc123")
        );
        assert_eq!(
            parse_deep_link_url("zy-mail://auth/login").unwrap(),
            DeepLinkRoute::AuthLogin
        );
        assert_eq!(parse_deep_link_url("ZY-MAIL://mail/7").unwrap(), mail("7"));

        assert_eq!(DeepLinkRoute::Open.webui_path().as_deref(), Some("/"));
        assert_eq!(
            mail("42").webui_path().as_deref(),
            Some("/?view=mail&mail_id=42")
        );
        assert_eq!(
            draft("dr_abc123").webui_path().as_deref(),
            Some("/?mail_draft_id=dr_abc123")
        );
        assert_eq!(DeepLinkRoute::AuthLogin.webui_path(), None);

        for route in [DeepLinkRoute::Open, mail("42"), draft("dr_abc123")] {
            assert!(is_allowed_webui_route(&route.webui_path().unwrap()));
        }
        assert_eq!(DeepLinkRoute::Open.action_name(), "open");
        assert_eq!(mail("42").action_name(), "mail");
        assert_eq!(draft("dr_abc123").action_name(), "draft-approve");
        assert_eq!(DeepLinkRoute::AuthLogin.action_name(), "auth-login");
        assert_eq!(mail("42").target_id(), Some("42"));
        assert_eq!(DeepLinkRoute::Open.target_id(), None);
    }

    #[test]
    fn parses_fixed_workbench_view_links_only() {
        for view in [
            "today",
            "mail",
            "search",
            "compose",
            "mail-drafts",
            "actions",
            "knowledge-workbench",
        ] {
            let route = DeepLinkRoute::View {
                target_id: view.to_string(),
            };
            assert_eq!(
                parse_deep_link_url(&format!("zy-mail://view/{view}")).unwrap(),
                route
            );
            assert_eq!(route.action_name(), "view");
            assert_eq!(route.target_id(), Some(view));
            assert_eq!(
                route.webui_path().as_deref(),
                Some(format!("/?view={view}").as_str())
            );
            assert!(is_allowed_webui_route(&route.webui_path().unwrap()));
        }
        for raw in [
            "zy-mail://view",
            "zy-mail://view/",
            "zy-mail://view/today/extra",
            "zy-mail://view/today/inbox",
        ] {
            assert_eq!(
                parse_deep_link_url(raw),
                Err(DeepLinkError::UnknownRoute),
                "unexpected result for {raw:?}"
            );
        }
        for raw in ["zy-mail://view/unknown", "zy-mail://view/TODAY"] {
            assert_eq!(
                parse_deep_link_url(raw),
                Err(DeepLinkError::InvalidTargetId),
                "unexpected result for {raw:?}"
            );
        }
        assert!(!is_allowed_webui_route("/?view="));
        assert!(!is_allowed_webui_route("/?view=today&x=1"));
        assert!(!is_allowed_webui_route("/?view=unknown"));
    }

    #[test]
    fn rejects_non_whitelisted_malformed_oversized_and_sensitive_links() {
        let oversized = format!("zy-mail://open?{}", "a".repeat(MAX_DEEP_LINK_URL_BYTES));
        let cases: &[(&str, DeepLinkError)] = &[
            ("", DeepLinkError::Empty),
            ("open", DeepLinkError::Malformed),
            (
                "https://example.com/?view=mail",
                DeepLinkError::UnsupportedScheme,
            ),
            ("file:///etc/passwd", DeepLinkError::UnsupportedScheme),
            ("javascript:alert(1)", DeepLinkError::UnsupportedScheme),
            ("zy-mail:open", DeepLinkError::Malformed),
            ("zy-mail:///open", DeepLinkError::Malformed),
            ("zy-mail://unknown/route", DeepLinkError::UnknownRoute),
            ("zy-mail://open/extra", DeepLinkError::UnknownRoute),
            ("zy-mail://mail/", DeepLinkError::UnknownRoute),
            ("zy-mail://mail/42/thread", DeepLinkError::UnknownRoute),
            ("zy-mail://mail/abc", DeepLinkError::InvalidTargetId),
            ("zy-mail://mail/0", DeepLinkError::InvalidTargetId),
            ("zy-mail://mail/042", DeepLinkError::InvalidTargetId),
            (
                "zy-mail://mail/9007199254740992",
                DeepLinkError::InvalidTargetId,
            ),
            ("zy-mail://mail/12.3", DeepLinkError::InvalidTargetId),
            ("zy-mail://mail/%34%32", DeepLinkError::InvalidTargetId),
            (
                "zy-mail://mail/..%2F..%2Fetc",
                DeepLinkError::InvalidTargetId,
            ),
            (
                "zy-mail://mail/42?token=cookie",
                DeepLinkError::SensitiveParametersNotAllowed,
            ),
            (
                "zy-mail://mail/42?view=mail",
                DeepLinkError::SensitiveParametersNotAllowed,
            ),
            (
                "zy-mail://mail/42#fragment",
                DeepLinkError::SensitiveParametersNotAllowed,
            ),
            (
                "zy-mail://user:pass@mail/42",
                DeepLinkError::CredentialsNotAllowed,
            ),
            ("zy-mail://mail:80/42", DeepLinkError::Malformed),
            ("zy-mail://draft/dr_abc", DeepLinkError::UnknownRoute),
            (
                "zy-mail://draft/dr_abc/APPROVE",
                DeepLinkError::UnknownRoute,
            ),
            (
                "zy-mail://draft/dr_abc/approve/extra",
                DeepLinkError::UnknownRoute,
            ),
            ("zy-mail://draft/../../approve", DeepLinkError::UnknownRoute),
            (
                "zy-mail://draft/not-a-draft/approve",
                DeepLinkError::InvalidTargetId,
            ),
            (
                "zy-mail://draft/dr_/approve",
                DeepLinkError::InvalidTargetId,
            ),
            ("zy-mail://auth/login/extra", DeepLinkError::UnknownRoute),
            (
                "zy-mail://auth/login?next=/",
                DeepLinkError::SensitiveParametersNotAllowed,
            ),
            ("zy-mail://mail/42\nSet-Cookie: x", DeepLinkError::Malformed),
            (" zy-mail://mail/42", DeepLinkError::Malformed),
            ("zy-mail://mail/42 ", DeepLinkError::Malformed),
            (&oversized, DeepLinkError::TooLong),
        ];
        for (raw, expected) in cases {
            assert_eq!(
                parse_deep_link_url(raw),
                Err(expected.clone()),
                "unexpected result for {raw:?}"
            );
        }
        assert!(!is_allowed_webui_route("https://evil.example/"));
        assert!(!is_allowed_webui_route("//evil.example/"));
        assert!(!is_allowed_webui_route("/?view=mail&mail_id=0"));
        assert!(!is_allowed_webui_route("/?mail_draft_id=dr_abc&x=1"));
        assert!(!is_allowed_webui_route("/api/health"));
    }

    #[test]
    fn cold_start_queues_until_the_sidecar_is_ready_then_delivers() {
        let sink = MockSink::new(DesktopPhase::Initializing);
        let state = DeepLinkState::default();

        assert_eq!(
            accept_route(&sink, &state, mail("42")),
            DeepLinkOutcome::Queued
        );
        assert_eq!(state.pending_len(), 1);
        assert_eq!(sink.focus_calls.get(), 0);
        assert!(sink.navigations.borrow().is_empty());

        assert_eq!(flush_ready_routes(&sink, &state), 0);
        assert_eq!(state.pending_len(), 1);

        sink.set_phase(DesktopPhase::NeedsLogin);
        assert_eq!(flush_ready_routes(&sink, &state), 0);
        assert_eq!(state.pending_len(), 1);
        assert_eq!(sink.focus_calls.get(), 0);

        sink.set_phase(DesktopPhase::Ready);
        assert_eq!(flush_ready_routes(&sink, &state), 1);
        assert_eq!(state.pending_len(), 0);
        assert_eq!(sink.focus_calls.get(), 1);
        assert_eq!(
            sink.navigations.borrow().as_slice(),
            ["/?view=mail&mail_id=42"]
        );

        // A route is delivered at most once.
        assert_eq!(flush_ready_routes(&sink, &state), 0);
        assert_eq!(sink.focus_calls.get(), 1);
    }

    #[test]
    fn hot_start_focuses_the_main_window_before_navigating() {
        let sink = MockSink::new(DesktopPhase::Ready);
        let state = DeepLinkState::default();
        state.enable_dispatch();

        assert_eq!(
            accept_route(&sink, &state, draft("dr_abc123")),
            DeepLinkOutcome::Delivered
        );
        assert_eq!(sink.focus_calls.get(), 1);
        assert_eq!(
            sink.navigations.borrow().as_slice(),
            ["/?mail_draft_id=dr_abc123"]
        );
        assert_eq!(state.pending_len(), 0);

        let attached = MockSink::new(DesktopPhase::AttachedToExisting);
        assert_eq!(
            accept_route(&attached, &state, DeepLinkRoute::Open),
            DeepLinkOutcome::Delivered
        );
        assert_eq!(attached.focus_calls.get(), 1);
        assert_eq!(attached.navigations.borrow().as_slice(), ["/"]);
        // No approval or send side effect is ever issued by deep-link handling.
        assert_eq!(attached.login_calls.get(), 0);
    }

    #[test]
    fn duplicate_routes_are_deduplicated_and_the_queue_is_bounded() {
        let state = DeepLinkState::default();
        assert_eq!(state.enqueue(DeepLinkRoute::Open), EnqueueOutcome::Queued);
        assert_eq!(
            state.enqueue(DeepLinkRoute::Open),
            EnqueueOutcome::Duplicate
        );
        assert_eq!(state.pending_len(), 1);

        let state = DeepLinkState::default();
        for id in 1..=12 {
            assert_eq!(state.enqueue(mail(&id.to_string())), EnqueueOutcome::Queued);
        }
        assert_eq!(state.pending_len(), MAX_PENDING_DEEP_LINKS);
        let ready = state.drain_ready(DesktopPhase::Ready);
        let expected: Vec<DeepLinkRoute> = (5..=12).map(|id| mail(&id.to_string())).collect();
        assert_eq!(ready, expected);
        assert_eq!(state.pending_len(), 0);

        // Duplicates are also collapsed while waiting for a non-ready phase.
        let sink = MockSink::new(DesktopPhase::Initializing);
        assert_eq!(
            accept_route(&sink, &state, mail("42")),
            DeepLinkOutcome::Queued
        );
        assert_eq!(
            accept_route(&sink, &state, mail("42")),
            DeepLinkOutcome::Queued
        );
        assert_eq!(state.pending_len(), 1);
    }

    #[test]
    fn queued_routes_flush_in_fifo_order_and_focus_once() {
        let sink = MockSink::new(DesktopPhase::Initializing);
        let state = DeepLinkState::default();
        accept_route(&sink, &state, mail("1"));
        accept_route(&sink, &state, draft("dr_abc123"));
        accept_route(&sink, &state, DeepLinkRoute::Open);

        sink.set_phase(DesktopPhase::Ready);
        assert_eq!(flush_ready_routes(&sink, &state), 3);
        assert_eq!(sink.focus_calls.get(), 1);
        assert_eq!(
            sink.navigations.borrow().as_slice(),
            ["/?view=mail&mail_id=1", "/?mail_draft_id=dr_abc123", "/"]
        );
    }

    #[test]
    fn auth_login_waits_for_startup_then_uses_the_login_surface() {
        let sink = MockSink::new(DesktopPhase::Initializing);
        let state = DeepLinkState::default();
        assert_eq!(
            accept_route(&sink, &state, DeepLinkRoute::AuthLogin),
            DeepLinkOutcome::Queued
        );
        assert_eq!(flush_ready_routes(&sink, &state), 0);

        sink.set_phase(DesktopPhase::NeedsLogin);
        assert_eq!(flush_ready_routes(&sink, &state), 1);
        assert_eq!(sink.focus_calls.get(), 1);
        assert_eq!(sink.login_calls.get(), 0);
        assert!(sink.navigations.borrow().is_empty());

        let ready = MockSink::new(DesktopPhase::Ready);
        let ready_state = DeepLinkState::default();
        ready_state.enable_dispatch();
        assert_eq!(
            accept_route(&ready, &ready_state, DeepLinkRoute::AuthLogin),
            DeepLinkOutcome::Delivered
        );
        assert_eq!(ready.focus_calls.get(), 1);
        assert_eq!(ready.login_calls.get(), 1);
        assert!(ready.navigations.borrow().is_empty());
    }

    #[test]
    fn startup_dispatch_gate_queues_even_when_the_phase_looks_ready() {
        let sink = MockSink::new(DesktopPhase::Ready);
        let state = DeepLinkState::default();
        assert_eq!(
            accept_route(&sink, &state, mail("42")),
            DeepLinkOutcome::Queued
        );
        assert_eq!(sink.focus_calls.get(), 0);
        assert!(sink.navigations.borrow().is_empty());

        state.enable_dispatch();
        assert_eq!(flush_ready_routes(&sink, &state), 1);
        assert_eq!(sink.focus_calls.get(), 1);
        assert_eq!(
            sink.navigations.borrow().as_slice(),
            ["/?view=mail&mail_id=42"]
        );
        // After the startup gate opens, ready routes are delivered immediately.
        assert_eq!(
            accept_route(&sink, &state, DeepLinkRoute::Open),
            DeepLinkOutcome::Delivered
        );
        assert_eq!(sink.focus_calls.get(), 2);
    }

    #[test]
    fn a_flushed_auth_login_after_ready_opens_the_login_surface() {
        let sink = MockSink::new(DesktopPhase::StartingSidecar);
        let state = DeepLinkState::default();
        accept_route(&sink, &state, DeepLinkRoute::AuthLogin);
        assert_eq!(state.pending_len(), 1);
        sink.set_phase(DesktopPhase::Ready);
        assert_eq!(flush_ready_routes(&sink, &state), 1);
        assert_eq!(sink.focus_calls.get(), 1);
        assert_eq!(sink.login_calls.get(), 1);
        assert_eq!(state.pending_len(), 0);
    }
}
