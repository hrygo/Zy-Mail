//! Node 24 LTS Sidecar lifecycle manager (Scheme B: spawn only after non-empty canonical email).
//!
//! Guarantees:
//! - Injects `NODE_EXTRA_CA_CERTS`, `ZYMAIL_DISABLE_PLAYWRIGHT=1`, and `--use-system-ca`
//!   (NEVER sets `NODE_TLS_REJECT_UNAUTHORIZED=0`).
//! - Writes single-line `RuntimeStdinHandshake` JSON to child stdin and closes stdin immediately.
//! - Spawns dedicated async drain tasks for child stdout/stderr into rolling logs to prevent pipe
//!   buffer deadlocks.
//! - Polls `GET /api/health` for readiness (timeout 25 s) and supports `POST /api/auth/session-import`.
//! - Exponential backoff restart policy (max 3 retries: 1s / 2s / 4s) and graceful shutdown.

use crate::ipc_server::{AuthBrokerDescriptor, SHELL_ID_STANDALONE};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use thiserror::Error;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::{Child, Command};

pub const ENV_DISABLE_PLAYWRIGHT: &str = "ZYMAIL_DISABLE_PLAYWRIGHT";
pub const ENV_NODE_EXTRA_CA_CERTS: &str = "NODE_EXTRA_CA_CERTS";
pub const ENV_COREMAIL_LOCAL_DIR: &str = "COREMAIL_LOCAL_DIR";
pub const ENV_ZYMAIL_HOME: &str = "ZYMAIL_HOME";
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
    #[error("Windows Job Object binding failed: {0}")]
    JobObject(String),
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
    // The Node sidecar resolves its persistent store from ZYMAIL_HOME; point it
    // at the same data root the native shell owns for the instance lock/profile.
    env.insert(
        ENV_ZYMAIL_HOME.to_string(),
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
    BACKOFF_DELAYS_MS
        .get(idx)
        .copied()
        .map(Duration::from_millis)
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

/// Sends a best-effort wake signal to `POST /api/auth/session-wake` so the
/// sidecar scheduler checks session health immediately after focus/reopen.
pub async fn post_session_wake(port: u16, session_import_token: &str) -> Result<(), SidecarError> {
    let addr = format!("{LOOPBACK_IPV4}:{port}");
    let req = format!(
        "POST /api/auth/session-wake HTTP/1.1\r\nHost: {addr}\r\nx-coremail-session-import-token: {session_import_token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    let fut = async {
        let mut stream = TcpStream::connect(&addr).await?;
        stream.write_all(req.as_bytes()).await?;
        let mut buf = [0u8; 128];
        let _ = stream.read(&mut buf).await?;
        Ok::<(), std::io::Error>(())
    };
    let _ = tokio::time::timeout(Duration::from_secs(2), fut).await;
    Ok(())
}

#[cfg(windows)]
mod windows_job {
    use std::io;
    use std::os::windows::io::RawHandle;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob,
        JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
        TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    /// Owns the Windows Job Object that is bound to the Node sidecar.
    ///
    /// `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` makes the kernel terminate every
    /// process in the job when the last job handle closes. That includes a hard
    /// shell exit (crash, process::exit, Task Manager kill), so the Node sidecar
    /// and any children it spawned cannot outlive the shell.
    pub struct JobObject {
        handle: HANDLE,
    }

    // A job handle is a process-wide kernel object; moving it between threads is safe.
    unsafe impl Send for JobObject {}
    unsafe impl Sync for JobObject {}

    impl JobObject {
        pub fn create_and_assign(process: RawHandle) -> io::Result<Self> {
            let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
            if handle.is_null() {
                return Err(io::Error::last_os_error());
            }
            let job = Self { handle };

            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let configured = unsafe {
                SetInformationJobObject(
                    job.handle,
                    JobObjectExtendedLimitInformation,
                    &limits as *const _ as *const core::ffi::c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            };
            if configured == 0 {
                return Err(io::Error::last_os_error());
            }

            let assigned = unsafe { AssignProcessToJobObject(job.handle, process) };
            if assigned == 0 {
                return Err(io::Error::last_os_error());
            }

            // Verify the binding rather than trusting call success alone: the
            // limit must read back and the process must actually be in the job.
            if !job.kill_on_close_enabled()? {
                return Err(io::Error::other(
                    "sidecar job object is missing JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE",
                ));
            }
            if !job.contains_process(process)? {
                return Err(io::Error::other(
                    "sidecar process is not assigned to its job object",
                ));
            }
            Ok(job)
        }

        pub fn contains_process(&self, process: RawHandle) -> io::Result<bool> {
            let mut in_job: i32 = 0;
            let ok = unsafe { IsProcessInJob(process, self.handle, &mut in_job) };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(in_job != 0)
        }

        pub fn kill_on_close_enabled(&self) -> io::Result<bool> {
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
            let ok = unsafe {
                QueryInformationJobObject(
                    self.handle,
                    JobObjectExtendedLimitInformation,
                    &mut info as *mut _ as *mut core::ffi::c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                    std::ptr::null_mut(),
                )
            };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(info.BasicLimitInformation.LimitFlags & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE != 0)
        }

        pub fn terminate(&self, exit_code: u32) {
            let _ = unsafe { TerminateJobObject(self.handle, exit_code) };
        }
    }

    impl Drop for JobObject {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.handle);
            }
        }
    }
}

