//! Desktop lifecycle state machine: phases, snapshots, legacy takeover and
//! Sidecar start/stop orchestration (Decisions D2, D3, D5).
//!
//! Enforces:
//! - Decision D5: Detects legacy 1.29.0 LaunchAgent / Scheduled Task and pauses in
//!   `DesktopPhase::NeedsLegacyMigration` until the user explicitly confirms in-place takeover.
//! - ADR-03: Single authoritative persistent data root `ZYMAIL_HOME` (default `~/.zymail`)
//!   with `instance-lock.json` v2 + OS flock/LockFileEx; attaches to an existing live holder
//!   instead of spawning a second Sidecar. Legacy `~/.coremail-local` / `COREMAIL_LOCAL_DIR`
//!   data is adopted once by the takeover flow.
//! - Decision D3 (Scheme B): Never spawns Node 24 LTS Sidecar until a non-empty
//!   `canonical_account_email` is established by shell-first login.
//! - Graceful shutdown: Stops Sidecar, aborts UDS IPC server, removes socket file, and drops
//!   `InstanceLockGuard` (cleaning up `instance-lock.json`).
//! - Child process lifecycle and health supervision live in `sidecar.rs`; Tauri
//!   command adapters live in `commands.rs`.

use crate::cli_migration::{
    probe_legacy_takeover, record_takeover_failure, run_legacy_takeover, LegacyServiceController,
    LegacyServiceDetection, LegacyTakeoverPaths, MigrationError, MigrationOutcome,
    TakeoverDecision, TakeoverPreview,
};
use crate::desktop_ipc::{DesktopIpcHandler, DesktopIpcService};
use crate::ipc_server::{
    build_ipc_socket_path, cleanup_stale_lock_if_unlocked, generate_hex_token_32, now_epoch_ms,
    read_instance_lock, AttachInfoResponse, AuthBrokerDescriptor, AuthBrokerHandler,
    ControlServerConfig, DefaultAuthBrokerHandler, InstanceLockGuard, InstanceLockV2, IpcError,
    INSTANCE_LOCK_SCHEMA_VERSION, SHELL_ID_STANDALONE,
};
use crate::keychain::{
    local_kek_path, resolve_or_create_kek_with_fallback, KekResolution, KeychainError,
    KeyringBackend,
};
use crate::sidecar::{
    post_session_import, spawn_sidecar_supervisor, wait_for_health_ready, ManagedSidecar,
    RuntimeStdinHandshake, SessionImportRequest, SidecarError, SidecarLaunchSpec,
    SidecarSupervisionHost, HEALTH_READY_TIMEOUT_MS, MAX_RESTART_ATTEMPTS,
};
use serde::{Deserialize, Serialize};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use thiserror::Error;

const LOOPBACK_IPV4: &str = "127.0.0.1";
pub const DESKTOP_PROFILE_FILE: &str = "desktop-profile.json";
pub const DESKTOP_PROFILE_SCHEMA_VERSION: u32 = 1;

/// Non-secret desktop shell profile persisted in `data_dir/run/desktop-profile.json`
/// so subsequent launches and post-migration restarts can auto-start the Sidecar
/// using the existing encrypted `session.enc` + OS Keychain KEK.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopProfile {
    pub schema_version: u32,
    pub canonical_account_email: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coremail_url: Option<String>,
    pub updated_at_ms: u64,
}

pub fn read_desktop_profile(data_dir: &Path) -> Option<DesktopProfile> {
    let raw = std::fs::read_to_string(
        crate::ipc_server::coordination_run_dir(data_dir).join(DESKTOP_PROFILE_FILE),
    )
    .ok()?;
    let parsed: DesktopProfile = serde_json::from_str(&raw).ok()?;
    let email = parsed.canonical_account_email.trim().to_lowercase();
    if email.is_empty() {
        return None;
    }
    Some(DesktopProfile {
        schema_version: parsed.schema_version,
        canonical_account_email: email,
        coremail_url: parsed
            .coremail_url
            .map(|u| u.trim().to_string())
            .filter(|u| !u.is_empty()),
        updated_at_ms: parsed.updated_at_ms,
    })
}

pub fn save_desktop_profile(
    data_dir: &Path,
    profile: &DesktopProfile,
) -> Result<(), std::io::Error> {
    let email = profile.canonical_account_email.trim().to_lowercase();
    if email.is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "canonical_account_email cannot be empty",
        ));
    }
    let run_dir = crate::ipc_server::coordination_run_dir(data_dir);
    std::fs::create_dir_all(&run_dir)?;
    let normalized = DesktopProfile {
        schema_version: DESKTOP_PROFILE_SCHEMA_VERSION,
        canonical_account_email: email,
        coremail_url: profile
            .coremail_url
            .as_deref()
            .map(str::trim)
            .filter(|u| !u.is_empty())
            .map(str::to_string),
        updated_at_ms: profile.updated_at_ms,
    };
    let json = serde_json::to_string_pretty(&normalized)
        .map_err(|e| std::io::Error::other(e.to_string()))?;
    let target = run_dir.join(DESKTOP_PROFILE_FILE);
    let tmp = run_dir.join(format!("{DESKTOP_PROFILE_FILE}.tmp"));
    std::fs::write(&tmp, json)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, &target)?;
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopPhase {
    Initializing,
    NeedsLegacyMigration,
    LegacyTakeoverFailed,
    NeedsLogin,
    StartingSidecar,
    Ready,
    AttachedToExisting,
    Error,
}

