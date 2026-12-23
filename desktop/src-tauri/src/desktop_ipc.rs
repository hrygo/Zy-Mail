//! `desktop-ipc-v1` request handling for the local control server.
//!
//! The wire contract is `contracts/desktop-ipc-v1.schema.json`. Requests only
//! negotiate capabilities or ask for narrow user-visible navigation actions:
//! focusing the main window and opening the protected draft review page. The
//! payload never carries mail bodies, credentials, approvals or send commands.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

pub const DESKTOP_IPC_PROTOCOL: &str = "desktop-ipc-v1";
pub const DESKTOP_IPC_PROTOCOL_VERSION: &str = "1.0";
pub const DESKTOP_IPC_IDEMPOTENCY_WINDOW_MS: u64 = 600_000;
pub const DESKTOP_IPC_MIN_TIMEOUT_MS: u64 = 100;
pub const DESKTOP_IPC_MAX_TIMEOUT_MS: u64 = 30_000;

pub const CAP_FOCUS_WINDOW: &str = "focus_window";
pub const CAP_DRAFT_OPEN_REVIEW: &str = "draft_open_review";

/// Capabilities the shell actually grants. Everything else in the contract is
/// deliberately not advertised so callers fall back to their deep link.
const SUPPORTED_CAPABILITIES: [&str; 2] = [CAP_FOCUS_WINDOW, CAP_DRAFT_OPEN_REVIEW];

const ACTIONS: [&str; 8] = [
    "negotiate",
    "status_query",
    "unread_overview",
    "sync_request",
    "login_request",
    "draft_open_review",
    "focus_window",
    "cancel",
];
const CAPABILITY_TOKENS: [&str; 7] = [
    "status_query",
    "unread_overview",
    "sync_request",
    "login_request",
    "draft_open_review",
    "focus_window",
    "cancel",
];
const PRINCIPAL_KINDS: [&str; 4] = ["cli", "dsh-mail", "forge", "desktop-ui"];
const FORGE_ACTIONS: [&str; 4] = ["negotiate", "status_query", "unread_overview", "focus_window"];
const IDEMPOTENT_ACTIONS: [&str; 5] = [
    "sync_request",
    "login_request",
    "draft_open_review",
    "focus_window",
    "cancel",
];

const TOP_LEVEL_KEYS: [&str; 11] = [
    "schema_version",
    "protocol",
    "protocol_version",
    "kind",
    "request_id",
    "idempotency_key",
    "principal",
    "action",
    "timeout_ms",
    "capabilities",
    "params",
];
const PRINCIPAL_KEYS: [&str; 3] = ["kind", "instance_id", "pid"];
const MAX_IDEMPOTENCY_ENTRIES: usize = 256;
const MAX_MESSAGE_CHARS: usize = 512;

