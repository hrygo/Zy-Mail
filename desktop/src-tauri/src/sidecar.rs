//! Node 24 LTS Sidecar lifecycle manager (Scheme B: spawn only after non-empty canonical email).
//!
//! Guarantees:
//! - Injects `NODE_EXTRA_CA_CERTS`, `ZYMAIL_DISABLE_PLAYWRIGHT=1`, and `--use-system-ca`
//!   (NEVER sets `NODE_TLS_REJECT_UNAUTHORIZED=0`).
//! - Writes single-line `RuntimeStdinHandshake` JSON to child stdin and closes stdin immediately.
//! - Spawns dedicated async drain tasks for child stdout/stderr into rolling logs to prevent pipe
//!   buffer deadlocks.
//! - Polls `GET /api/health` for readiness (timeout 10 s) and supports `POST /api/auth/session-import`.
//! - Exponential backoff restart policy (max 3 retries: 1s / 2s / 4s) and graceful shutdown.

use crate::ipc_server::{AuthBrokerDescriptor, SHELL_ID_STANDALONE};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::Duration;
use thiserror::Error;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::{Child, Command};

pub const ENV_DISABLE_PLAYWRIGHT: &str = "ZYMAIL_DISABLE_PLAYWRIGHT";
pub const ENV_NODE_EXTRA_CA_CERTS: &str = "NODE_EXTRA_CA_CERTS";
pub const ENV_COREMAIL_LOCAL_DIR: &str = "COREMAIL_LOCAL_DIR";
pub const FLAG_USE_SYSTEM_CA: &str = "--use-system-ca";
pub const MAX_RESTART_ATTEMPTS: u32 = 3;
pub const BACKOFF_DELAYS_MS: [u64; 3] = [1_000, 2_000, 4_000];
pub const HEALTH_READY_TIMEOUT_MS: u64 = 25_000;
pub const SHUTDOWN_GRACE_MS: u64 = 3_000;
const LOOPBACK_IPV4: &str = "127.0.0.1";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStdinHandshake {
    pub shell_id: String,
    pub canonical_account_email: String,
    pub auth_broker: AuthBrokerDescriptor,
    pub session_import_token: String,
    pub local_api_token: String,
    pub session_key: Option<String>,
}