#[cfg(windows)]
fn bind_windows_job_object(child: &Child) -> Result<windows_job::JobObject, SidecarError> {
    let raw = child.raw_handle().ok_or_else(|| {
        SidecarError::JobObject("sidecar process handle is unavailable".to_string())
    })?;
    windows_job::JobObject::create_and_assign(raw)
        .map_err(|err| SidecarError::JobObject(err.to_string()))
}

/// Sends SIGTERM to the sidecar process. Returns `false` when the child has no
/// PID anymore (already reaped), which callers treat as a clean no-op.
#[cfg(unix)]
fn send_sigterm(child: &Child) -> bool {
    let Some(pid) = child.id() else {
        return false;
    };
    // SAFETY: kill(2) has no memory-safety preconditions and the PID comes from
    // the live Child handle this manager owns.
    let result = unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
    if result != 0 {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() != Some(libc::ESRCH) {
            tracing::warn!(pid, error = %err, "Failed to send SIGTERM to sidecar");
        }
    }
    true
}
pub struct ManagedSidecar {
    child: Child,
    #[cfg(windows)]
    job_object: windows_job::JobObject,
}

impl ManagedSidecar {
    #[cfg(all(test, unix))]
    pub(crate) fn from_test_child(child: Child) -> Self {
        Self { child }
    }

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

        #[cfg(windows)]
        let job_object = match bind_windows_job_object(&child) {
            Ok(job) => job,
            Err(err) => {
                // Without the kill-on-close job the sidecar could outlive the
                // shell, so refuse to continue with an unbound child.
                let _ = child.start_kill();
                let _ = child.wait().await;
                return Err(err);
            }
        };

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
                        crate::diagnostics::redact_sensitive_log_lines(&line)
                    );
                }
            });
        }
        if let Some(stderr) = child.stderr.take() {
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    tracing::warn!(
                        target: "sidecar::stderr",
                        "{}",
                        crate::diagnostics::redact_sensitive_log_lines(&line)
                    );
                }
            });
        }

        Ok(Self {
            child,
            #[cfg(windows)]
            job_object,
        })
    }

    /// Non-blocking poll of the child process exit code (`None` while still running).
    pub fn try_wait_exit_code(&mut self) -> Result<Option<i32>, SidecarError> {
        match self.child.try_wait() {
            Ok(Some(status)) => Ok(Some(status.code().unwrap_or(-1))),
            Ok(None) => Ok(None),
            Err(err) => Err(SidecarError::Io(err)),
        }
    }

    pub async fn shutdown(self) -> Result<(), SidecarError> {
        self.shutdown_with_grace(Duration::from_millis(SHUTDOWN_GRACE_MS))
            .await
    }

    /// Requests a graceful stop and waits up to `grace` before forcing
    /// termination. A child that already exited is a clean no-op.
    async fn shutdown_with_grace(mut self, grace: Duration) -> Result<(), SidecarError> {
        if self.child.try_wait()?.is_some() {
            return Ok(());
        }

        #[cfg(unix)]
        {
            // The sidecar relies on SIGTERM to close its WebUI listener and
            // release the SQLite database cleanly, so never skip this phase.
            if !send_sigterm(&self.child) {
                return Ok(());
            }
        }

        #[cfg(windows)]
        {
            // Windows has no POSIX SIGTERM delivery for a windowless child.
            // Terminate the job tree; KILL_ON_JOB_CLOSE stays armed if this
            // process exits before the wait completes.
            self.job_object.terminate(1);
        }

        #[cfg(not(any(unix, windows)))]
        {
            let _ = self.child.start_kill();
        }

        match tokio::time::timeout(grace, self.child.wait()).await {
            Ok(Ok(_status)) => Ok(()),
            Ok(Err(err)) => Err(SidecarError::Io(err)),
            Err(_) => {
                tracing::warn!(
                    grace_ms = grace.as_millis() as u64,
                    "Sidecar did not exit within the shutdown grace period; forcing termination"
                );
                #[cfg(windows)]
                self.job_object.terminate(1);
                let _ = self.child.start_kill();
                // Bound the post-kill reap so a wedged process cannot hang exit.
                let _ = tokio::time::timeout(
                    Duration::from_millis(SHUTDOWN_GRACE_MS),
                    self.child.wait(),
                )
                .await;
                Ok(())
            }
        }
    }
}

