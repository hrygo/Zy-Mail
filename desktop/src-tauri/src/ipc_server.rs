//! Local IPC server & single-instance lock (`instance-lock.json` v2 + OS flock/LockFileEx).
//!
//! Aligns byte-for-byte with:
//! - `src/auth/desktop-attach.js` (`instance-lock.json` v2, `POST /control/attach-info`)
//! - `src/auth/auth-broker-client.js` (`POST /internal/coremail-auth`, error codes 401/403/409/499/503/504)
//! - `src/auth/runtime-handshake.js` (`RuntimeStdinHandshake`)

use crate::auth_webview::{AuthBrokerError, BrokerAuthRequest, BrokerAuthSuccess};
use crate::desktop_ipc::DesktopIpcService;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use thiserror::Error;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub const INSTANCE_LOCK_SCHEMA_VERSION: u32 = 2;
pub const RUN_DIR_NAME: &str = "run";
pub const INSTANCE_LOCK_FILE: &str = "instance-lock.json";
pub const INSTANCE_OS_LOCK_FILE: &str = "instance.lock";
pub const SHELL_ID_STANDALONE: &str = "coremail-standalone";
pub const HEADER_CONTROL_TOKEN: &str = "x-coremail-control-token";
pub const HEADER_AUTH_BROKER_TOKEN: &str = "x-coremail-auth-broker-token";
pub const PATH_CONTROL_ATTACH_INFO: &str = "/control/attach-info";
pub const PATH_CONTROL_DESKTOP_IPC: &str = "/control/desktop-ipc";
pub const PATH_INTERNAL_COREMAIL_AUTH: &str = "/internal/coremail-auth";
pub const MACOS_UDS_MAX_BYTES: usize = 104;
pub const ATTACH_PROBE_TIMEOUT_MS: u64 = 1_500;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceLockV2 {
    #[serde(rename = "schema_version")]
    pub schema_version: u32,
    pub holder: String,
    pub pid: u32,
    pub started_at_ms: u64,
    pub control_socket_path: String,
    pub control_token: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthBrokerDescriptor {
    pub transport: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub socket_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub broker_url: Option<String>,
    pub broker_token: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachInfoResponse {
    pub ok: bool,
    pub holder: String,
    pub port: u16,
    pub origin: String,
    pub local_api_token: String,
    pub auth_broker: AuthBrokerDescriptor,
}

#[derive(Debug, Error)]
pub enum IpcError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error(
        "UDS socket path exceeds macOS {MACOS_UDS_MAX_BYTES}-byte limit ({len} bytes): {path}"
    )]
    UdsPathTooLong { path: String, len: usize },
    #[error("Unauthorized IPC token")]
    Unauthorized,
    #[error("Invalid loopback Host header: {0}")]
    InvalidHostHeader(String),
    #[error("IPC request timed out")]
    Timeout,
}

/// Coordination root for the single desktop holder: `<dataDir>/run/`.
/// Instance locks and the desktop profile live here; the data root itself keeps
/// `data/`, `logs/` and config.
pub fn coordination_run_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(RUN_DIR_NAME)
}

/// Resolves the single authoritative persistent data root (ADR-03): `ZYMAIL_HOME`
/// when set and non-empty, otherwise `~/.zymail`. `~/.coremail-local` and
/// `COREMAIL_LOCAL_DIR` are legacy takeover inputs only and never the new root.
pub fn resolve_desktop_local_dir() -> PathBuf {
    let explicit = std::env::var_os("ZYMAIL_HOME");
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    resolve_desktop_local_dir_from(explicit.as_deref(), &home)
}