/// The only side effects the shell executes on behalf of `desktop-ipc-v1`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DesktopIpcCommand {
    FocusWindow,
    OpenDraftReview { draft_id: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopIpcFailure {
    pub code: &'static str,
    pub message: String,
    pub retryable: bool,
}

impl DesktopIpcFailure {
    pub fn new(code: &'static str, message: impl Into<String>, retryable: bool) -> Self {
        Self {
            code,
            message: message.into(),
            retryable,
        }
    }

    pub fn not_ready(message: impl Into<String>) -> Self {
        Self::new("DESKTOP_NOT_READY", message, true)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new("INTERNAL_ERROR", message, true)
    }
}

/// Executes an already validated command. Implementations must stay limited to
/// focusing the window and navigating to the protected review page.
pub trait DesktopIpcHandler: Send + Sync {
    fn execute(&self, command: DesktopIpcCommand) -> Result<(), DesktopIpcFailure>;
}

struct CachedOutcome {
    fingerprint: String,
    expires_at_ms: u64,
    result: Value,
}

#[derive(Default)]
struct IdempotencyState {
    entries: HashMap<String, CachedOutcome>,
}

pub struct DesktopIpcService {
    handler: Option<Arc<dyn DesktopIpcHandler>>,
    idempotency: Mutex<IdempotencyState>,
}

impl DesktopIpcService {
    pub fn new(handler: Option<Arc<dyn DesktopIpcHandler>>) -> Self {
        Self {
            handler,
            idempotency: Mutex::new(IdempotencyState::default()),
        }
    }

    /// Validates one request body and returns the serialized response envelope.
    /// HTTP status/caller authentication is handled by the control server.
    pub fn handle_request_json(&self, raw: &str, now_ms: u64) -> String {
        let started = Instant::now();
        let value: Value = match serde_json::from_str(raw) {
            Ok(value) => value,
            Err(_) => {
                return error_response(
                    &ResponseEcho::fallback(),
                    "INVALID_REQUEST",
                    "Request body must be valid JSON",
                    false,
                    started,
                );
            }
        };
        let echo = ResponseEcho::from_value(&value);
        let request = match parse_request(&value) {
            Ok(request) => request,
            Err(failure) => {
                return error_response(&echo, failure.code, &failure.message, failure.retryable, started);
            }
        };

        if request.action == "negotiate" {
            let capabilities = granted_capabilities(&request.principal_kind, &request.capabilities);
            let result = json!({
                "protocol_version": DESKTOP_IPC_PROTOCOL_VERSION,
                "capabilities": capabilities,
                "idempotency_window_ms": DESKTOP_IPC_IDEMPOTENCY_WINDOW_MS,
            });
            return success_response(&echo, result, started);
        }

        if !SUPPORTED_CAPABILITIES.contains(&request.action.as_str()) {
            return error_response(
                &echo,
                "UNSUPPORTED_CAPABILITY",
                "The desktop shell does not grant this action",
                false,
                started,
            );
        }

        let fingerprint = request.fingerprint();
        if let Some(key) = request.idempotency_key.as_deref() {
            match self.replay(key, &fingerprint, now_ms) {
                Replay::Hit(result) => return success_response(&echo, result, started),
                Replay::Conflict => {
                    return error_response(
                        &echo,
                        "IDEMPOTENCY_CONFLICT",
                        "The idempotency key was already used for a different request",
                        false,
                        started,
                    );
                }
                Replay::Miss => {}
            }
        }

        let command = match &request.params {
            Some(RequestParams::DraftOpenReview { draft_id }) => {
                DesktopIpcCommand::OpenDraftReview {
                    draft_id: draft_id.clone(),
                }
            }
            _ => DesktopIpcCommand::FocusWindow,
        };
        let Some(handler) = self.handler.clone() else {
            return error_response(
                &echo,
                "DESKTOP_IPC_UNAVAILABLE",
                "Desktop IPC handler is not installed yet",
                true,
                started,
            );
        };

        match run_with_timeout(handler, command, request.timeout_ms) {
            Ok(Ok(())) => {
                let result = match &request.params {
                    Some(RequestParams::DraftOpenReview { draft_id }) => json!({
                        "opened": true,
                        "draft_id": draft_id,
                        "read_only": true,
                        "auto_approve": false,
                        "auto_send": false,
                    }),
                    _ => json!({ "focused": true }),
                };
                if let Some(key) = request.idempotency_key.as_deref() {
                    self.store(key, fingerprint, result.clone(), now_ms);
                }
                success_response(&echo, result, started)
            }
            Ok(Err(failure)) => {
                error_response(&echo, failure.code, &failure.message, failure.retryable, started)
            }
            Err(()) => error_response(
                &echo,
                "REQUEST_TIMEOUT",
                "The desktop shell did not finish before timeout_ms",
                true,
                started,
            ),
        }
    }

    fn replay(&self, key: &str, fingerprint: &str, now_ms: u64) -> Replay {
        let Ok(mut state) = self.idempotency.lock() else {
            return Replay::Miss;
        };
        state.entries.retain(|_, entry| entry.expires_at_ms > now_ms);
        match state.entries.get(key) {
            Some(entry) if entry.fingerprint == fingerprint => Replay::Hit(entry.result.clone()),
            Some(_) => Replay::Conflict,
            None => Replay::Miss,
        }
    }

    fn store(&self, key: &str, fingerprint: String, result: Value, now_ms: u64) {
        let Ok(mut state) = self.idempotency.lock() else {
            return;
        };
        state.entries.retain(|_, entry| entry.expires_at_ms > now_ms);
        while state.entries.len() >= MAX_IDEMPOTENCY_ENTRIES {
            let Some(oldest) = state
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.expires_at_ms)
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            state.entries.remove(&oldest);
        }
        state.entries.insert(
            key.to_string(),
            CachedOutcome {
                fingerprint,
                expires_at_ms: now_ms.saturating_add(DESKTOP_IPC_IDEMPOTENCY_WINDOW_MS),
                result,
            },
        );
    }
}