impl ManagedSidecar {
    /// Blocking variant of [`Self::shutdown`] for synchronous app-exit hooks
    /// (`RunEvent::Exit` / tray quit) where awaiting is not possible.
    pub fn shutdown_blocking(mut self) -> Result<(), SidecarError> {
        if self.child.try_wait()?.is_some() {
            return Ok(());
        }

        #[cfg(unix)]
        if !send_sigterm(&self.child) {
            return Ok(());
        }

        #[cfg(windows)]
        self.job_object.terminate(1);

        #[cfg(not(any(unix, windows)))]
        let _ = self.child.start_kill();

        let deadline = std::time::Instant::now() + Duration::from_millis(SHUTDOWN_GRACE_MS);
        loop {
            if self.child.try_wait()?.is_some() {
                return Ok(());
            }
            if std::time::Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }

        tracing::warn!(
            grace_ms = SHUTDOWN_GRACE_MS,
            "Sidecar did not exit within the shutdown grace period; forcing termination"
        );
        #[cfg(windows)]
        self.job_object.terminate(1);
        let _ = self.child.start_kill();
        let kill_deadline = std::time::Instant::now() + Duration::from_millis(SHUTDOWN_GRACE_MS);
        while self.child.try_wait()?.is_none() {
            if std::time::Instant::now() >= kill_deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        Ok(())
    }
}

/// Host port driven by the Sidecar supervisor loop. The lifecycle state machine
/// implements this so supervision stays in this module without depending on the
/// snapshot internals.
pub trait SidecarSupervisionHost: Send + Sync + 'static {
    /// Polls the owned child without blocking. `None` ends supervision (no live
    /// shell resources or no owned child); an error is treated like exit code -1.
    fn poll_supervised_sidecar_exit(&self) -> Option<Result<Option<i32>, SidecarError>>;

    /// Moves the runtime to `StartingSidecar` before a restart backoff.
    /// Returns `false` when shell resources are gone and supervision must stop.
    fn on_supervisor_restart_scheduled(
        &self,
        exit_code: i32,
        attempt: u32,
        backoff: Duration,
    ) -> bool;

    /// Installs a respawned child that passed its health probe and marks the
    /// runtime `Ready`. Returns `false` when shell resources are gone.
    fn on_supervisor_restarted(&self, sidecar: ManagedSidecar) -> bool;

    /// Moves the runtime to `Error` after all automatic restart attempts fail.
    fn on_supervisor_restart_exhausted(&self, exit_code: i32);
}