fn resolve_desktop_local_dir_from(zymail_home: Option<&std::ffi::OsStr>, home: &Path) -> PathBuf {
    if let Some(raw) = zymail_home {
        let value = raw.to_string_lossy();
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    home.join(".zymail")
}

pub fn generate_hex_token_32() -> Result<String, IpcError> {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).map_err(|e| std::io::Error::other(e.to_string()))?;
    let mut hex = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

/// Constant-time token comparison (avoids timing side-channels).
pub fn constant_time_eq(actual: &str, expected: &str) -> bool {
    if actual.is_empty() || expected.is_empty() || actual.len() != expected.len() {
        return false;
    }
    let mut diff = 0u8;
    for (a, b) in actual.as_bytes().iter().zip(expected.as_bytes().iter()) {
        diff |= a ^ b;
    }
    diff == 0
}

/// Builds a platform-safe IPC endpoint path:
/// - macOS/Unix: `/tmp/zm-<uid>-<rand8>.sock` strictly `< 104` bytes
/// - Windows: `\\.\pipe\zymail-broker-<rand16>`
pub fn build_ipc_socket_path(uid_hint: u32, rand_hex: &str) -> Result<String, IpcError> {
    #[cfg(target_os = "windows")]
    {
        let _ = uid_hint;
        let suffix: String = rand_hex.chars().take(16).collect();
        Ok(format!(r"\\.\pipe\zymail-broker-{suffix}"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        let suffix: String = rand_hex.chars().take(8).collect();
        let path = format!("/tmp/zm-{uid_hint}-{suffix}.sock");
        if path.len() >= MACOS_UDS_MAX_BYTES {
            return Err(IpcError::UdsPathTooLong {
                len: path.len(),
                path,
            });
        }
        Ok(path)
    }
}

/// Validates Host header for loopback-http emergency fallback.
pub fn validate_loopback_host_header(
    host_header: &str,
    expected_port: u16,
) -> Result<(), IpcError> {
    let trimmed = host_header.trim();
    let ipv4 = format!("127.0.0.1:{expected_port}");
    let ipv6 = format!("[::1]:{expected_port}");
    if trimmed == ipv4 || trimmed == ipv6 {
        Ok(())
    } else {
        Err(IpcError::InvalidHostHeader(trimmed.to_string()))
    }
}

/// Guards an exclusive OS-level flock/LockFileEx on `<dataDir>/run/instance.lock`.
pub struct InstanceLockGuard {
    _file: File,
    lock_json_path: PathBuf,
}

impl InstanceLockGuard {
    /// Attempts to acquire the exclusive OS lock non-blockingly and atomically write `instance-lock.json` v2.
    pub fn try_acquire_and_write(
        data_dir: &Path,
        record: &InstanceLockV2,
    ) -> Result<Option<Self>, IpcError> {
        let run_dir = coordination_run_dir(data_dir);
        fs::create_dir_all(&run_dir)?;
        let os_lock_path = run_dir.join(INSTANCE_OS_LOCK_FILE);
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&os_lock_path)?;

        if file.try_lock_exclusive().is_err() {
            return Ok(None);
        }

        let lock_json_path = run_dir.join(INSTANCE_LOCK_FILE);
        write_instance_lock_atomic(&lock_json_path, record)?;

        Ok(Some(Self {
            _file: file,
            lock_json_path,
        }))
    }

    pub fn lock_json_path(&self) -> &Path {
        &self.lock_json_path
    }
}

impl Drop for InstanceLockGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.lock_json_path);
        let _ = fs2::FileExt::unlock(&self._file);
    }
}

pub fn write_instance_lock_atomic(
    lock_path: &Path,
    record: &InstanceLockV2,
) -> Result<(), IpcError> {
    if let Some(parent) = lock_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp_path = lock_path.with_extension("json.tmp");
    let serialized = serde_json::to_vec_pretty(record)?;
    {
        let mut tmp = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&tmp_path)?;
        tmp.write_all(&serialized)?;
        tmp.sync_all()?;
    }
    fs::rename(&tmp_path, lock_path)?;
    Ok(())
}

pub fn read_instance_lock(data_dir: &Path) -> Option<InstanceLockV2> {
    let content =
        fs::read_to_string(coordination_run_dir(data_dir).join(INSTANCE_LOCK_FILE)).ok()?;
    let parsed: InstanceLockV2 = serde_json::from_str(&content).ok()?;
    if parsed.schema_version != INSTANCE_LOCK_SCHEMA_VERSION {
        return None;
    }
    Some(parsed)
}