enum Replay {
    Hit(Value),
    Conflict,
    Miss,
}

fn run_with_timeout(
    handler: Arc<dyn DesktopIpcHandler>,
    command: DesktopIpcCommand,
    timeout_ms: u64,
) -> Result<Result<(), DesktopIpcFailure>, ()> {
    let (tx, rx) = mpsc::channel();
    std::thread::Builder::new()
        .name("desktop-ipc-handler".to_string())
        .spawn(move || {
            let _ = tx.send(handler.execute(command));
        })
        .map_err(|_| ())?;
    match rx.recv_timeout(Duration::from_millis(timeout_ms)) {
        Ok(outcome) => Ok(outcome),
        Err(mpsc::RecvTimeoutError::Timeout) => Err(()),
        Err(mpsc::RecvTimeoutError::Disconnected) => Ok(Err(DesktopIpcFailure::internal(
            "Desktop IPC handler stopped unexpectedly",
        ))),
    }
}

enum RequestParams {
    DraftOpenReview { draft_id: String },
    Cancel { target_request_id: String },
}

struct ParsedRequest {
    action: String,
    principal_kind: String,
    idempotency_key: Option<String>,
    timeout_ms: u64,
    capabilities: Vec<String>,
    params: Option<RequestParams>,
}

impl ParsedRequest {
    /// Semantic identity for idempotency: principal kind, action and params.
    /// The request id and timeout are envelopes and may vary on a retry.
    fn fingerprint(&self) -> String {
        let params = match &self.params {
            Some(RequestParams::DraftOpenReview { draft_id }) => format!("draft:{draft_id}"),
            Some(RequestParams::Cancel { target_request_id }) => {
                format!("cancel:{target_request_id}")
            }
            None => String::new(),
        };
        format!("{}\n{}\n{params}", self.principal_kind, self.action)
    }
}

struct ResponseEcho {
    request_id: String,
    action: String,
    idempotency_key: Option<String>,
}

impl ResponseEcho {
    fn fallback() -> Self {
        Self {
            request_id: "invalid-request".to_string(),
            action: "negotiate".to_string(),
            idempotency_key: None,
        }
    }

    /// Best-effort echo of whichever envelope fields are already valid. The
    /// response schema can only carry a valid request id and action enum.
    fn from_value(value: &Value) -> Self {
        let request_id = value
            .get("request_id")
            .and_then(Value::as_str)
            .filter(|id| valid_id(id, 96))
            .unwrap_or("invalid-request")
            .to_string();
        let action = value
            .get("action")
            .and_then(Value::as_str)
            .filter(|action| ACTIONS.contains(action))
            .unwrap_or("negotiate")
            .to_string();
        let idempotency_key = value
            .get("idempotency_key")
            .and_then(Value::as_str)
            .filter(|key| valid_idempotency_key(key))
            .map(str::to_string);
        Self {
            request_id,
            action,
            idempotency_key,
        }
    }
}

fn success_response(echo: &ResponseEcho, result: Value, started: Instant) -> String {
    envelope(echo, true, result, Value::Null, started)
}

fn error_response(
    echo: &ResponseEcho,
    code: &'static str,
    message: &str,
    retryable: bool,
    started: Instant,
) -> String {
    let message: String = message.chars().take(MAX_MESSAGE_CHARS).collect();
    let error = json!({
        "code": code,
        "message": if message.is_empty() { code.to_string() } else { message },
        "retryable": retryable,
    });
    envelope(echo, false, Value::Null, error, started)
}