/// Spawns the health supervision loop for a shell-owned Sidecar.
///
/// Every two seconds it polls the owned child. On an unexpected exit it schedules
/// exponential-backoff restarts (1s/2s/4s, at most three) through the host port,
/// waits for `/api/health`, and installs the replacement before resetting the
/// tracker. When the third attempt is exhausted (or the host drops its slot) the
/// task exits.
pub fn spawn_sidecar_supervisor<H: SidecarSupervisionHost>(
    host: Arc<H>,
    spec: SidecarLaunchSpec,
    port: u16,
    local_api_token: String,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut tracker = RestartTracker::new();
        let mut interval = tokio::time::interval(Duration::from_secs(2));
        // Skip the immediate first tick.
        interval.tick().await;
        loop {
            interval.tick().await;
            let Some(polled) = host.poll_supervised_sidecar_exit() else {
                break;
            };
            let Some(code) = (match polled {
                Ok(code) => code,
                Err(_) => Some(-1),
            }) else {
                continue;
            };

            let Some(delay) = tracker.record_crash() else {
                host.on_supervisor_restart_exhausted(code);
                tracing::error!(exit_code = code, "Sidecar crash recovery exhausted");
                break;
            };

            tracing::warn!(
                exit_code = code,
                attempt = tracker.attempts(),
                backoff_ms = delay.as_millis() as u64,
                "Sidecar exited unexpectedly; scheduling automatic restart"
            );
            if !host.on_supervisor_restart_scheduled(code, tracker.attempts(), delay) {
                break;
            }
            tokio::time::sleep(delay).await;

            match ManagedSidecar::spawn(&spec).await {
                Ok(new_sidecar) => {
                    match wait_for_health_ready(port, &local_api_token, HEALTH_READY_TIMEOUT_MS)
                        .await
                    {
                        Ok(()) => {
                            if !host.on_supervisor_restarted(new_sidecar) {
                                break;
                            }
                            tracker.reset_after_healthy();
                        }
                        Err(err) => {
                            drop(new_sidecar);
                            tracing::error!(error = %err, "Restarted sidecar failed health probe");
                        }
                    }
                }
                Err(err) => {
                    tracing::error!(error = %err, "Failed to respawn sidecar");
                }
            }
        }
    })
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
        assert_eq!(
            env.get(ENV_DISABLE_PLAYWRIGHT).map(String::as_str),
            Some("1")
        );
        assert!(env.contains_key(ENV_NODE_EXTRA_CA_CERTS));
        assert!(!env.contains_key("NODE_TLS_REJECT_UNAUTHORIZED"));

        let line = serialize_handshake_line(&spec.handshake).unwrap();
        assert!(line.ends_with('\n'));
        assert!(line.contains("\"canonicalAccountEmail\":\"alice@example.com\""));
    }

    #[test]
    fn enforces_three_step_exponential_backoff() {
        assert_eq!(
            restart_backoff_for_attempt(0),
            Some(Duration::from_millis(1_000))
        );
        assert_eq!(
            restart_backoff_for_attempt(1),
            Some(Duration::from_millis(2_000))
        );
        assert_eq!(
            restart_backoff_for_attempt(2),
            Some(Duration::from_millis(4_000))
        );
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
        let listener = TcpListener::bind(format!("{LOOPBACK_IPV4}:0"))
            .await
            .unwrap();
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
        assert_eq!(
            resolved.entry_script,
            sidecar.join("bin").join("zy-mail.js")
        );
        assert!(resolved.bundled_ca_pem.is_some());
    }
    #[test]
    fn passes_zymail_home_to_the_sidecar_data_root() {
        let spec = sample_spec("alice@example.com");
        let env = build_sidecar_env(&spec);
        let expected = spec.data_dir.display().to_string();
        assert_eq!(env.get(ENV_ZYMAIL_HOME), Some(&expected));
        assert_eq!(env.get(ENV_COREMAIL_LOCAL_DIR), Some(&expected));
    }

    #[cfg(unix)]
    async fn wait_for_path(path: &std::path::Path) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            if path.exists() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("timed out waiting for {}", path.display());
    }

    #[cfg(unix)]
    fn spawn_shell(script: &str) -> Child {
        Command::new("sh")
            .arg("-c")
            .arg(script)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn sh")
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shutdown_sends_sigterm_and_waits_for_a_graceful_exit() {
        let dir = tempfile::tempdir().unwrap();
        let ready = dir.path().join("ready");
        let graceful = dir.path().join("graceful");
        let script = format!(
            "trap 'echo graceful > \"{}\"; exit 0' TERM; : > \"{}\"; while :; do sleep 0.05; done",
            graceful.display(),
            ready.display()
        );
        let child = spawn_shell(&script);
        wait_for_path(&ready).await;

        let started = std::time::Instant::now();
        ManagedSidecar::from_test_child(child)
            .shutdown_with_grace(Duration::from_secs(2))
            .await
            .unwrap();
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "a SIGTERM handler should let the child exit before escalation"
        );
        assert_eq!(
            std::fs::read_to_string(&graceful)
                .unwrap_or_default()
                .trim(),
            "graceful",
            "the child must receive SIGTERM and run its handler before the grace period expires"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shutdown_escalates_to_sigkill_when_the_child_ignores_sigterm() {
        let dir = tempfile::tempdir().unwrap();
        let ready = dir.path().join("ready");
        let script = format!(
            "trap '' TERM; : > \"{}\"; while :; do sleep 0.05; done",
            ready.display()
        );
        let child = spawn_shell(&script);
        wait_for_path(&ready).await;

        let started = std::time::Instant::now();
        ManagedSidecar::from_test_child(child)
            .shutdown_with_grace(Duration::from_millis(200))
            .await
            .unwrap();
        assert!(
            started.elapsed() >= Duration::from_millis(200),
            "shutdown must wait out the grace period before forcing termination"
        );
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "fallback should not wait much longer than the grace period"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shutdown_of_an_already_exited_child_is_a_clean_noop() {
        let mut child = Command::new("sh")
            .arg("-c")
            .arg("exit 0")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while child.try_wait().unwrap().is_none() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "helper child did not exit in time"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        let started = std::time::Instant::now();
        ManagedSidecar::from_test_child(child)
            .shutdown_with_grace(Duration::from_secs(2))
            .await
            .unwrap();
        assert!(started.elapsed() < Duration::from_millis(500));
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn shutdown_blocking_sends_sigterm_and_waits_for_the_handler() {
        let dir = tempfile::tempdir().unwrap();
        let ready = dir.path().join("ready");
        let graceful = dir.path().join("graceful");
        let script = format!(
            "trap 'echo graceful > \"{}\"; exit 0' TERM; : > \"{}\"; while :; do sleep 0.05; done",
            graceful.display(),
            ready.display()
        );
        let child = spawn_shell(&script);
        wait_for_path(&ready).await;

        let started = std::time::Instant::now();
        ManagedSidecar::from_test_child(child)
            .shutdown_blocking()
            .unwrap();
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(
            std::fs::read_to_string(&graceful)
                .unwrap_or_default()
                .trim(),
            "graceful"
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_job_object_is_bound_with_kill_on_close() {
        let mut child = Command::new("cmd.exe")
            .args(["/C", "ping", "-n", "30", "127.0.0.1"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn helper child");
        let raw = child.raw_handle().expect("child raw handle");
        let job = windows_job::JobObject::create_and_assign(raw).expect("bind job object");
        assert!(job.kill_on_close_enabled().unwrap());
        assert!(job.contains_process(raw).unwrap());

        // Closing the only job handle must terminate the assigned child even
        // without an explicit TerminateProcess call.
        drop(job);
        let status = tokio::time::timeout(Duration::from_secs(5), child.wait())
            .await
            .expect("closing the job handle must terminate the child")
            .unwrap();
        assert!(!status.success());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn shutdown_terminates_the_job_object_tree() {
        let child = Command::new("cmd.exe")
            .args(["/C", "ping", "-n", "30", "127.0.0.1"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn helper child");
        let raw = child.raw_handle().expect("child raw handle");
        let job_object = windows_job::JobObject::create_and_assign(raw).expect("bind job object");
        let sidecar = ManagedSidecar { child, job_object };
        tokio::time::timeout(Duration::from_secs(5), sidecar.shutdown())
            .await
            .expect("shutdown must not hang")
            .unwrap();
    }
}