/// Removes a stale `instance-lock.json` only when the OS exclusive lock can be acquired
/// (meaning no live desktop holder currently owns it).
pub fn cleanup_stale_lock_if_unlocked(data_dir: &Path) -> Result<bool, IpcError> {
    let run_dir = coordination_run_dir(data_dir);
    let lock_json_path = run_dir.join(INSTANCE_LOCK_FILE);
    if !lock_json_path.exists() {
        return Ok(false);
    }
    let os_lock_path = run_dir.join(INSTANCE_OS_LOCK_FILE);
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&os_lock_path)?;

    if file.try_lock_exclusive().is_err() {
        return Ok(false);
    }
    let _ = fs::remove_file(&lock_json_path);
    let _ = fs2::FileExt::unlock(&file);
    Ok(true)
}

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn verify_control_token(provided: Option<&str>, expected: &str) -> Result<(), IpcError> {
    match provided {
        Some(token) if constant_time_eq(token, expected) => Ok(()),
        _ => Err(IpcError::Unauthorized),
    }
}

/// Live AuthBroker handler invoked when `POST /internal/coremail-auth` passes token auth.
pub trait AuthBrokerHandler: Send + Sync {
    fn handle_auth(&self, req: BrokerAuthRequest) -> Result<BrokerAuthSuccess, AuthBrokerError>;
}

/// Default handler when no cached silent session is available yet.
#[derive(Default)]
pub struct DefaultAuthBrokerHandler;

impl AuthBrokerHandler for DefaultAuthBrokerHandler {
    fn handle_auth(&self, _req: BrokerAuthRequest) -> Result<BrokerAuthSuccess, AuthBrokerError> {
        Err(AuthBrokerError::InteractiveRequired)
    }
}

/// Shared state served by the local UDS control & auth-broker server.
#[derive(Clone)]
pub struct ControlServerConfig {
    pub control_token: String,
    pub broker_token: String,
    pub attach_info: AttachInfoResponse,
    pub auth_handler: Arc<dyn AuthBrokerHandler>,
    pub desktop_ipc: Arc<DesktopIpcService>,
}

fn parse_http_request(raw: &str) -> Option<(String, String, HashMap<String, String>, String)> {
    let (head, body) = raw.split_once("\r\n\r\n").unwrap_or((raw, ""));
    let mut lines = head.split("\r\n");
    let first = lines.next()?;
    let mut parts = first.split_whitespace();
    let method = parts.next()?.to_string();
    let path = parts.next()?.to_string();
    let mut headers = HashMap::new();
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    Some((method, path, headers, body.to_string()))
}

fn http_reason_for_status(status: u16) -> &'static str {
    match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        409 => "Conflict",
        499 => "Client Closed Request",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "Internal Server Error",
    }
}

fn format_json_http_response(status: u16, reason: &str, body: &str) -> String {
    format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}