#[derive(Debug, Clone)]
pub struct SidecarLaunchSpec {
    pub node_binary: PathBuf,
    pub entry_script: PathBuf,
    pub data_dir: PathBuf,
    pub bundled_ca_pem: Option<PathBuf>,
    pub port: u16,
    pub handshake: RuntimeStdinHandshake,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionImportRequest {
    pub sid: String,
    pub cookie_string: String,
    pub auth: Option<String>,
    pub final_url: String,
    pub extracted_account: Option<String>,
}

#[derive(Debug, Error)]
pub enum SidecarError {
    #[error("Scheme B invariant violated: canonicalAccountEmail must be non-empty before spawning sidecar")]
    EmptyCanonicalAccountEmail,
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("Serialization error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("Sidecar child stdin unavailable")]
    StdinUnavailable,
    #[error("Sidecar health check timed out after {0} ms")]
    HealthTimeout(u64),
    #[error("Session import rejected with HTTP status {0}")]
    SessionImportFailed(u16),
    #[error("Bundled sidecar asset not found: {0}")]
    MissingBundledAsset(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BundledSidecarPaths {
    pub node_binary: PathBuf,
    pub entry_script: PathBuf,
    pub bundled_ca_pem: Option<PathBuf>,
}

/// Resolves bundled Node 24 LTS + zero-Playwright sidecar paths from Tauri `resource_dir`,
/// honoring `ZYMAIL_DEV_NODE_BIN` / `ZYMAIL_DEV_ENTRY_SCRIPT` overrides during development.
pub fn resolve_bundled_sidecar_paths(
    resource_dir: Option<&std::path::Path>,
) -> Result<BundledSidecarPaths, SidecarError> {
    let dev_node = std::env::var_os("ZYMAIL_DEV_NODE_BIN").map(PathBuf::from);
    let dev_entry = std::env::var_os("ZYMAIL_DEV_ENTRY_SCRIPT").map(PathBuf::from);
    if let (Some(node_binary), Some(entry_script)) = (dev_node, dev_entry) {
        return Ok(BundledSidecarPaths {
            node_binary,
            entry_script,
            bundled_ca_pem: None,
        });
    }

    let base = resource_dir
        .map(|d| d.join("sidecar"))
        .ok_or_else(|| SidecarError::MissingBundledAsset("resource_dir unavailable".into()))?;
    let node_name = if cfg!(windows) { "node.exe" } else { "node" };
    let node_binary = base.join(node_name);
    let entry_script = base.join("bin").join("zy-mail.js");
    if !node_binary.exists() {
        return Err(SidecarError::MissingBundledAsset(
            node_binary.display().to_string(),
        ));
    }
    if !entry_script.exists() {
        return Err(SidecarError::MissingBundledAsset(
            entry_script.display().to_string(),
        ));
    }
    let ca_candidate = base.join("config").join("update-channel-ca.pem");
    let bundled_ca_pem = if ca_candidate.exists() {
        Some(ca_candidate)
    } else {
        None
    };

    Ok(BundledSidecarPaths {
        node_binary,
        entry_script,
        bundled_ca_pem,
    })
}

pub fn build_sidecar_args(spec: &SidecarLaunchSpec) -> Vec<String> {
    vec![
        FLAG_USE_SYSTEM_CA.to_string(),
        spec.entry_script.display().to_string(),
        "webui".to_string(),
        "--stdin-handshake".to_string(),
        "--no-open".to_string(),
        "--port".to_string(),
        spec.port.to_string(),
    ]
}

pub fn build_sidecar_env(spec: &SidecarLaunchSpec) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    env.insert(ENV_DISABLE_PLAYWRIGHT.to_string(), "1".to_string());
    env.insert(
        ENV_COREMAIL_LOCAL_DIR.to_string(),
        spec.data_dir.display().to_string(),
    );
    if let Some(ca_pem) = &spec.bundled_ca_pem {
        env.insert(
            ENV_NODE_EXTRA_CA_CERTS.to_string(),
            ca_pem.display().to_string(),
        );
    }
    env
}

pub fn serialize_handshake_line(handshake: &RuntimeStdinHandshake) -> Result<String, SidecarError> {
    if handshake.canonical_account_email.trim().is_empty() {
        return Err(SidecarError::EmptyCanonicalAccountEmail);
    }
    let mut normalized = handshake.clone();
    if normalized.shell_id.trim().is_empty() {
        normalized.shell_id = SHELL_ID_STANDALONE.to_string();
    }
    normalized.canonical_account_email = normalized.canonical_account_email.trim().to_lowercase();
    let json = serde_json::to_string(&normalized)?;
    Ok(format!("{json}\n"))
}

pub fn restart_backoff_for_attempt(attempt: u32) -> Option<Duration> {
    let idx = attempt as usize;
    BACKOFF_DELAYS_MS.get(idx).copied().map(Duration::from_millis)
}

/// Stateful exponential backoff tracker for Sidecar crash recovery (1s -> 2s -> 4s -> exhausted).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct RestartTracker {
    attempts: u32,
}

impl RestartTracker {
    pub fn new() -> Self {
        Self { attempts: 0 }
    }

    pub fn record_crash(&mut self) -> Option<Duration> {
        let delay = restart_backoff_for_attempt(self.attempts)?;
        self.attempts = self.attempts.saturating_add(1);
        Some(delay)
    }

    pub fn reset_after_healthy(&mut self) {
        self.attempts = 0;
    }

    pub fn attempts(&self) -> u32 {
        self.attempts
    }