impl DesktopPhase {
    /// Phases in which the main window may be navigated to this shell's local WebUI.
    pub fn is_webui_ready(self) -> bool {
        matches!(self, Self::Ready | Self::AttachedToExisting)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopRuntimeSnapshot {
    pub phase: DesktopPhase,
    pub data_dir: String,
    pub holder: Option<String>,
    pub webui_port: Option<u16>,
    pub webui_origin: Option<String>,
    pub canonical_account_email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saved_coremail_url: Option<String>,
    pub keychain_degraded: bool,
    pub keychain_rotated: bool,
    pub legacy_service: Option<LegacyServiceDetection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub legacy_takeover: Option<TakeoverPreview>,
    pub last_error: Option<String>,
}

#[derive(Debug, Error)]
pub enum BootstrapError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("IPC error: {0}")]
    Ipc(#[from] IpcError),
    #[error("Keychain error: {0}")]
    Keychain(#[from] KeychainError),
    #[error("Migration error: {0}")]
    Migration(#[from] MigrationError),
    #[error("Sidecar error: {0}")]
    Sidecar(#[from] SidecarError),
    #[error("Runtime lock poisoned")]
    LockPoisoned,
    #[error("Runtime not initialized for sidecar launch")]
    NotInitialized,
}

struct ActiveShellResources {
    data_dir: PathBuf,
    port: u16,
    control_socket_path: String,
    control_token: String,
    broker_token: String,
    local_api_token: String,
    session_import_token: String,
    kek: KekResolution,
    lock_guard: Option<InstanceLockGuard>,
    ipc_server_task: Option<tokio::task::JoinHandle<()>>,
    supervisor_task: Option<tokio::task::JoinHandle<()>>,
    sidecar: Option<ManagedSidecar>,
}

/// Loopback credentials needed only by the shell-owned background event
/// subscriber. Values stay in process memory and are never serialized.
#[derive(Clone)]
pub struct BackgroundSidecarConnection {
    pub port: u16,
    pub local_api_token: String,
}

/// Loopback target discovered from an already-running desktop shell. The
/// attached shell never owns the Sidecar, but it still needs the holder's
/// ephemeral `local_api_token` to authorize its WebView navigation.
struct AttachedWebuiTarget {
    port: u16,
    local_api_token: String,
}

struct RuntimeInner {
    snapshot: DesktopRuntimeSnapshot,
    resources: Option<ActiveShellResources>,
    attached_webui: Option<AttachedWebuiTarget>,
    auth_handler: std::sync::Arc<dyn AuthBrokerHandler>,
    desktop_ipc_handler: Option<std::sync::Arc<dyn DesktopIpcHandler>>,
    legacy_paths: LegacyTakeoverPaths,
}

#[derive(Clone)]
pub struct DesktopRuntimeManager {
    inner: std::sync::Arc<Mutex<RuntimeInner>>,
}

impl Default for DesktopRuntimeManager {
    fn default() -> Self {
        Self::new(crate::ipc_server::resolve_desktop_local_dir())
    }
}

pub fn allocate_ephemeral_loopback_port() -> Result<u16, std::io::Error> {
    let listener = TcpListener::bind((LOOPBACK_IPV4, 0))?;
    Ok(listener.local_addr()?.port())
}

pub fn format_loopback_origin(port: u16) -> String {
    format!("{}://{}:{port}", "http", LOOPBACK_IPV4)
}

#[cfg(unix)]
fn resolve_uid_hint() -> u32 {
    // SAFETY: getuid(2) has no preconditions and cannot fail.
    unsafe { libc::getuid() }
}

#[cfg(windows)]
fn resolve_uid_hint() -> u32 {
    // Windows IPC uses a per-session named pipe and never embeds a UID hint
    // (see ipc_server::build_ipc_socket_path). Return a neutral placeholder
    // instead of reporting the process ID as if it were a user identifier.
    0
}

#[cfg(not(any(unix, windows)))]
fn resolve_uid_hint() -> u32 {
    0
}

/// Path of the shared mail database inside the desktop data root (test helper).
#[cfg(test)]
fn desktop_mail_db_path(data_dir: &Path) -> PathBuf {
    data_dir.join("data").join("mail.db")
}

impl DesktopRuntimeManager {
    pub fn new(data_dir: PathBuf) -> Self {
        let legacy_paths = LegacyTakeoverPaths::isolated(&data_dir);
        Self::with_legacy_paths(data_dir, legacy_paths)
    }

    /// Production constructor: the caller resolves the persistent data root and the
    /// legacy-only probe paths (HOME, ~/.coremail-local/COREMAIL_LOCAL_DIR, anchor).
    /// Tests keep using new() so they never inspect the real HOME.
    pub fn with_legacy_paths(data_dir: PathBuf, legacy_paths: LegacyTakeoverPaths) -> Self {
        Self {
            inner: std::sync::Arc::new(Mutex::new(RuntimeInner {
                snapshot: DesktopRuntimeSnapshot {
                    phase: DesktopPhase::Initializing,
                    data_dir: data_dir.display().to_string(),
                    holder: None,
                    webui_port: None,
                    webui_origin: None,
                    canonical_account_email: None,
                    saved_coremail_url: None,
                    keychain_degraded: false,
                    keychain_rotated: false,
                    legacy_service: None,
                    legacy_takeover: None,
                    last_error: None,
                },
                resources: None,
                attached_webui: None,
                auth_handler: std::sync::Arc::new(DefaultAuthBrokerHandler),
                desktop_ipc_handler: None,
                legacy_paths,
            })),
        }
    }

    /// Registers a custom `AuthBrokerHandler` (e.g. `TauriAuthBrokerHandler`) before `initialize_shell`.
    pub fn set_auth_handler(
        &self,
        handler: std::sync::Arc<dyn AuthBrokerHandler>,
    ) -> Result<(), BootstrapError> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| BootstrapError::LockPoisoned)?;
        guard.auth_handler = handler;
        Ok(())
    }

    /// Registers the native `desktop-ipc-v1` handler (focus + draft review)
    /// before `initialize_shell` starts the local control server.
    pub fn set_desktop_ipc_handler(
        &self,
        handler: std::sync::Arc<dyn DesktopIpcHandler>,
    ) -> Result<(), BootstrapError> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| BootstrapError::LockPoisoned)?;
        guard.desktop_ipc_handler = Some(handler);
        Ok(())
    }

    pub fn snapshot(&self) -> Result<DesktopRuntimeSnapshot, BootstrapError> {
        self.inner
            .lock()
            .map(|g| g.snapshot.clone())
            .map_err(|_| BootstrapError::LockPoisoned)
    }

    /// Returns the live primary Sidecar target for the native SSE subscriber.
    /// Attached shells intentionally return `None`: the primary holder owns
    /// background event consumption and notification delivery.
    pub fn background_connection(&self) -> Option<BackgroundSidecarConnection> {
        let guard = self.inner.lock().ok()?;
        let resources = guard.resources.as_ref()?;
        resources.sidecar.as_ref()?;
        Some(BackgroundSidecarConnection {
            port: resources.port,
            local_api_token: resources.local_api_token.clone(),
        })
    }

    /// Returns `(port, session_import_token)` for the live primary Sidecar so
    /// native focus/reopen events can trigger an immediate wake recovery check.
    pub fn session_wake_target(&self) -> Option<(u16, String)> {
        let guard = self.inner.lock().ok()?;
        let resources = guard.resources.as_ref()?;
        resources.sidecar.as_ref()?;
        Some((resources.port, resources.session_import_token.clone()))
    }