fn envelope(
    echo: &ResponseEcho,
    ok: bool,
    result: Value,
    error: Value,
    started: Instant,
) -> String {
    let mut response = json!({
        "schema_version": 1,
        "protocol": DESKTOP_IPC_PROTOCOL,
        "protocol_version": DESKTOP_IPC_PROTOCOL_VERSION,
        "kind": "response",
        "request_id": echo.request_id,
        "action": echo.action,
        "ok": ok,
        "result": result,
        "error": error,
        "duration_ms": started.elapsed().as_millis().min(u64::MAX as u128) as u64,
    });
    if let Some(key) = &echo.idempotency_key {
        response["idempotency_key"] = json!(key);
    }
    serde_json::to_string(&response)
        .unwrap_or_else(|_| r#"{"schema_version":1,"protocol":"desktop-ipc-v1","protocol_version":"1.0","kind":"response","request_id":"invalid-request","action":"negotiate","ok":false,"result":null,"error":{"code":"INTERNAL_ERROR","message":"INTERNAL_ERROR","retryable":false}}"#.to_string())
}

fn parse_request(value: &Value) -> Result<ParsedRequest, DesktopIpcFailure> {
    let invalid = |message: &str| DesktopIpcFailure::new("INVALID_REQUEST", message, false);
    let object = value.as_object().ok_or_else(|| invalid("Request must be a JSON object"))?;
    if let Some(unknown) = object
        .keys()
        .find(|key| !TOP_LEVEL_KEYS.contains(&key.as_str()))
    {
        return Err(invalid(&format!("Unknown request field: {unknown}")));
    }
    if object.get("kind").and_then(Value::as_str) != Some("request") {
        return Err(invalid("kind must be request"));
    }
    if object.get("protocol").and_then(Value::as_str) != Some(DESKTOP_IPC_PROTOCOL) {
        return Err(invalid("protocol must be desktop-ipc-v1"));
    }
    if object.get("schema_version").and_then(Value::as_u64) != Some(1) {
        return Err(invalid("schema_version must be 1"));
    }
    match object.get("protocol_version").and_then(Value::as_str) {
        Some(DESKTOP_IPC_PROTOCOL_VERSION) => {}
        Some(_) => {
            return Err(DesktopIpcFailure::new(
                "UNSUPPORTED_PROTOCOL_VERSION",
                "Only desktop-ipc-v1 protocol_version 1.0 is supported",
                false,
            ));
        }
        None => return Err(invalid("protocol_version must be a string")),
    }

    object
        .get("request_id")
        .and_then(Value::as_str)
        .filter(|id| valid_id(id, 96))
        .ok_or_else(|| invalid("request_id is invalid"))?;
    let action = object
        .get("action")
        .and_then(Value::as_str)
        .filter(|action| ACTIONS.contains(action))
        .ok_or_else(|| invalid("action is not part of desktop-ipc-v1"))?
        .to_string();
    let timeout_ms = object
        .get("timeout_ms")
        .and_then(Value::as_u64)
        .filter(|value| (DESKTOP_IPC_MIN_TIMEOUT_MS..=DESKTOP_IPC_MAX_TIMEOUT_MS).contains(value))
        .ok_or_else(|| invalid("timeout_ms must be an integer between 100 and 30000"))?;

    let principal_kind = parse_principal(object.get("principal"))?;
    if principal_kind == "forge" && !FORGE_ACTIONS.contains(&action.as_str()) {
        return Err(DesktopIpcFailure::new(
            "ACTION_NOT_ALLOWED",
            "Forge principals may only negotiate, read status or focus the window",
            false,
        ));
    }

    let idempotency_key = match object.get("idempotency_key") {
        None | Some(Value::Null) => None,
        Some(Value::String(key)) if valid_idempotency_key(key) => Some(key.clone()),
        Some(_) => return Err(invalid("idempotency_key is invalid")),
    };
    if IDEMPOTENT_ACTIONS.contains(&action.as_str()) && idempotency_key.is_none() {
        return Err(DesktopIpcFailure::new(
            "IDEMPOTENCY_KEY_REQUIRED",
            "This action requires an idempotency_key",
            false,
        ));
    }

    let capabilities = parse_capabilities(object.get("capabilities"))?;
    if action == "negotiate" && !object.contains_key("capabilities") {
        return Err(invalid("negotiate requires capabilities"));
    }
    let params = parse_params(object.get("params"), &action)?;

    Ok(ParsedRequest {
        action,
        principal_kind,
        idempotency_key,
        timeout_ms,
        capabilities,
        params,
    })
}

fn parse_principal(value: Option<&Value>) -> Result<String, DesktopIpcFailure> {
    let invalid = |message: &str| DesktopIpcFailure::new("INVALID_REQUEST", message, false);
    let principal = value
        .and_then(Value::as_object)
        .ok_or_else(|| invalid("principal must be an object"))?;
    if let Some(unknown) = principal
        .keys()
        .find(|key| !PRINCIPAL_KEYS.contains(&key.as_str()))
    {
        return Err(invalid(&format!("Unknown principal field: {unknown}")));
    }
    let kind = principal
        .get("kind")
        .and_then(Value::as_str)
        .filter(|kind| PRINCIPAL_KINDS.contains(kind))
        .ok_or_else(|| invalid("principal.kind is invalid"))?;
    if let Some(instance_id) = principal.get("instance_id") {
        let valid = instance_id
            .as_str()
            .is_some_and(|id| valid_id(id, 96));
        if !valid {
            return Err(invalid("principal.instance_id is invalid"));
        }
    }
    if let Some(pid) = principal.get("pid") {
        if pid.as_u64().map_or(true, |pid| pid == 0) {
            return Err(invalid("principal.pid must be a positive integer"));
        }
    }
    Ok(kind.to_string())
}

fn parse_capabilities(value: Option<&Value>) -> Result<Vec<String>, DesktopIpcFailure> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let items = value.as_array().ok_or_else(|| {
        DesktopIpcFailure::new("INVALID_REQUEST", "capabilities must be an array", false)
    })?;
    let mut seen = Vec::with_capacity(items.len());
    for item in items {
        let token = item.as_str().filter(|token| CAPABILITY_TOKENS.contains(token)).ok_or_else(|| {
            DesktopIpcFailure::new("INVALID_REQUEST", "capabilities contains an unknown token", false)
        })?;
        if seen.iter().any(|existing| existing == token) {
            return Err(DesktopIpcFailure::new(
                "INVALID_REQUEST",
                "capabilities must not contain duplicates",
                false,
            ));
        }
        seen.push(token.to_string());
    }
    Ok(seen)
}