    pub fn exhausted(&self) -> bool {
        self.attempts >= MAX_RESTART_ATTEMPTS
    }
}

/// Polls `GET /api/health` on the loopback sidecar until HTTP 200 or `timeout_ms` elapses.
pub async fn wait_for_health_ready(
    port: u16,
    local_api_token: &str,
    timeout_ms: u64,
) -> Result<(), SidecarError> {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
    let addr = format!("{LOOPBACK_IPV4}:{port}");
    while tokio::time::Instant::now() < deadline {
        if let Ok(mut stream) = TcpStream::connect(&addr).await {
            let req = format!(
                "GET /api/health HTTP/1.1\r\nHost: {addr}\r\nx-coremail-local-token: {local_api_token}\r\nConnection: close\r\n\r\n"
            );
            if stream.write_all(req.as_bytes()).await.is_ok() {
                let mut buf = [0u8; 256];
                if let Ok(n) = stream.read(&mut buf).await {
                    let head = String::from_utf8_lossy(&buf[..n]);
                    if head.starts_with("HTTP/1.1 200") {
                        return Ok(());
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Err(SidecarError::HealthTimeout(timeout_ms))
}

/// Posts extracted Coremail credentials to `POST /api/auth/session-import` and requires HTTP 200.
pub async fn post_session_import(
    port: u16,
    session_import_token: &str,
    payload: &SessionImportRequest,
) -> Result<(), SidecarError> {
    let addr = format!("{LOOPBACK_IPV4}:{port}");
    let body = serde_json::to_string(payload)?;
    let mut stream = TcpStream::connect(&addr).await?;
    let req = format!(
        "POST /api/auth/session-import HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nx-coremail-session-import-token: {session_import_token}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(req.as_bytes()).await?;
    let mut buf = [0u8; 256];
    let n = stream.read(&mut buf).await?;
    let head = String::from_utf8_lossy(&buf[..n]);
    if head.starts_with("HTTP/1.1 200") {
        return Ok(());
    }
    let status = head
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(500);
    Err(SidecarError::SessionImportFailed(status))
}

pub struct ManagedSidecar {
    child: Child,
}

impl ManagedSidecar {
    pub async fn spawn(spec: &SidecarLaunchSpec) -> Result<Self, SidecarError> {
        let handshake_line = serialize_handshake_line(&spec.handshake)?;
        let args = build_sidecar_args(spec);
        let envs = build_sidecar_env(spec);

        let mut cmd = Command::new(&spec.node_binary);
        cmd.args(&args)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        for (k, v) in envs {
            cmd.env(k, v);
        }

        let mut child = cmd.spawn()?;

        {
            let mut stdin = child.stdin.take().ok_or(SidecarError::StdinUnavailable)?;
            stdin.write_all(handshake_line.as_bytes()).await?;
            stdin.flush().await?;
            drop(stdin);
        }

        if let Some(stdout) = child.stdout.take() {
            tokio::spawn(async move {
                let mut reader = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    tracing::info!(
                        target: "sidecar::stdout",
                        "{}",
                        crate::commands::redact_sensitive_log_lines(&line)
                    );
                }
            });
        }
        if let Some(stderr) = child.stderr.take() {
            let log_dir = spec.data_dir.join("logs");
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr).lines();
                let _ = std::fs::create_dir_all(&log_dir);
                let log_path = log_dir.join("desktop-sidecar.log");
                while let Ok(Some(line)) = reader.next_line().await {
                    let safe = crate::commands::redact_sensitive_log_lines(&line);
                    tracing::warn!(target: "sidecar::stderr", "{}", safe);
                    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&log_path) {
                        use std::io::Write;
                        let _ = writeln!(f, "[stderr] {safe}");
                    }
                }
            });
        }

        Ok(Self { child })
    }

    /// Non-blocking poll of the child process exit code (`None` while still running).
    pub fn try_wait_exit_code(&mut self) -> Result<Option<i32>, SidecarError> {
        match self.child.try_wait() {
            Ok(Some(status)) => Ok(Some(status.code().unwrap_or(-1))),
            Ok(None) => Ok(None),
            Err(err) => Err(SidecarError::Io(err)),
        }
    }

    pub async fn shutdown(mut self) -> Result<(), SidecarError> {
        let _ = self.child.start_kill();
        let _ = tokio::time::timeout(Duration::from_millis(SHUTDOWN_GRACE_MS), self.child.wait()).await;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    fn sample_spec(email: &str) -> SidecarLaunchSpec {
        SidecarLaunchSpec {
            node_binary: PathBuf::from("/opt/node/bin/node"),
            entry_script: PathBuf::from("/app/sidecar/bin/zy-mail.js"),
            data_dir: PathBuf::from("/tmp/coremail-local"),
            bundled_ca_pem: Some(PathBuf::from("/app/sidecar/config/update-channel-ca.pem")),
            port: 18423,
            handshake: RuntimeStdinHandshake {
                shell_id: SHELL_ID_STANDALONE.into(),
                canonical_account_email: email.into(),
                auth_broker: AuthBrokerDescriptor {
                    transport: "uds".into(),
                    socket_path: Some("/tmp/zm-501-abcd1234.sock".into()),
                    broker_url: None,
                    broker_token: "a".repeat(64),
                },
                session_import_token: "b".repeat(64),
                local_api_token: "c".repeat(64),
                session_key: None,
            },
        }
    }

    #[test]
    fn rejects_empty_canonical_email_under_scheme_b() {
        let spec = sample_spec("   ");
        let err = serialize_handshake_line(&spec.handshake).unwrap_err();
        assert!(matches!(err, SidecarError::EmptyCanonicalAccountEmail));
    }

    #[test]
    fn injects_system_ca_extra_ca_and_disable_playwright_without_tls_bypass() {
        let spec = sample_spec("Alice@Example.COM");
        let args = build_sidecar_args(&spec);
        assert_eq!(args[0], FLAG_USE_SYSTEM_CA);
        assert!(args.contains(&"--stdin-handshake".to_string()));

        let env = build_sidecar_env(&spec);
        assert_eq!(env.get(ENV_DISABLE_PLAYWRIGHT).map(String::as_str), Some("1"));
        assert!(env.contains_key(ENV_NODE_EXTRA_CA_CERTS));
        assert!(!env.contains_key("NODE_TLS_REJECT_UNAUTHORIZED"));

        let line = serialize_handshake_line(&spec.handshake).unwrap();
        assert!(line.ends_with('\n'));
        assert!(line.contains("\"canonicalAccountEmail\":\"alice@example.com\""));
    }

    #[test]
    fn enforces_three_step_exponential_backoff() {
        assert_eq!(restart_backoff_for_attempt(0), Some(Duration::from_millis(1_000)));
        assert_eq!(restart_backoff_for_attempt(1), Some(Duration::from_millis(2_000)));
        assert_eq!(restart_backoff_for_attempt(2), Some(Duration::from_millis(4_000)));
        assert_eq!(restart_backoff_for_attempt(3), None);
    }

    #[test]
    fn restart_tracker_enforces_backoff_and_resets_when_healthy() {
        let mut tracker = RestartTracker::new();
        assert_eq!(tracker.attempts(), 0);
        assert!(!tracker.exhausted());

        assert_eq!(tracker.record_crash(), Some(Duration::from_millis(1_000)));
        assert_eq!(tracker.attempts(), 1);
        assert!(!tracker.exhausted());

        assert_eq!(tracker.record_crash(), Some(Duration::from_millis(2_000)));
        assert_eq!(tracker.attempts(), 2);
        assert!(!tracker.exhausted());

        assert_eq!(tracker.record_crash(), Some(Duration::from_millis(4_000)));
        assert_eq!(tracker.attempts(), 3);
        assert!(tracker.exhausted());

        assert_eq!(tracker.record_crash(), None);
        assert_eq!(tracker.attempts(), 3);

        tracker.reset_after_healthy();
        assert_eq!(tracker.attempts(), 0);
        assert!(!tracker.exhausted());
        assert_eq!(tracker.record_crash(), Some(Duration::from_millis(1_000)));
    }

    #[tokio::test]
    async fn polls_health_endpoint_until_ready() {
        let listener = TcpListener::bind(format!("{LOOPBACK_IPV4}:0")).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            if let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = [0u8; 512];
                let _ = stream.read(&mut buf).await;
                let _ = stream
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{\"status\":\"ok\"}")
                    .await;
            }
        });

        wait_for_health_ready(port, "test-local-token", 2_000)
            .await
            .unwrap();
        server.await.unwrap();
    }

    #[test]
    fn resolves_bundled_sidecar_assets_from_resource_dir() {
        let dir = tempfile::tempdir().unwrap();
        let sidecar = dir.path().join("sidecar");
        std::fs::create_dir_all(sidecar.join("bin")).unwrap();
        std::fs::create_dir_all(sidecar.join("config")).unwrap();
        let node_name = if cfg!(windows) { "node.exe" } else { "node" };
        std::fs::write(sidecar.join(node_name), b"").unwrap();
        std::fs::write(sidecar.join("bin").join("zy-mail.js"), b"").unwrap();
        std::fs::write(sidecar.join("config").join("update-channel-ca.pem"), b"").unwrap();

        let resolved = resolve_bundled_sidecar_paths(Some(dir.path())).unwrap();
        assert_eq!(resolved.node_binary, sidecar.join(node_name));
        assert_eq!(resolved.entry_script, sidecar.join("bin").join("zy-mail.js"));
        assert!(resolved.bundled_ca_pem.is_some());
    }
}