    /// Bootstrap entry point for the native WebView. The token is
    /// only carried in the native navigation URL and is exchanged by the
    /// sidecar for an HttpOnly host-only cookie; it never enters snapshots.
    pub fn webui_bootstrap_url(&self) -> Result<Option<String>, BootstrapError> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| BootstrapError::LockPoisoned)?;
        let target = match (guard.resources.as_ref(), guard.attached_webui.as_ref()) {
            (Some(res), _) => Some((res.port, res.local_api_token.as_str())),
            (None, Some(attached)) => Some((attached.port, attached.local_api_token.as_str())),
            (None, None) => None,
        };
        Ok(target.map(|(port, token)| {
            format!(
                "{}/__zymail/desktop-bootstrap?token={}",
                format_loopback_origin(port),
                token
            )
        }))
    }

    /// Runs the initial desktop shell bootstrap sequence:
    /// 1. Legacy 1.29.0 CLI service detection (pauses in `NeedsLegacyMigration` if found).
    /// 2. Existing live holder detection & UDS attach probe.
    /// 3. OS Keychain KEK resolution (degrades gracefully on permission denial).
    /// 4. Exclusive `instance-lock.json` v2 acquisition + UDS control server startup.
    pub async fn initialize_shell(
        &self,
        legacy_ctrl: &(dyn LegacyServiceController + Sync),
        keyring_backend: &(dyn KeyringBackend + Sync),
    ) -> Result<DesktopRuntimeSnapshot, BootstrapError> {
        let (data_dir, legacy_paths) = {
            let guard = self
                .inner
                .lock()
                .map_err(|_| BootstrapError::LockPoisoned)?;
            (
                PathBuf::from(&guard.snapshot.data_dir),
                guard.legacy_paths.clone(),
            )
        };

        match probe_legacy_takeover(legacy_ctrl, &legacy_paths) {
            Ok(Some(preview)) => {
                let mut guard = self
                    .inner
                    .lock()
                    .map_err(|_| BootstrapError::LockPoisoned)?;
                guard.snapshot.phase = DesktopPhase::NeedsLegacyMigration;
                guard.snapshot.legacy_service = preview.service.clone();
                guard.snapshot.legacy_takeover = Some(preview);
                guard.snapshot.last_error = None;
                return Ok(guard.snapshot.clone());
            }
            Ok(None) => {}
            Err(error) => {
                // Fail closed before touching the legacy service: keep the service and data
                // intact, surface the read-only precheck failure and let diagnostics run.
                let message = format!("Legacy takeover precheck failed: {error}");
                record_takeover_failure(&data_dir, &message);
                let mut guard = self
                    .inner
                    .lock()
                    .map_err(|_| BootstrapError::LockPoisoned)?;
                guard.snapshot.phase = DesktopPhase::Error;
                guard.snapshot.legacy_service = None;
                guard.snapshot.legacy_takeover = None;
                guard.snapshot.last_error = Some(message);
                return Ok(guard.snapshot.clone());
            }
        }

        self.initialize_primary_or_attach(&data_dir, keyring_backend)
            .await
    }

    /// Handles explicit user confirmation or cancellation for legacy 1.29.0 CLI takeover.
    pub async fn confirm_legacy_takeover(
        &self,
        decision: TakeoverDecision,
        legacy_ctrl: &(dyn LegacyServiceController + Sync),
        keyring_backend: &(dyn KeyringBackend + Sync),
    ) -> Result<(MigrationOutcome, DesktopRuntimeSnapshot), BootstrapError> {
        let (data_dir, legacy_paths) = {
            let guard = self
                .inner
                .lock()
                .map_err(|_| BootstrapError::LockPoisoned)?;
            (
                PathBuf::from(&guard.snapshot.data_dir),
                guard.legacy_paths.clone(),
            )
        };

        let outcome = match run_legacy_takeover(legacy_ctrl, &legacy_paths, |_| decision) {
            Ok(outcome) => outcome,
            Err(error) => {
                // The legacy service may already be stopped at this point. Never revive it:
                // surface a retryable failure phase; the UI offers retry + diagnostics.
                let message = error.to_string();
                record_takeover_failure(&data_dir, &message);
                let mut guard = self
                    .inner
                    .lock()
                    .map_err(|_| BootstrapError::LockPoisoned)?;
                guard.snapshot.phase = DesktopPhase::LegacyTakeoverFailed;
                guard.snapshot.last_error = Some(message.clone());
                return Ok((
                    MigrationOutcome::StopFailed { error: message },
                    guard.snapshot.clone(),
                ));
            }
        };
        match outcome {
            MigrationOutcome::CancelledByUser => {
                let mut guard = self
                    .inner
                    .lock()
                    .map_err(|_| BootstrapError::LockPoisoned)?;
                guard.snapshot.phase = DesktopPhase::NeedsLegacyMigration;
                guard.snapshot.last_error = None;
                Ok((outcome, guard.snapshot.clone()))
            }
            MigrationOutcome::NoLegacyService | MigrationOutcome::TakenOverInPlace { .. } => {
                {
                    let mut guard = self
                        .inner
                        .lock()
                        .map_err(|_| BootstrapError::LockPoisoned)?;
                    guard.snapshot.legacy_service = None;
                    guard.snapshot.legacy_takeover = None;
                    guard.snapshot.last_error = None;
                }
                let snap = self
                    .initialize_primary_or_attach(&data_dir, keyring_backend)
                    .await?;
                Ok((outcome, snap))
            }
            MigrationOutcome::StopFailed { .. } => {
                let mut guard = self
                    .inner
                    .lock()
                    .map_err(|_| BootstrapError::LockPoisoned)?;
                guard.snapshot.phase = DesktopPhase::LegacyTakeoverFailed;
                Ok((outcome, guard.snapshot.clone()))
            }
        }
    }

    async fn initialize_primary_or_attach(
        &self,
        data_dir: &Path,
        keyring_backend: &(dyn KeyringBackend + Sync),
    ) -> Result<DesktopRuntimeSnapshot, BootstrapError> {
        let result = self
            .initialize_primary_or_attach_inner(data_dir, keyring_backend)
            .await;
        if let Err(err) = &result {
            if let Ok(mut guard) = self.inner.lock() {
                guard.snapshot.phase = DesktopPhase::Error;
                guard.snapshot.last_error = Some(err.to_string());
            }
        }
        result
    }

    async fn initialize_primary_or_attach_inner(
        &self,
        data_dir: &Path,
        keyring_backend: &(dyn KeyringBackend + Sync),
    ) -> Result<DesktopRuntimeSnapshot, BootstrapError> {
        let _ = cleanup_stale_lock_if_unlocked(data_dir);

        if let Some(existing) = read_instance_lock(data_dir) {
            #[cfg(unix)]
            {
                let sock = PathBuf::from(&existing.control_socket_path);
                if let Ok(info) =
                    crate::ipc_server::probe_attach_info_uds(&sock, &existing.control_token).await
                {
                    let mut guard = self
                        .inner
                        .lock()
                        .map_err(|_| BootstrapError::LockPoisoned)?;
                    guard.attached_webui = Some(AttachedWebuiTarget {
                        port: info.port,
                        local_api_token: info.local_api_token,
                    });
                    guard.snapshot.phase = DesktopPhase::AttachedToExisting;
                    guard.snapshot.holder = Some(info.holder);
                    guard.snapshot.webui_port = Some(info.port);
                    guard.snapshot.webui_origin = Some(info.origin);
                    guard.snapshot.last_error = None;
                    return Ok(guard.snapshot.clone());
                }
            }
            #[cfg(windows)]
            {
                if let Ok(info) = crate::ipc_server::probe_attach_info_named_pipe(
                    &existing.control_socket_path,
                    &existing.control_token,
                )
                .await
                {
                    let mut guard = self
                        .inner
                        .lock()
                        .map_err(|_| BootstrapError::LockPoisoned)?;
                    guard.attached_webui = Some(AttachedWebuiTarget {
                        port: info.port,
                        local_api_token: info.local_api_token,
                    });
                    guard.snapshot.phase = DesktopPhase::AttachedToExisting;
                    guard.snapshot.holder = Some(info.holder);
                    guard.snapshot.webui_port = Some(info.port);
                    guard.snapshot.webui_origin = Some(info.origin);
                    guard.snapshot.last_error = None;
                    return Ok(guard.snapshot.clone());
                }
            }
        }

        let kek = resolve_or_create_kek_with_fallback(keyring_backend, &local_kek_path(data_dir))?;
        let port = allocate_ephemeral_loopback_port()?;
        let origin = format_loopback_origin(port);
        let control_token = generate_hex_token_32()?;
        let broker_token = generate_hex_token_32()?;
        let local_api_token = generate_hex_token_32()?;
        let session_import_token = generate_hex_token_32()?;
        let socket_path = build_ipc_socket_path(resolve_uid_hint(), &control_token)?;

        let lock_record = InstanceLockV2 {
            schema_version: INSTANCE_LOCK_SCHEMA_VERSION,
            holder: SHELL_ID_STANDALONE.to_string(),
            pid: std::process::id(),
            started_at_ms: now_epoch_ms(),
            control_socket_path: socket_path.clone(),
            control_token: control_token.clone(),
        };

        let lock_guard = match InstanceLockGuard::try_acquire_and_write(data_dir, &lock_record)? {
            Some(g) => g,
            None => {
                // Another process acquired the lock concurrently; surface Attached/Error cleanly.
                let mut guard = self
                    .inner
                    .lock()
                    .map_err(|_| BootstrapError::LockPoisoned)?;
                guard.snapshot.phase = DesktopPhase::Error;
                guard.snapshot.last_error =
                    Some("Another Zy-Mail desktop instance holds the exclusive lock".to_string());
                return Ok(guard.snapshot.clone());
            }
        };

        let attach_info = AttachInfoResponse {
            ok: true,
            holder: SHELL_ID_STANDALONE.to_string(),
            port,
            origin: origin.clone(),
            local_api_token: local_api_token.clone(),
            auth_broker: AuthBrokerDescriptor {
                transport: if cfg!(windows) {
                    "named-pipe".to_string()
                } else {
                    "uds".to_string()
                },
                socket_path: Some(socket_path.clone()),
                broker_url: None,
                broker_token: broker_token.clone(),
            },
        };

        let auth_handler = {
            let guard = self
                .inner
                .lock()
                .map_err(|_| BootstrapError::LockPoisoned)?;
            std::sync::Arc::clone(&guard.auth_handler)
        };
        let desktop_ipc_handler = {
            let guard = self
                .inner
                .lock()
                .map_err(|_| BootstrapError::LockPoisoned)?;
            guard.desktop_ipc_handler.clone()
        };

        let server_cfg = std::sync::Arc::new(ControlServerConfig {
            control_token: control_token.clone(),
            broker_token: broker_token.clone(),
            attach_info,
            auth_handler,
            desktop_ipc: std::sync::Arc::new(DesktopIpcService::new(desktop_ipc_handler)),
        });
        #[cfg(unix)]
        let ipc_server_task = Some(crate::ipc_server::start_uds_control_server(
            Path::new(&socket_path),
            server_cfg,
        )?);
        #[cfg(windows)]
        let ipc_server_task = Some(crate::ipc_server::start_named_pipe_control_server(
            &socket_path,
            server_cfg,
        )?);

        let saved_profile = read_desktop_profile(data_dir);
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| BootstrapError::LockPoisoned)?;
        guard.snapshot.phase = DesktopPhase::NeedsLogin;
        guard.snapshot.holder = Some(SHELL_ID_STANDALONE.to_string());
        guard.snapshot.webui_port = Some(port);
        guard.snapshot.webui_origin = Some(origin);
        if let Some(profile) = saved_profile {
            guard.snapshot.canonical_account_email = Some(profile.canonical_account_email);
            guard.snapshot.saved_coremail_url = profile.coremail_url;
        }
        guard.snapshot.keychain_degraded = kek.degraded_permission_denied;
        guard.snapshot.keychain_rotated = kek.rotated_after_corruption;
        guard.snapshot.last_error = None;
        guard.attached_webui = None;
        guard.resources = Some(ActiveShellResources {
            data_dir: data_dir.to_path_buf(),
            port,
            control_socket_path: socket_path,
            control_token,
            broker_token,
            local_api_token,
            session_import_token,
            kek,
            lock_guard: Some(lock_guard),
            ipc_server_task,
            supervisor_task: None,
            sidecar: None,
        });

        Ok(guard.snapshot.clone())
    }

    /// Scheme B sidecar launch: requires non-empty `canonical_account_email`, spawns Node 24 LTS
    /// sidecar with `RuntimeStdinHandshake`, waits for `/api/health`, and imports session if given.
    pub async fn complete_login_and_start_sidecar(
        &self,
        canonical_account_email: String,
        node_binary: PathBuf,
        entry_script: PathBuf,
        bundled_ca_pem: Option<PathBuf>,
        session_import: Option<SessionImportRequest>,
    ) -> Result<DesktopRuntimeSnapshot, BootstrapError> {
        let normalized_email = canonical_account_email.trim().to_lowercase();
        if normalized_email.is_empty() {
            return Err(BootstrapError::Sidecar(
                SidecarError::EmptyCanonicalAccountEmail,
            ));
        }

        let (spec, local_api_token, session_import_token, port, sidecar_running) = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| BootstrapError::LockPoisoned)?;
            let res = guard
                .resources
                .as_mut()
                .ok_or(BootstrapError::NotInitialized)?;
            let sidecar_running = res
                .sidecar
                .as_mut()
                .map(|sidecar| matches!(sidecar.try_wait_exit_code(), Ok(None)))
                .unwrap_or(false);
            let handshake = RuntimeStdinHandshake {
                shell_id: SHELL_ID_STANDALONE.to_string(),
                canonical_account_email: normalized_email.clone(),
                auth_broker: AuthBrokerDescriptor {
                    transport: if cfg!(windows) {
                        "named-pipe".to_string()
                    } else {
                        "uds".to_string()
                    },
                    socket_path: Some(res.control_socket_path.clone()),
                    broker_url: None,
                    broker_token: res.broker_token.clone(),
                },
                session_import_token: res.session_import_token.clone(),
                local_api_token: res.local_api_token.clone(),
                session_key: res.kek.session_key_b64.clone(),
            };
            let spec = SidecarLaunchSpec {
                node_binary,
                entry_script,
                data_dir: res.data_dir.clone(),
                bundled_ca_pem,
                port: res.port,
                handshake,
            };
            let local_api_token = res.local_api_token.clone();
            let session_import_token = res.session_import_token.clone();
            let port = res.port;
            if !sidecar_running {
                guard.snapshot.phase = DesktopPhase::StartingSidecar;
            }
            guard.snapshot.canonical_account_email = Some(normalized_email);
            (
                spec,
                local_api_token,
                session_import_token,
                port,
                sidecar_running,
            )
        };

        // Re-login happens while the resident sidecar is already listening on
        // its fixed loopback port. Import the fresh session into that process
        // instead of spawning a second one that would collide on the port.
        if sidecar_running {
            if let Some(payload) = &session_import {
                if let Err(err) = post_session_import(port, &session_import_token, payload).await {
                    if let Ok(mut guard) = self.inner.lock() {
                        guard.snapshot.last_error = Some(err.to_string());
                    }
                    return Err(BootstrapError::Sidecar(err));
                }
            }
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| BootstrapError::LockPoisoned)?;
            guard.snapshot.phase = DesktopPhase::Ready;
            guard.snapshot.last_error = None;
            return Ok(guard.snapshot.clone());
        }

        let sidecar = match ManagedSidecar::spawn(&spec).await {
            Ok(sidecar) => sidecar,
            Err(err) => {
                self.record_sidecar_start_failure(&err);
                return Err(BootstrapError::Sidecar(err));
            }
        };
        if let Err(err) =
            wait_for_health_ready(port, &local_api_token, HEALTH_READY_TIMEOUT_MS).await
        {
            self.record_sidecar_start_failure(&err);
            return Err(BootstrapError::Sidecar(err));
        }
        if let Some(payload) = &session_import {
            if let Err(err) = post_session_import(port, &session_import_token, payload).await {
                self.record_sidecar_start_failure(&err);
                return Err(BootstrapError::Sidecar(err));
            }
        }

        let supervisor_handle = spawn_sidecar_supervisor(
            std::sync::Arc::new(self.clone()),
            spec,
            port,
            local_api_token,
        );

        let mut guard = self
            .inner
            .lock()
            .map_err(|_| BootstrapError::LockPoisoned)?;
        if let Some(res) = guard.resources.as_mut() {
            if let Some(old_sup) = res.supervisor_task.take() {
                old_sup.abort();
            }
            res.sidecar = Some(sidecar);
            res.supervisor_task = Some(supervisor_handle);
        } else {
            supervisor_handle.abort();
        }
        guard.snapshot.phase = DesktopPhase::Ready;
        guard.snapshot.last_error = None;
        Ok(guard.snapshot.clone())
    }

    fn record_sidecar_start_failure(&self, err: &SidecarError) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.snapshot.phase = DesktopPhase::NeedsLogin;
            guard.snapshot.last_error = Some(err.to_string());
        }
    }

    /// Persists non-secret account/URL metadata to `desktop-profile.json` for fast second-launch resume.
    pub fn record_saved_profile(
        &self,
        canonical_account_email: &str,
        coremail_url: Option<String>,
    ) -> Result<(), BootstrapError> {
        let data_dir = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| BootstrapError::LockPoisoned)?;
            if let Some(url) = coremail_url
                .as_deref()
                .map(str::trim)
                .filter(|u| !u.is_empty())
            {
                guard.snapshot.saved_coremail_url = Some(url.to_string());
            }
            PathBuf::from(&guard.snapshot.data_dir)
        };
        let profile = DesktopProfile {
            schema_version: DESKTOP_PROFILE_SCHEMA_VERSION,
            canonical_account_email: canonical_account_email.to_string(),
            coremail_url,
            updated_at_ms: now_epoch_ms(),
        };
        save_desktop_profile(&data_dir, &profile)?;
        Ok(())
    }

    /// If `phase == NeedsLogin` and a non-empty `desktop-profile.json` exists, launches the Sidecar
    /// automatically with `session_import = None` (relying on encrypted `session.enc` + OS Keychain KEK).
    /// Falls back cleanly to `NeedsLogin` if Sidecar launch fails.
    pub async fn try_auto_resume_saved_profile(
        &self,
        node_binary: PathBuf,
        entry_script: PathBuf,
        bundled_ca_pem: Option<PathBuf>,
    ) -> Result<Option<DesktopRuntimeSnapshot>, BootstrapError> {
        let (phase, data_dir) = {
            let guard = self
                .inner
                .lock()
                .map_err(|_| BootstrapError::LockPoisoned)?;
            (
                guard.snapshot.phase,
                PathBuf::from(&guard.snapshot.data_dir),
            )
        };
        if phase != DesktopPhase::NeedsLogin {
            return Ok(None);
        }
        let Some(profile) = read_desktop_profile(&data_dir) else {
            return Ok(None);
        };
        match self
            .complete_login_and_start_sidecar(
                profile.canonical_account_email,
                node_binary,
                entry_script,
                bundled_ca_pem,
                None,
            )
            .await
        {
            Ok(snap) => Ok(Some(snap)),
            Err(err) => {
                if let Ok(mut guard) = self.inner.lock() {
                    guard.snapshot.phase = DesktopPhase::NeedsLogin;
                    guard.snapshot.last_error = Some(format!("Auto-resume skipped: {err}"));
                }
                Ok(None)
            }
        }
    }

    /// Gracefully stops the sidecar, aborts the IPC server, removes Unix socket file,
    /// and drops `InstanceLockGuard` so `instance-lock.json` is cleaned up.
    pub async fn shutdown(&self) {
        let taken = {
            if let Ok(mut guard) = self.inner.lock() {
                guard.attached_webui = None;
                guard.resources.take()
            } else {
                None
            }
        };
        if let Some(mut res) = taken {
            if let Some(sup) = res.supervisor_task.take() {
                sup.abort();
            }
            if let Some(sidecar) = res.sidecar.take() {
                let _ = sidecar.shutdown().await;
            }
            if let Some(task) = res.ipc_server_task.take() {
                task.abort();
            }
            #[cfg(unix)]
            let _ = std::fs::remove_file(&res.control_socket_path);
            let _ = res.control_token.len();
            drop(res.lock_guard.take());
        }
    }

    /// Synchronous shutdown helper for Tauri `RunEvent::Exit`.
    pub fn shutdown_sync(&self) {
        let taken = {
            if let Ok(mut guard) = self.inner.lock() {
                guard.attached_webui = None;
                guard.resources.take()
            } else {
                None
            }
        };
        if let Some(mut res) = taken {
            if let Some(sup) = res.supervisor_task.take() {
                sup.abort();
            }
            // Graceful stop on the synchronous exit path: SIGTERM, bounded wait,
            // then force kill; `kill_on_drop(true)` still covers error paths.
            if let Some(sidecar) = res.sidecar.take() {
                if let Err(err) = sidecar.shutdown_blocking() {
                    tracing::warn!(error = %err, "Sidecar shutdown failed on exit");
                }
            }
            if let Some(task) = res.ipc_server_task.take() {
                task.abort();
            }
            #[cfg(unix)]
            let _ = std::fs::remove_file(&res.control_socket_path);
            drop(res.lock_guard.take());
        }
    }
}