pub fn dispatch_control_http_request(
    config: &ControlServerConfig,
    method: &str,
    path: &str,
    headers: &HashMap<String, String>,
    body: &str,
) -> String {
    if method == "POST" && path == PATH_CONTROL_ATTACH_INFO {
        let provided = headers.get(HEADER_CONTROL_TOKEN).map(String::as_str);
        if verify_control_token(provided, &config.control_token).is_err() {
            return format_json_http_response(
                401,
                "Unauthorized",
                r#"{"ok":false,"code":"CONTROL_UNAUTHORIZED"}"#,
            );
        }
        let resp_body = serde_json::to_string(&config.attach_info)
            .unwrap_or_else(|_| r#"{"ok":false}"#.to_string());
        return format_json_http_response(200, "OK", &resp_body);
    }

    if method == "POST" && path == PATH_CONTROL_DESKTOP_IPC {
        let provided = headers.get(HEADER_CONTROL_TOKEN).map(String::as_str);
        if verify_control_token(provided, &config.control_token).is_err() {
            return format_json_http_response(
                401,
                "Unauthorized",
                r#"{"ok":false,"code":"CONTROL_UNAUTHORIZED"}"#,
            );
        }
        // Every authenticated desktop-ipc request gets a schema-shaped
        // envelope at HTTP 200; protocol and idempotency failures live inside
        // `ok: false, error.code` so callers can distinguish them from a
        // transport outage and fall back to the deep link accordingly.
        let resp_body = config
            .desktop_ipc
            .handle_request_json(body, now_epoch_ms());
        return format_json_http_response(200, "OK", &resp_body);
    }

    if method == "POST" && path == PATH_INTERNAL_COREMAIL_AUTH {
        let provided = headers.get(HEADER_AUTH_BROKER_TOKEN).map(String::as_str);
        if verify_control_token(provided, &config.broker_token).is_err() {
            return format_json_http_response(
                401,
                "Unauthorized",
                r#"{"ok":false,"code":"AUTH_BROKER_UNAUTHORIZED"}"#,
            );
        }
        let parsed_req: BrokerAuthRequest = match serde_json::from_str(body.trim()) {
            Ok(req) => req,
            Err(_) => {
                return format_json_http_response(
                    400,
                    "Bad Request",
                    r#"{"ok":false,"code":"BAD_REQUEST"}"#,
                );
            }
        };
        return match config.auth_handler.handle_auth(parsed_req) {
            Ok(success) => {
                let resp_body = serde_json::to_string(&success)
                    .unwrap_or_else(|_| r#"{"ok":false}"#.to_string());
                format_json_http_response(200, "OK", &resp_body)
            }
            Err(err) => {
                let (status, code) = err.http_status_and_code();
                let resp_body = serde_json::json!({
                    "ok": false,
                    "code": code,
                    "message": err.to_string(),
                })
                .to_string();
                format_json_http_response(status, http_reason_for_status(status), &resp_body)
            }
        };
    }

    format_json_http_response(404, "Not Found", r#"{"ok":false,"code":"NOT_FOUND"}"#)
}

/// Starts the Unix Domain Socket HTTP/1.1 control server (`0600` permissions, stale socket cleanup).
#[cfg(unix)]
pub fn start_uds_control_server(
    socket_path: &Path,
    config: Arc<ControlServerConfig>,
) -> Result<tokio::task::JoinHandle<()>, IpcError> {
    use std::os::unix::fs::PermissionsExt;

    if socket_path.exists() {
        let _ = fs::remove_file(socket_path);
    }
    let listener = tokio::net::UnixListener::bind(socket_path)?;
    fs::set_permissions(socket_path, fs::Permissions::from_mode(0o600))?;

    let handle = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let cfg = Arc::clone(&config);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 16_384];
                if let Ok(n) = stream.read(&mut buf).await {
                    if n > 0 {
                        let text = String::from_utf8_lossy(&buf[..n]).into_owned();
                        let resp =
                            tokio::task::spawn_blocking(move || match parse_http_request(&text) {
                                Some((method, path, headers, body)) => {
                                    dispatch_control_http_request(
                                        &cfg, &method, &path, &headers, &body,
                                    )
                                }
                                None => format_json_http_response(
                                    400,
                                    "Bad Request",
                                    r#"{"ok":false,"code":"BAD_REQUEST"}"#,
                                ),
                            })
                            .await
                            .unwrap_or_else(|_| {
                                format_json_http_response(
                                    500,
                                    "Internal Server Error",
                                    r#"{"ok":false,"code":"INTERNAL_ERROR"}"#,
                                )
                            });
                        let _ = stream.write_all(resp.as_bytes()).await;
                    }
                }
            });
        }
    });

    Ok(handle)
}