fn parse_params(
    value: Option<&Value>,
    action: &str,
) -> Result<Option<RequestParams>, DesktopIpcFailure> {
    let invalid = |message: &str| DesktopIpcFailure::new("INVALID_REQUEST", message, false);
    let Some(value) = value else {
        if action == "draft_open_review" {
            return Err(invalid("draft_open_review requires params.draft_id"));
        }
        if action == "cancel" {
            return Err(invalid("cancel requires params.target_request_id"));
        }
        return Ok(None);
    };
    let params = value
        .as_object()
        .ok_or_else(|| invalid("params must be an object"))?;
    match action {
        "draft_open_review" => {
            if params.len() != 1 || !params.contains_key("draft_id") {
                return Err(invalid("draft_open_review only accepts params.draft_id"));
            }
            let draft_id = params
                .get("draft_id")
                .and_then(Value::as_str)
                .filter(|id| valid_draft_id(id))
                .ok_or_else(|| invalid("params.draft_id is invalid"))?;
            Ok(Some(RequestParams::DraftOpenReview {
                draft_id: draft_id.to_string(),
            }))
        }
        "cancel" => {
            if params.len() != 1 || !params.contains_key("target_request_id") {
                return Err(invalid("cancel only accepts params.target_request_id"));
            }
            let target = params
                .get("target_request_id")
                .and_then(Value::as_str)
                .filter(|id| valid_id(id, 96))
                .ok_or_else(|| invalid("params.target_request_id is invalid"))?;
            Ok(Some(RequestParams::Cancel {
                target_request_id: target.to_string(),
            }))
        }
        _ => {
            if !params.is_empty() {
                return Err(invalid("this action does not accept params"));
            }
            Ok(None)
        }
    }
}