/// State-machine side of the Sidecar supervisor port declared in `sidecar.rs`.
///
/// The supervisor owns restart scheduling and health probing; these callbacks
/// are the only places where it may mutate the lifecycle snapshot or replace
/// the owned child process.
impl SidecarSupervisionHost for DesktopRuntimeManager {
    fn poll_supervised_sidecar_exit(&self) -> Option<Result<Option<i32>, SidecarError>> {
        let Ok(mut guard) = self.inner.lock() else {
            return None;
        };
        let res = guard.resources.as_mut()?;
        let sidecar = res.sidecar.as_mut()?;
        Some(sidecar.try_wait_exit_code())
    }

    fn on_supervisor_restart_scheduled(
        &self,
        _exit_code: i32,
        _attempt: u32,
        _backoff: Duration,
    ) -> bool {
        let Ok(mut guard) = self.inner.lock() else {
            return false;
        };
        if guard.resources.is_none() {
            return false;
        }
        guard.snapshot.phase = DesktopPhase::StartingSidecar;
        true
    }

    fn on_supervisor_restarted(&self, sidecar: ManagedSidecar) -> bool {
        let Ok(mut guard) = self.inner.lock() else {
            return false;
        };
        let Some(res) = guard.resources.as_mut() else {
            return false;
        };
        res.sidecar = Some(sidecar);
        guard.snapshot.phase = DesktopPhase::Ready;
        guard.snapshot.last_error = None;
        true
    }