pub fn format_attach_info_http_request(control_token: &str) -> String {
    format!(
        "POST {PATH_CONTROL_ATTACH_INFO} HTTP/1.1\r\nHost: localhost\r\n{HEADER_CONTROL_TOKEN}: {control_token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    )
}

pub fn parse_attach_info_http_response(resp: &[u8]) -> Result<AttachInfoResponse, IpcError> {
    let text = String::from_utf8_lossy(resp);
    let (head, body) = text
        .split_once("\r\n\r\n")
        .ok_or_else(|| std::io::Error::other("malformed HTTP response"))?;
    if !head.starts_with("HTTP/1.1 200") {
        return Err(IpcError::Unauthorized);
    }
    let parsed: AttachInfoResponse = serde_json::from_str(body.trim())?;
    Ok(parsed)
}

/// Probes an existing desktop holder via `POST /control/attach-info` over UDS (timeout 1500 ms).
#[cfg(unix)]
pub async fn probe_attach_info_uds(
    socket_path: &Path,
    control_token: &str,
) -> Result<AttachInfoResponse, IpcError> {
    let fut = async {
        let mut stream = tokio::net::UnixStream::connect(socket_path).await?;
        let req = format_attach_info_http_request(control_token);
        stream.write_all(req.as_bytes()).await?;
        let mut resp = Vec::new();
        stream.read_to_end(&mut resp).await?;
        parse_attach_info_http_response(&resp)
    };

    tokio::time::timeout(Duration::from_millis(ATTACH_PROBE_TIMEOUT_MS), fut)
        .await
        .map_err(|_| IpcError::Timeout)?
}

/// Starts the Windows Named Pipe HTTP/1.1 control & auth-broker server (`\\.\pipe\...`).
#[cfg(windows)]
pub fn start_named_pipe_control_server(
    pipe_name: &str,
    config: Arc<ControlServerConfig>,
) -> Result<tokio::task::JoinHandle<()>, IpcError> {
    use tokio::net::windows::named_pipe::ServerOptions;

    let pipe_path = pipe_name.to_string();
    let mut server = ServerOptions::new()
        .first_pipe_instance(true)
        .create(&pipe_path)?;

    let handle = tokio::spawn(async move {
        loop {
            if server.connect().await.is_err() {
                break;
            }
            let mut connected = server;
            let cfg = Arc::clone(&config);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 16_384];
                if let Ok(n) = connected.read(&mut buf).await {
                    if n > 0 {
                        let text = String::from_utf8_lossy(&buf[..n]).into_owned();
                        let resp =
                            tokio::task::spawn_blocking(move || match parse_http_request(&text) {
                                Some((method, path, headers, body)) => {
                                    dispatch_control_http_request(
                                        &cfg, &method, &path, &headers, &body,
                                    )
                                }
                                None => format_json_http_response(
                                    400,
                                    "Bad Request",
                                    r#"{"ok":false,"code":"BAD_REQUEST"}"#,
                                ),
                            })
                            .await
                            .unwrap_or_else(|_| {
                                format_json_http_response(
                                    500,
                                    "Internal Server Error",
                                    r#"{"ok":false,"code":"INTERNAL_ERROR"}"#,
                                )
                            });
                        let _ = connected.write_all(resp.as_bytes()).await;
                        let _ = connected.flush().await;
                    }
                }
            });

            match ServerOptions::new().create(&pipe_path) {
                Ok(next) => server = next,
                Err(_) => break,
            }
        }
    });

    Ok(handle)
}