fn granted_capabilities(principal_kind: &str, requested: &[String]) -> Vec<&'static str> {
    SUPPORTED_CAPABILITIES
        .iter()
        .copied()
        .filter(|capability| requested.iter().any(|token| token == capability))
        .filter(|capability| principal_kind != "forge" || *capability == CAP_FOCUS_WINDOW)
        .collect()
}

fn valid_id(value: &str, max_len: usize) -> bool {
    !value.is_empty()
        && value.len() <= max_len
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn valid_idempotency_key(value: &str) -> bool {
    value.len() >= 8 && valid_id(value, 96)
}

fn valid_draft_id(value: &str) -> bool {
    value.len() >= 4
        && value.len() <= 123
        && value.strip_prefix("dr_").is_some_and(|rest| {
            !rest.is_empty()
                && rest.len() <= 120
                && rest
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct RecordingHandler {
        calls: AtomicUsize,
        commands: Mutex<Vec<DesktopIpcCommand>>,
    }

    impl RecordingHandler {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                calls: AtomicUsize::new(0),
                commands: Mutex::new(Vec::new()),
            })
        }

        fn commands(&self) -> Vec<DesktopIpcCommand> {
            self.commands.lock().unwrap().clone()
        }
    }

    impl DesktopIpcHandler for RecordingHandler {
        fn execute(&self, command: DesktopIpcCommand) -> Result<(), DesktopIpcFailure> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.commands.lock().unwrap().push(command);
            Ok(())
        }
    }

    struct SlowHandler;

    impl DesktopIpcHandler for SlowHandler {
        fn execute(&self, _command: DesktopIpcCommand) -> Result<(), DesktopIpcFailure> {
            std::thread::sleep(Duration::from_millis(300));
            Ok(())
        }
    }

    struct NotReadyHandler;

    impl DesktopIpcHandler for NotReadyHandler {
        fn execute(&self, _command: DesktopIpcCommand) -> Result<(), DesktopIpcFailure> {
            Err(DesktopIpcFailure::not_ready("Main window is not available"))
        }
    }

    fn service_with(handler: Arc<dyn DesktopIpcHandler>) -> DesktopIpcService {
        DesktopIpcService::new(Some(handler))
    }

    fn request(action: &str, principal: &str, extra: &str) -> String {
        format!(
            r#"{{"schema_version":1,"protocol":"desktop-ipc-v1","protocol_version":"1.0","kind":"request","request_id":"req_1","principal":{{"kind":"{principal}"}},"action":"{action}","timeout_ms":2000{extra}}}"#
        )
    }

    fn parse_body(body: &str) -> Value {
        serde_json::from_str(body).unwrap()
    }

    #[test]
    fn negotiate_returns_only_supported_capabilities() {
        let service = service_with(RecordingHandler::new());
        let body = service.handle_request_json(
            &request(
                "negotiate",
                "dsh-mail",
                r#","capabilities":["sync_request","focus_window","draft_open_review","cancel"]"#,
            ),
            1_000,
        );
        let response = parse_body(&body);
        assert_eq!(response["ok"], true);
        assert_eq!(response["result"]["protocol_version"], "1.0");
        assert_eq!(response["result"]["idempotency_window_ms"], 600_000);
        assert_eq!(
            response["result"]["capabilities"],
            json!(["focus_window", "draft_open_review"])
        );
    }

    #[test]
    fn forge_negotiation_grants_only_focus_window_and_rejects_draft_open() {
        let handler = RecordingHandler::new();
        let service = service_with(handler.clone());
        let negotiated = parse_body(&service.handle_request_json(
            &request(
                "negotiate",
                "forge",
                r#","capabilities":["focus_window","draft_open_review"]"#,
            ),
            1_000,
        ));
        assert_eq!(negotiated["result"]["capabilities"], json!(["focus_window"]));

        let rejected = parse_body(&service.handle_request_json(
            &request(
                "draft_open_review",
                "forge",
                r#","idempotency_key":"idem-forge-0001","params":{"draft_id":"dr_abc"}"#,
            ),
            1_000,
        ));
        assert_eq!(rejected["ok"], false);
        assert_eq!(rejected["error"]["code"], "ACTION_NOT_ALLOWED");
        assert!(handler.commands().is_empty());
    }

    #[test]
    fn focus_window_and_replay_share_one_handler_call() {
        let handler = RecordingHandler::new();
        let service = service_with(handler.clone());
        let raw = request(
            "focus_window",
            "dsh-mail",
            r#","idempotency_key":"idem-focus-0001""#,
        );

        let first = parse_body(&service.handle_request_json(&raw, 1_000));
        assert_eq!(first["ok"], true);
        assert_eq!(first["result"], json!({"focused": true}));
        assert_eq!(first["error"], Value::Null);
        let second = parse_body(&service.handle_request_json(&raw, 2_000));
        assert_eq!(second["ok"], true);
        assert_eq!(second["result"], json!({"focused": true}));
        assert_eq!(handler.calls.load(Ordering::SeqCst), 1);

        // Once the negotiated window elapses the same key executes again.
        let later = parse_body(&service.handle_request_json(&raw, 601_001));
        assert_eq!(later["ok"], true);
        assert_eq!(handler.calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn reused_idempotency_key_with_different_payload_conflicts() {
        let handler = RecordingHandler::new();
        let service = service_with(handler.clone());
        let first = request(
            "draft_open_review",
            "dsh-mail",
            r#","idempotency_key":"idem-draft-0001","params":{"draft_id":"dr_abc"}"#,
        );
        let other = request(
            "draft_open_review",
            "dsh-mail",
            r#","idempotency_key":"idem-draft-0001","params":{"draft_id":"dr_xyz"}"#,
        );
        assert_eq!(parse_body(&service.handle_request_json(&first, 1_000))["ok"], true);
        let conflict = parse_body(&service.handle_request_json(&other, 2_000));
        assert_eq!(conflict["ok"], false);
        assert_eq!(conflict["error"]["code"], "IDEMPOTENCY_CONFLICT");
        assert_eq!(handler.calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn draft_open_review_is_read_only_and_only_navigates_to_review() {
        let handler = RecordingHandler::new();
        let service = service_with(handler.clone());
        let response = parse_body(&service.handle_request_json(
            &request(
                "draft_open_review",
                "dsh-mail",
                r#","idempotency_key":"idem-draft-0002","params":{"draft_id":"dr_abc_123"}"#,
            ),
            1_000,
        ));
        assert_eq!(response["ok"], true);
        assert_eq!(
            response["result"],
            json!({
                "opened": true,
                "draft_id": "dr_abc_123",
                "read_only": true,
                "auto_approve": false,
                "auto_send": false,
            })
        );
        assert_eq!(
            handler.commands(),
            vec![DesktopIpcCommand::OpenDraftReview {
                draft_id: "dr_abc_123".to_string()
            }]
        );
        let raw = response.to_string();
        for forbidden in ["html_body", "text_body", "sid", "cookie", "token"] {
            assert!(!raw.contains(forbidden), "response leaked {forbidden}");
        }
    }

    #[test]
    fn rejects_missing_or_malformed_idempotency_and_draft_ids() {
        let service = service_with(RecordingHandler::new());
        let missing = parse_body(&service.handle_request_json(
            &request("focus_window", "dsh-mail", ""),
            1_000,
        ));
        assert_eq!(missing["error"]["code"], "IDEMPOTENCY_KEY_REQUIRED");

        for draft_id in ["abc", "dr_", "dr_../../etc", "dr_abc/def", &"dr_".to_string().repeat(50)] {
            let raw = request(
                "draft_open_review",
                "dsh-mail",
                &format!(
                    r#","idempotency_key":"idem-draft-0003","params":{{"draft_id":"{draft_id}"}}"#
                ),
            );
            let response = parse_body(&service.handle_request_json(&raw, 1_000));
            assert_eq!(response["error"]["code"], "INVALID_REQUEST", "accepted {draft_id}");
        }
    }

    #[test]
    fn rejects_unknown_fields_credentials_and_bad_protocol_versions() {
        let service = service_with(RecordingHandler::new());
        let unknown = request(
            "focus_window",
            "dsh-mail",
            r#","idempotency_key":"idem-focus-0002","html_body":"secret""#,
        );
        let response = parse_body(&service.handle_request_json(&unknown, 1_000));
        assert_eq!(response["ok"], false);
        assert_eq!(response["error"]["code"], "INVALID_REQUEST");

        let version = request("negotiate", "dsh-mail", r#","capabilities":["focus_window"]"#)
            .replace("\"1.0\"", "\"2.0\"");
        let response = parse_body(&service.handle_request_json(&version, 1_000));
        assert_eq!(response["error"]["code"], "UNSUPPORTED_PROTOCOL_VERSION");

        let bad_timeout = request("negotiate", "dsh-mail", r#","capabilities":["focus_window"]"#)
            .replace("2000", "50");
        let response = parse_body(&service.handle_request_json(&bad_timeout, 1_000));
        assert_eq!(response["error"]["code"], "INVALID_REQUEST");
    }

    #[test]
    fn unsupported_action_returns_a_stable_capability_error() {
        let handler = RecordingHandler::new();
        let service = service_with(handler.clone());
        let response = parse_body(&service.handle_request_json(
            &request(
                "sync_request",
                "dsh-mail",
                r#","idempotency_key":"idem-sync-0001""#,
            ),
            1_000,
        ));
        assert_eq!(response["error"]["code"], "UNSUPPORTED_CAPABILITY");
        assert!(handler.commands().is_empty());
    }

    #[test]
    fn handler_errors_and_timeouts_use_contract_error_codes() {
        let not_ready = service_with(Arc::new(NotReadyHandler));
        let response = parse_body(&not_ready.handle_request_json(
            &request(
                "focus_window",
                "dsh-mail",
                r#","idempotency_key":"idem-focus-0003""#,
            ),
            1_000,
        ));
        assert_eq!(response["ok"], false);
        assert_eq!(response["error"]["code"], "DESKTOP_NOT_READY");
        assert_eq!(response["error"]["retryable"], true);

        let slow = service_with(Arc::new(SlowHandler));
        let slow_request = request(
            "focus_window",
            "dsh-mail",
            r#","idempotency_key":"idem-focus-0004""#,
        )
        .replace("2000", "100");
        let response = parse_body(&slow.handle_request_json(
            &slow_request,
            1_000,
        ));
        assert_eq!(response["ok"], false);
        assert_eq!(response["error"]["code"], "REQUEST_TIMEOUT");
    }

    #[test]
    fn no_handler_reports_unavailable() {
        let service = DesktopIpcService::new(None);
        let response = parse_body(&service.handle_request_json(
            &request(
                "focus_window",
                "dsh-mail",
                r#","idempotency_key":"idem-focus-0005""#,
            ),
            1_000,
        ));
        assert_eq!(response["error"]["code"], "DESKTOP_IPC_UNAVAILABLE");
    }

    #[test]
    fn malformed_json_returns_schema_shaped_invalid_request() {
        let service = service_with(RecordingHandler::new());
        let response = parse_body(&service.handle_request_json("{not json", 1_000));
        assert_eq!(response["schema_version"], 1);
        assert_eq!(response["protocol"], "desktop-ipc-v1");
        assert_eq!(response["kind"], "response");
        assert_eq!(response["ok"], false);
        assert_eq!(response["error"]["code"], "INVALID_REQUEST");
    }
}