    fn on_supervisor_restart_exhausted(&self, exit_code: i32) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.snapshot.phase = DesktopPhase::Error;
            guard.snapshot.last_error = Some(format!(
                "Sidecar exited (code {exit_code}) and exhausted {MAX_RESTART_ATTEMPTS} automatic restart attempts"
            ));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cli_migration::LegacyServiceKind;
    use crate::sidecar::SidecarSupervisionHost;
    struct FakeLegacyCtrl {
        service: Mutex<Option<LegacyServiceDetection>>,
    }

    impl LegacyServiceController for FakeLegacyCtrl {
        fn detect(&self) -> Option<LegacyServiceDetection> {
            self.service.lock().unwrap().clone()
        }

        fn stop_and_disable(
            &self,
            _service: &LegacyServiceDetection,
            _archive_dir: &Path,
        ) -> Result<(), MigrationError> {
            *self.service.lock().unwrap() = None;
            Ok(())
        }
    }

    struct FlakyLegacyCtrl {
        service: Mutex<Option<LegacyServiceDetection>>,
        remaining_failures: Mutex<usize>,
    }

    impl LegacyServiceController for FlakyLegacyCtrl {
        fn detect(&self) -> Option<LegacyServiceDetection> {
            self.service.lock().unwrap().clone()
        }