/// Probes an existing desktop holder via `POST /control/attach-info` over Windows Named Pipe (1500 ms).
#[cfg(windows)]
pub async fn probe_attach_info_named_pipe(
    pipe_name: &str,
    control_token: &str,
) -> Result<AttachInfoResponse, IpcError> {
    use tokio::net::windows::named_pipe::ClientOptions;

    let pipe_path = pipe_name.to_string();
    let token = control_token.to_string();
    let fut = async move {
        let mut client = ClientOptions::new().open(&pipe_path)?;
        let req = format_attach_info_http_request(&token);
        client.write_all(req.as_bytes()).await?;
        let mut resp = Vec::new();
        client.read_to_end(&mut resp).await?;
        parse_attach_info_http_response(&resp)
    };

    tokio::time::timeout(Duration::from_millis(ATTACH_PROBE_TIMEOUT_MS), fut)
        .await
        .map_err(|_| IpcError::Timeout)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_local_dir_prefers_zymail_home_then_default() {
        let home = Path::new("/home/tester");
        assert_eq!(
            resolve_desktop_local_dir_from(Some(std::ffi::OsStr::new("/custom/home")), home),
            PathBuf::from("/custom/home")
        );
        assert_eq!(
            resolve_desktop_local_dir_from(Some(std::ffi::OsStr::new("   ")), home),
            home.join(".zymail")
        );
        assert_eq!(
            resolve_desktop_local_dir_from(None, home),
            home.join(".zymail")
        );
    }

    #[test]
    fn uds_path_stays_strictly_under_macos_104_bytes() {
        let path = build_ipc_socket_path(501, "a1b2c3d4e5f60708").unwrap();
        #[cfg(not(target_os = "windows"))]
        assert!(path.len() < MACOS_UDS_MAX_BYTES, "path too long: {path}");
        #[cfg(target_os = "windows")]
        assert!(path.starts_with(r"\\.\pipe\zymail-broker-"));
    }

    #[test]
    fn cleans_up_stale_lock_when_unlocked_and_preserves_live_lock() {
        let dir = tempfile::tempdir().unwrap();
        let record = InstanceLockV2 {
            schema_version: INSTANCE_LOCK_SCHEMA_VERSION,
            holder: SHELL_ID_STANDALONE.into(),
            pid: 999999,
            started_at_ms: now_epoch_ms(),
            control_socket_path: "/tmp/zm-501-deadbeef.sock".into(),
            control_token: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
                .into(),
        };

        write_instance_lock_atomic(
            &coordination_run_dir(dir.path()).join(INSTANCE_LOCK_FILE),
            &record,
        )
        .unwrap();
        assert!(cleanup_stale_lock_if_unlocked(dir.path()).unwrap());
        assert!(read_instance_lock(dir.path()).is_none());

        let guard = InstanceLockGuard::try_acquire_and_write(dir.path(), &record)
            .unwrap()
            .expect("should acquire lock");
        assert!(
            InstanceLockGuard::try_acquire_and_write(dir.path(), &record)
                .unwrap()
                .is_none()
        );
        assert!(!cleanup_stale_lock_if_unlocked(dir.path()).unwrap());
        assert_eq!(read_instance_lock(dir.path()), Some(record));
        drop(guard);
        assert!(read_instance_lock(dir.path()).is_none());
    }

    #[test]
    fn verifies_tokens_and_loopback_host_header() {
        let token = generate_hex_token_32().unwrap();
        assert_eq!(token.len(), 64);
        assert!(verify_control_token(Some(&token), &token).is_ok());
        assert!(verify_control_token(Some("wrong"), &token).is_err());
        assert!(verify_control_token(None, &token).is_err());

        assert!(validate_loopback_host_header("127.0.0.1:18423", 18423).is_ok());
        assert!(validate_loopback_host_header("[::1]:18423", 18423).is_ok());
        assert!(validate_loopback_host_header("evil.example:18423", 18423).is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn uds_control_server_serves_attach_info_and_rejects_bad_token() {
        let dir = tempfile::tempdir().unwrap();
        let sock = dir.path().join("ctrl.sock");
        let control_token = generate_hex_token_32().unwrap();
        let broker_token = generate_hex_token_32().unwrap();
        let expected = AttachInfoResponse {
            ok: true,
            holder: SHELL_ID_STANDALONE.into(),
            port: 18423,
            origin: format!("{}://{}:18423", "http", "127.0.0.1"),
            local_api_token: "d".repeat(64),
            auth_broker: AuthBrokerDescriptor {
                transport: "uds".into(),
                socket_path: Some(sock.display().to_string()),
                broker_url: None,
                broker_token: broker_token.clone(),
            },
        };
        let cfg = Arc::new(ControlServerConfig {
            control_token: control_token.clone(),
            broker_token,
            attach_info: expected.clone(),
            auth_handler: Arc::new(DefaultAuthBrokerHandler),
            desktop_ipc: Arc::new(DesktopIpcService::new(None)),
        });

        let handle = start_uds_control_server(&sock, cfg).unwrap();
        let got = probe_attach_info_uds(&sock, &control_token).await.unwrap();
        assert_eq!(got, expected);

        let err = probe_attach_info_uds(&sock, "bad-token").await.unwrap_err();
        assert!(matches!(err, IpcError::Unauthorized));

        handle.abort();
    }

    struct MockAuthHandler;
    impl AuthBrokerHandler for MockAuthHandler {
        fn handle_auth(
            &self,
            req: BrokerAuthRequest,
        ) -> Result<BrokerAuthSuccess, AuthBrokerError> {
            if req.request_id == "busy" {
                return Err(AuthBrokerError::InteractiveInProgress);
            }
            Ok(BrokerAuthSuccess {
                ok: true,
                sid: "SID_OK_999".into(),
                cookie_string: "Coremail.sid=SID_OK_999".into(),
                auth: Some("{\"ok\":true}".into()),
                final_url: "https://mail.corp.example/coremail/XT5/index.jsp?sid=SID_OK_999".into(),
                extracted_account: Some("alice@example.com".into()),
            })
        }
    }

    #[test]
    fn dispatches_internal_coremail_auth_success_and_error_codes() {
        let broker_token = generate_hex_token_32().unwrap();
        let cfg = ControlServerConfig {
            control_token: generate_hex_token_32().unwrap(),
            broker_token: broker_token.clone(),
            attach_info: AttachInfoResponse {
                ok: true,
                holder: SHELL_ID_STANDALONE.into(),
                port: 18423,
                origin: format!("{}://{}:18423", "http", "127.0.0.1"),
                local_api_token: "d".repeat(64),
                auth_broker: AuthBrokerDescriptor {
                    transport: "uds".into(),
                    socket_path: Some("/tmp/zm-test.sock".into()),
                    broker_url: None,
                    broker_token: broker_token.clone(),
                },
            },
            auth_handler: Arc::new(MockAuthHandler),
            desktop_ipc: Arc::new(DesktopIpcService::new(None)),
        };

        let raw_ok = format!(
            "POST {PATH_INTERNAL_COREMAIL_AUTH} HTTP/1.1\r\nHost: localhost\r\n{HEADER_AUTH_BROKER_TOKEN}: {broker_token}\r\n\r\n{{\"mode\":\"silent\",\"requestId\":\"req-1\"}}"
        );
        let (m, p, h, b) = parse_http_request(&raw_ok).unwrap();
        let resp_ok = dispatch_control_http_request(&cfg, &m, &p, &h, &b);
        assert!(resp_ok.starts_with("HTTP/1.1 200 OK"));
        assert!(resp_ok.contains("SID_OK_999"));

        let raw_busy = format!(
            "POST {PATH_INTERNAL_COREMAIL_AUTH} HTTP/1.1\r\nHost: localhost\r\n{HEADER_AUTH_BROKER_TOKEN}: {broker_token}\r\n\r\n{{\"mode\":\"interactive\",\"requestId\":\"busy\"}}"
        );
        let (m2, p2, h2, b2) = parse_http_request(&raw_busy).unwrap();
        let resp_busy = dispatch_control_http_request(&cfg, &m2, &p2, &h2, &b2);
        assert!(resp_busy.starts_with("HTTP/1.1 409 Conflict"));
        assert!(resp_busy.contains("AUTH_INTERACTIVE_IN_PROGRESS"));
    }

    #[test]
    fn desktop_ipc_route_requires_control_token_and_answers_negotiate() {
        let control_token = generate_hex_token_32().unwrap();
        let broker_token = generate_hex_token_32().unwrap();
        let cfg = ControlServerConfig {
            control_token: control_token.clone(),
            broker_token: broker_token.clone(),
            attach_info: AttachInfoResponse {
                ok: true,
                holder: SHELL_ID_STANDALONE.into(),
                port: 18423,
                origin: format!("{}://{}:18423", "http", "127.0.0.1"),
                local_api_token: "d".repeat(64),
                auth_broker: AuthBrokerDescriptor {
                    transport: "uds".into(),
                    socket_path: Some("/tmp/zm-test.sock".into()),
                    broker_url: None,
                    broker_token,
                },
            },
            auth_handler: Arc::new(DefaultAuthBrokerHandler),
            desktop_ipc: Arc::new(DesktopIpcService::new(None)),
        };

        let body = r#"{"schema_version":1,"protocol":"desktop-ipc-v1","protocol_version":"1.0","kind":"request","request_id":"req_route_1","principal":{"kind":"dsh-mail"},"action":"negotiate","timeout_ms":2000,"capabilities":["focus_window","draft_open_review"]}"#;
        let raw_ok = format!(
            "POST {PATH_CONTROL_DESKTOP_IPC} HTTP/1.1\r\nHost: localhost\r\n{HEADER_CONTROL_TOKEN}: {control_token}\r\n\r\n{body}"
        );
        let (m, p, h, b) = parse_http_request(&raw_ok).unwrap();
        let response = dispatch_control_http_request(&cfg, &m, &p, &h, &b);
        assert!(response.starts_with("HTTP/1.1 200 OK"));
        let (_, payload) = response.split_once("\r\n\r\n").unwrap();
        let parsed: serde_json::Value = serde_json::from_str(payload).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["action"], "negotiate");
        assert_eq!(
            parsed["result"]["capabilities"],
            serde_json::json!(["focus_window", "draft_open_review"])
        );

        let raw_bad = format!(
            "POST {PATH_CONTROL_DESKTOP_IPC} HTTP/1.1\r\nHost: localhost\r\n{HEADER_CONTROL_TOKEN}: wrong-token\r\n\r\n{body}"
        );
        let (m, p, h, b) = parse_http_request(&raw_bad).unwrap();
        let response = dispatch_control_http_request(&cfg, &m, &p, &h, &b);
        assert!(response.starts_with("HTTP/1.1 401 Unauthorized"));
        assert!(!response.contains("capabilities"));
    }
}