        fn stop_and_disable(
            &self,
            _service: &LegacyServiceDetection,
            _archive_dir: &Path,
        ) -> Result<(), MigrationError> {
            let mut remaining = self.remaining_failures.lock().unwrap();
            if *remaining > 0 {
                *remaining -= 1;
                return Err(MigrationError::StopServiceFailed(
                    "simulated bootout failure".into(),
                ));
            }
            *self.service.lock().unwrap() = None;
            Ok(())
        }
    }

    fn seed_v2_mail_db(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let conn = rusqlite::Connection::open(path).unwrap();
        conn.execute_batch(
            "CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT, checksum TEXT, app_version TEXT);
             CREATE TABLE emails (id INTEGER PRIMARY KEY AUTOINCREMENT, subject TEXT);
             CREATE TABLE attachments (id INTEGER PRIMARY KEY AUTOINCREMENT, email_id INTEGER);
             CREATE TABLE pipeline_cursors (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);
             CREATE TABLE knowledge_entries (id TEXT PRIMARY KEY);
             PRAGMA user_version = 2;",
        )
        .unwrap();
        for id in [
            "epoch-2-knowledge-v2",
            "v2-001-daily-capture-quota",
            "v2-002-action-admission-identity",
            "v2-003-daily-reports",
            "v2-004-classifications-effective-index",
            "v2-005-priority-rule-history",
        ] {
            conn.execute(
                "INSERT INTO schema_migrations VALUES (?1, '2026-01-01', 'sha256:00', '2.0.0')",
                [id],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO emails (subject) VALUES ('a'), ('b'), ('c')",
            [],
        )
        .unwrap();
        conn.execute("INSERT INTO attachments (email_id) VALUES (1), (2)", [])
            .unwrap();
        conn.execute("INSERT INTO pipeline_cursors (name) VALUES ('patrol')", [])
            .unwrap();
    }

    struct MemoryKeyring {
        val: Mutex<Option<String>>,
        deny: bool,
    }

    impl KeyringBackend for MemoryKeyring {
        fn get_password(&self) -> Result<Option<String>, KeychainError> {
            if self.deny {
                return Err(KeychainError::AccessDenied("denied".into()));
            }
            Ok(self.val.lock().unwrap().clone())
        }

        fn set_password(&self, secret: &str) -> Result<(), KeychainError> {
            if self.deny {
                return Err(KeychainError::AccessDenied("denied".into()));
            }
            *self.val.lock().unwrap() = Some(secret.to_string());
            Ok(())
        }

        fn delete_password(&self) -> Result<(), KeychainError> {
            *self.val.lock().unwrap() = None;
            Ok(())
        }
    }

    #[tokio::test]
    async fn pauses_for_legacy_cli_migration_then_takes_over_into_needs_login() {
        let dir = tempfile::tempdir().unwrap();
        let legacy_ctrl = FakeLegacyCtrl {
            service: Mutex::new(Some(LegacyServiceDetection {
                kind: LegacyServiceKind::MacosLaunchAgent,
                descriptor: "/tmp/com.zymail.webui.plist".into(),
                active: true,
            })),
        };
        let keyring = MemoryKeyring {
            val: Mutex::new(None),
            deny: false,
        };
        let mgr = DesktopRuntimeManager::new(dir.path().to_path_buf());

        let snap = mgr.initialize_shell(&legacy_ctrl, &keyring).await.unwrap();
        assert_eq!(snap.phase, DesktopPhase::NeedsLegacyMigration);
        assert!(read_instance_lock(dir.path()).is_none());

        let (outcome, snap2) = mgr
            .confirm_legacy_takeover(
                TakeoverDecision::ConfirmStopAndTakeover,
                &legacy_ctrl,
                &keyring,
            )
            .await
            .unwrap();
        assert!(matches!(outcome, MigrationOutcome::TakenOverInPlace { .. }));
        assert_eq!(snap2.phase, DesktopPhase::NeedsLogin);
        assert!(snap2.webui_port.is_some());
        assert!(!snap2.keychain_degraded);
        assert!(read_instance_lock(dir.path()).is_some());

        mgr.shutdown().await;
        assert!(read_instance_lock(dir.path()).is_none());
    }

    #[tokio::test]
    async fn degrades_gracefully_when_keychain_denies_access() {
        let dir = tempfile::tempdir().unwrap();
        let legacy_ctrl = FakeLegacyCtrl {
            service: Mutex::new(None),
        };
        let keyring = MemoryKeyring {
            val: Mutex::new(None),
            deny: true,
        };
        let mgr = DesktopRuntimeManager::new(dir.path().to_path_buf());

        let snap = mgr.initialize_shell(&legacy_ctrl, &keyring).await.unwrap();
        assert_eq!(snap.phase, DesktopPhase::NeedsLogin);
        assert!(snap.keychain_degraded);

        mgr.shutdown().await;
    }

    #[tokio::test]
    async fn exposes_desktop_bootstrap_url_without_leaking_token_into_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let legacy_ctrl = FakeLegacyCtrl {
            service: Mutex::new(None),
        };
        let keyring = MemoryKeyring {
            val: Mutex::new(None),
            deny: false,
        };
        let mgr = DesktopRuntimeManager::new(dir.path().to_path_buf());

        let snap = mgr.initialize_shell(&legacy_ctrl, &keyring).await.unwrap();
        let token = {
            let guard = mgr.inner.lock().unwrap();
            guard
                .resources
                .as_ref()
                .expect("active shell resources")
                .local_api_token
                .clone()
        };
        assert!(!token.is_empty());

        let url = mgr.webui_bootstrap_url().unwrap().expect("bootstrap url");
        assert_eq!(
            url,
            format!(
                "http://127.0.0.1:{}/__zymail/desktop-bootstrap?token={token}",
                snap.webui_port.expect("webui port")
            )
        );

        let serialized = serde_json::to_string(&snap).unwrap();
        assert!(!serialized.contains(&token));
        assert!(!serialized.contains("localApiToken"));
        assert!(!serialized.contains("desktop-bootstrap"));

        mgr.shutdown().await;
        assert!(mgr.webui_bootstrap_url().unwrap().is_none());
    }

    #[tokio::test]
    async fn rejects_sidecar_launch_with_empty_canonical_email() {
        let dir = tempfile::tempdir().unwrap();
        let legacy_ctrl = FakeLegacyCtrl {
            service: Mutex::new(None),
        };
        let keyring = MemoryKeyring {
            val: Mutex::new(None),
            deny: false,
        };
        let mgr = DesktopRuntimeManager::new(dir.path().to_path_buf());
        let _ = mgr.initialize_shell(&legacy_ctrl, &keyring).await.unwrap();

        let err = mgr
            .complete_login_and_start_sidecar(
                "   ".into(),
                PathBuf::from("/usr/bin/node"),
                PathBuf::from("/tmp/zy-mail.js"),
                None,
                None,
            )
            .await
            .unwrap_err();
        assert!(matches!(
            err,
            BootstrapError::Sidecar(SidecarError::EmptyCanonicalAccountEmail)
        ));

        mgr.shutdown().await;
    }

    #[tokio::test]
    async fn failed_sidecar_boot_returns_to_needs_login_with_error() {
        let dir = tempfile::tempdir().unwrap();
        let legacy_ctrl = FakeLegacyCtrl {
            service: Mutex::new(None),
        };
        let keyring = MemoryKeyring {
            val: Mutex::new(None),
            deny: false,
        };
        let mgr = DesktopRuntimeManager::new(dir.path().to_path_buf());
        let _ = mgr.initialize_shell(&legacy_ctrl, &keyring).await.unwrap();

        let err = mgr
            .complete_login_and_start_sidecar(
                "Alice@Example.com".into(),
                dir.path().join("missing-node-binary"),
                dir.path().join("missing-entry.js"),
                None,
                None,
            )
            .await
            .unwrap_err();
        assert!(matches!(err, BootstrapError::Sidecar(SidecarError::Io(_))));

        let snap = mgr.snapshot().unwrap();
        assert_eq!(snap.phase, DesktopPhase::NeedsLogin);
        assert_eq!(
            snap.canonical_account_email.as_deref(),
            Some("alice@example.com")
        );
        assert!(snap.last_error.is_some());
        mgr.shutdown().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reuses_running_sidecar_when_relogin_imports_session() {
        let dir = tempfile::tempdir().unwrap();
        let legacy_ctrl = FakeLegacyCtrl {
            service: Mutex::new(None),
        };
        let keyring = MemoryKeyring {
            val: Mutex::new(None),
            deny: false,
        };
        let mgr = DesktopRuntimeManager::new(dir.path().to_path_buf());
        let _ = mgr.initialize_shell(&legacy_ctrl, &keyring).await.unwrap();

        let child = tokio::process::Command::new("sleep")
            .arg("30")
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        {
            let mut guard = mgr.inner.lock().unwrap();
            guard.resources.as_mut().unwrap().sidecar =
                Some(ManagedSidecar::from_test_child(child));
        }

        // If the manager tried to spawn a new sidecar it would fail on the
        // missing binary; reusing the live process returns Ready instead.
        let snap = mgr
            .complete_login_and_start_sidecar(
                "Bob@Example.com".into(),
                dir.path().join("missing-node-binary"),
                dir.path().join("missing-entry.js"),
                None,
                None,
            )
            .await
            .unwrap();
        assert_eq!(snap.phase, DesktopPhase::Ready);
        assert_eq!(
            snap.canonical_account_email.as_deref(),
            Some("bob@example.com")
        );
        assert!(snap.last_error.is_none());
        mgr.shutdown().await;
    }

    #[tokio::test]
    async fn bootstrap_failure_surfaces_error_phase() {
        let dir = tempfile::tempdir().unwrap();
        let blocked = dir.path().join("not-a-directory");
        std::fs::write(&blocked, b"x").unwrap();
        let legacy_ctrl = FakeLegacyCtrl {
            service: Mutex::new(None),
        };
        let keyring = MemoryKeyring {
            val: Mutex::new(None),
            deny: false,
        };
        let mgr = DesktopRuntimeManager::new(blocked);

        assert!(mgr.initialize_shell(&legacy_ctrl, &keyring).await.is_err());
        let snap = mgr.snapshot().unwrap();
        assert_eq!(snap.phase, DesktopPhase::Error);
        assert!(snap.last_error.is_some());
        mgr.shutdown().await;
    }

    #[test]
    fn desktop_profile_round_trip_and_rejects_empty_email() {
        let dir = tempfile::tempdir().unwrap();
        assert!(read_desktop_profile(dir.path()).is_none());

        let empty = DesktopProfile {
            schema_version: DESKTOP_PROFILE_SCHEMA_VERSION,
            canonical_account_email: "   ".into(),
            coremail_url: None,
            updated_at_ms: 1,
        };
        assert!(save_desktop_profile(dir.path(), &empty).is_err());

        let url = format!("{scheme}://mail.corp.local/coremail/", scheme = "https");
        let valid = DesktopProfile {
            schema_version: DESKTOP_PROFILE_SCHEMA_VERSION,
            canonical_account_email: "  Alice@Example.Com ".into(),
            coremail_url: Some(url.clone()),
            updated_at_ms: 1_700_000_000_000,
        };
        save_desktop_profile(dir.path(), &valid).unwrap();
        let loaded = read_desktop_profile(dir.path()).unwrap();
        assert_eq!(loaded.canonical_account_email, "alice@example.com");
        assert_eq!(loaded.coremail_url.as_deref(), Some(url.as_str()));
    }
    #[cfg(unix)]
    #[test]
    fn resolve_uid_hint_returns_the_real_process_uid() {
        // SAFETY: getuid has no preconditions and cannot fail.
        let expected = unsafe { libc::getuid() };
        assert_eq!(resolve_uid_hint(), expected);
    }

    #[test]
    fn legacy_mail_db_path_is_data_mail_db_under_the_data_root() {
        let root = Path::new("/tmp/zymail-data-root");
        assert_eq!(
            desktop_mail_db_path(root),
            root.join("data").join("mail.db")
        );
    }

    #[tokio::test]
    async fn legacy_takeover_reads_schema_from_data_mail_db() {
        let dir = tempfile::tempdir().unwrap();
        seed_v2_mail_db(&dir.path().join("data").join("mail.db"));
        // A decoy at the old wrong location must not be inspected instead.
        {
            let conn = rusqlite::Connection::open(dir.path().join("coremail.db")).unwrap();
            conn.execute_batch(
                "PRAGMA user_version = 3; CREATE TABLE emails (id INTEGER PRIMARY KEY);",
            )
            .unwrap();
        }
        let legacy_ctrl = FakeLegacyCtrl {
            service: Mutex::new(Some(LegacyServiceDetection {
                kind: LegacyServiceKind::MacosLaunchAgent,
                descriptor: "/tmp/com.zymail.webui.plist".into(),
                active: true,
            })),
        };
        let keyring = MemoryKeyring {
            val: Mutex::new(None),
            deny: false,
        };
        let mgr = DesktopRuntimeManager::new(dir.path().to_path_buf());
        let snap = mgr.initialize_shell(&legacy_ctrl, &keyring).await.unwrap();
        assert_eq!(snap.phase, DesktopPhase::NeedsLegacyMigration);

        let (outcome, snap2) = mgr
            .confirm_legacy_takeover(
                TakeoverDecision::ConfirmStopAndTakeover,
                &legacy_ctrl,
                &keyring,
            )
            .await
            .unwrap();
        assert_eq!(
            outcome,
            MigrationOutcome::TakenOverInPlace {
                schema_version: 2,
                stopped_service: Some(LegacyServiceKind::MacosLaunchAgent),
                migrated_from: None,
                session_purged: false,
                anchor_archived: false,
            }
        );
        assert_eq!(snap2.phase, DesktopPhase::NeedsLogin);
        mgr.shutdown().await;
    }

    #[tokio::test]
    async fn stop_failure_is_retryable_without_reviving_legacy_service() {
        let dir = tempfile::tempdir().unwrap();
        seed_v2_mail_db(&dir.path().join("data").join("mail.db"));
        let legacy_ctrl = FlakyLegacyCtrl {
            service: Mutex::new(Some(LegacyServiceDetection {
                kind: LegacyServiceKind::MacosLaunchAgent,
                descriptor: "/tmp/com.zymail.webui.plist".into(),
                active: true,
            })),
            remaining_failures: Mutex::new(1),
        };
        let keyring = MemoryKeyring {
            val: Mutex::new(None),
            deny: false,
        };
        let mgr = DesktopRuntimeManager::new(dir.path().to_path_buf());
        let snap = mgr.initialize_shell(&legacy_ctrl, &keyring).await.unwrap();
        assert_eq!(snap.phase, DesktopPhase::NeedsLegacyMigration);
        assert!(snap.legacy_takeover.is_some());
        assert_eq!(snap.legacy_takeover.as_ref().unwrap().schema_version, 2);
        assert!(snap.legacy_takeover.as_ref().unwrap().requires_relogin);

        let (outcome, failed) = mgr
            .confirm_legacy_takeover(
                TakeoverDecision::ConfirmStopAndTakeover,
                &legacy_ctrl,
                &keyring,
            )
            .await
            .unwrap();
        assert!(matches!(outcome, MigrationOutcome::StopFailed { .. }));
        assert_eq!(failed.phase, DesktopPhase::LegacyTakeoverFailed);
        assert!(failed.last_error.is_some());
        assert!(
            legacy_ctrl.service.lock().unwrap().is_some(),
            "no revival/removal claims on failed stop"
        );
        assert!(read_instance_lock(dir.path()).is_none());
        assert!(dir
            .path()
            .join("logs")
            .join("desktop-takeover.log")
            .is_file());

        let (retry, recovered) = mgr
            .confirm_legacy_takeover(
                TakeoverDecision::ConfirmStopAndTakeover,
                &legacy_ctrl,
                &keyring,
            )
            .await
            .unwrap();
        assert!(matches!(retry, MigrationOutcome::TakenOverInPlace { .. }));
        assert_eq!(recovered.phase, DesktopPhase::NeedsLogin);
        assert!(recovered.legacy_service.is_none());
        assert!(recovered.legacy_takeover.is_none());
        mgr.shutdown().await;
    }

    #[test]
    fn desktop_phase_is_webui_ready_only_after_ready_or_attach() {
        for phase in [
            DesktopPhase::Initializing,
            DesktopPhase::NeedsLegacyMigration,
            DesktopPhase::LegacyTakeoverFailed,
            DesktopPhase::NeedsLogin,
            DesktopPhase::StartingSidecar,
            DesktopPhase::Error,
        ] {
            assert!(
                !phase.is_webui_ready(),
                "{phase:?} must not navigate to WebUI"
            );
        }
        assert!(DesktopPhase::Ready.is_webui_ready());
        assert!(DesktopPhase::AttachedToExisting.is_webui_ready());
    }

    #[tokio::test]
    async fn supervision_host_requires_shell_resources_before_restarting() {
        let dir = tempfile::tempdir().unwrap();
        let mgr = DesktopRuntimeManager::new(dir.path().to_path_buf());
        assert!(!mgr.on_supervisor_restart_scheduled(7, 1, Duration::from_secs(1)));
        assert!(mgr.poll_supervised_sidecar_exit().is_none());
    }

    #[tokio::test]
    async fn supervision_host_transitions_restart_and_exhaustion_phases() {
        let dir = tempfile::tempdir().unwrap();
        let legacy_ctrl = FakeLegacyCtrl {
            service: Mutex::new(None),
        };
        let keyring = MemoryKeyring {
            val: Mutex::new(None),
            deny: false,
        };
        let mgr = DesktopRuntimeManager::new(dir.path().to_path_buf());
        let _ = mgr.initialize_shell(&legacy_ctrl, &keyring).await.unwrap();
        assert!(mgr.poll_supervised_sidecar_exit().is_none());

        assert!(mgr.on_supervisor_restart_scheduled(7, 1, Duration::from_secs(1)));
        assert_eq!(mgr.snapshot().unwrap().phase, DesktopPhase::StartingSidecar);

        mgr.on_supervisor_restart_exhausted(7);
        let snap = mgr.snapshot().unwrap();
        assert_eq!(snap.phase, DesktopPhase::Error);
        assert_eq!(
            snap.last_error.as_deref(),
            Some("Sidecar exited (code 7) and exhausted 3 automatic restart attempts")
        );
        mgr.shutdown().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn supervision_host_installs_respawned_sidecar_as_ready() {
        let dir = tempfile::tempdir().unwrap();
        let legacy_ctrl = FakeLegacyCtrl {
            service: Mutex::new(None),
        };
        let keyring = MemoryKeyring {
            val: Mutex::new(None),
            deny: false,
        };
        let mgr = DesktopRuntimeManager::new(dir.path().to_path_buf());
        let _ = mgr.initialize_shell(&legacy_ctrl, &keyring).await.unwrap();
        let child = tokio::process::Command::new("sleep")
            .arg("30")
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        assert!(mgr.on_supervisor_restarted(ManagedSidecar::from_test_child(child)));
        let snap = mgr.snapshot().unwrap();
        assert_eq!(snap.phase, DesktopPhase::Ready);
        assert!(snap.last_error.is_none());
        assert!(matches!(mgr.poll_supervised_sidecar_exit(), Some(Ok(None))));
        mgr.shutdown().await;
    }
}
