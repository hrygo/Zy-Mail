//! Legacy 1.29.0 CLI service detection, confirmation state machine, read-only SQLite
//! schema verification, and legacy anchor/session/data takeover (Issue #13, ADR-03, Q4).
//!
//! Guarantees:
//! - Never copies or deletes the user's local mail directory; data is adopted in place or
//!   relocated once with a recorded source (zero-copy rename when possible).
//! - Only stops the legacy LaunchAgent (com.zymail.webui) or Windows Scheduled Task
//!   (Zy-Mail WebUI) after explicit user confirmation; cancellation changes nothing.
//! - Read-only SQLite inspection runs BEFORE any service is stopped and fails closed on
//!   corruption, a future schema epoch, an incomplete V1 chain or dual databases.
//! - macOS removes the LaunchAgent with launchctl bootout + disable and archives the plist
//!   out of ~/Library/LaunchAgents; Windows ends/deletes the task and archives its XML.
//! - Old plaintext api-session.json is never imported or copied: it is overwritten and
//!   removed only after the user confirms; the new session arrives through the WebView
//!   AuthBroker (Q4 option (a)).
//! - Failures after a stop never revive the old service; the caller can retry takeover and
//!   export sanitized diagnostics.

use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use thiserror::Error;

pub const MACOS_LEGACY_PLIST_NAME: &str = "com.zymail.webui.plist";
pub const MACOS_LEGACY_LAUNCH_AGENT_LABEL: &str = "com.zymail.webui";
pub const WINDOWS_LEGACY_TASK_NAME: &str = "Zy-Mail WebUI";
pub const LEGACY_ANCHOR_FILE_NAME: &str = "coremail-installation-v1.json";
pub const LEGACY_ANCHOR_SCHEMA: &str = "coremail-installation-v1";
pub const LEGACY_PLAINTEXT_SESSION_FILE_NAME: &str = "api-session.json";
pub const LEGACY_DESKTOP_DATA_DIR_NAME: &str = ".coremail-local";
pub const TAKEOVER_ARCHIVE_DIR_NAME: &str = "takeover-archive";
pub const TAKEOVER_MARKER_FILE_NAME: &str = "legacy-takeover.json";
pub const TAKEOVER_LOG_FILE_NAME: &str = "desktop-takeover.log";
pub const SCHEMA_EPOCH_V1: i64 = 1;
pub const SCHEMA_EPOCH_V2: i64 = 2;
pub const MAX_SCHEMA_EPOCH: i64 = 2;
pub const V1_SCHEMA_HEAD: &str = "031-cli-ui-approval";
pub const V2_SCHEMA_EPOCH_MARKER: &str = "epoch-2-knowledge-v2";
pub const V2_SCHEMA_HEAD: &str = "v2-005-priority-rule-history";
pub const V1_REQUIRED_TABLES: &[&str] = &[
    "emails",
    "attachments",
    "pipeline_cursors",
    "schema_migrations",
];
pub const V2_REQUIRED_TABLES: &[&str] = &[
    "emails",
    "attachments",
    "pipeline_cursors",
    "schema_migrations",
    "knowledge_entries",
];
/// Known V2 incremental migrations in order; a V2 database must hold a contiguous prefix.
pub const V2_KNOWN_MIGRATIONS: &[&str] = &[
    "v2-001-daily-capture-quota",
    "v2-002-action-admission-identity",
    "v2-003-daily-reports",
    "v2-004-classifications-effective-index",
    "v2-005-priority-rule-history",
];
const ANCHOR_READ_LIMIT: u64 = 32 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LegacyServiceKind {
    MacosLaunchAgent,
    WindowsScheduledTask,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyServiceDetection {
    pub kind: LegacyServiceKind,
    pub descriptor: String,
    pub active: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TakeoverDecision {
    ConfirmStopAndTakeover,
    CancelAndExit,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MigrationOutcome {
    NoLegacyService,
    CancelledByUser,
    TakenOverInPlace {
        schema_version: i64,
        stopped_service: Option<LegacyServiceKind>,
        migrated_from: Option<String>,
        session_purged: bool,
        anchor_archived: bool,
    },
    StopFailed {
        error: String,
    },
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum MigrationError {
    #[error("Failed to stop legacy service: {0}")]
    StopServiceFailed(String),
    #[error("Read-only SQLite schema check failed: {0}")]
    SchemaCheckFailed(String),
    #[error(
        "Refusing takeover: database schema epoch {found} is newer than supported epoch {max}"
    )]
    FutureSchemaEpoch { found: i64, max: i64 },
    #[error("Refusing takeover while two mail databases exist: {0}")]
    DualDatabase(String),
    #[error("Legacy CLI installation anchor is invalid: {0}")]
    LegacyAnchorInvalid(String),
    #[error("Failed to migrate the legacy data root: {0}")]
    DataRootMigrationFailed(String),
    #[error("Failed to remove the legacy plaintext session: {0}")]
    SessionCleanupFailed(String),
    #[error("Failed to archive legacy artefacts: {0}")]
    ArchiveFailed(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RowCounts {
    pub emails: i64,
    pub attachments: i64,
    pub pipeline_cursors: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaInspection {
    pub epoch: i64,
    pub user_version: i64,
    pub migration_head: String,
    pub counts: RowCounts,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyAnchorInspection {
    pub path: String,
    pub store_id: String,
    pub app_root: String,
    pub data_home: String,
}

/// Read-only picture of everything the takeover confirmation page needs to show.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TakeoverPreview {
    pub service: Option<LegacyServiceDetection>,
    pub data_root: String,
    pub schema_version: i64,
    pub counts: Option<RowCounts>,
    pub legacy_data_root: Option<String>,
    pub anchor: Option<LegacyAnchorInspection>,
    pub plaintext_session_present: bool,
    /// Q4 option (a): the confirmation page must state that the first launch needs one
    /// fresh login; the legacy plaintext session is deleted, never imported.
    pub requires_relogin: bool,
}

/// Where the takeover reads legacy state from and where it writes archives/markers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LegacyTakeoverPaths {
    pub home_dir: PathBuf,
    pub data_root: PathBuf,
    pub legacy_data_root: Option<PathBuf>,
    pub anchor_path: Option<PathBuf>,
}

impl LegacyTakeoverPaths {
    /// Safe default for tests and isolated data roots: never inspects the real HOME.
    pub fn isolated(data_root: &Path) -> Self {
        Self {
            home_dir: data_root.to_path_buf(),
            data_root: data_root.to_path_buf(),
            legacy_data_root: None,
            anchor_path: None,
        }
    }

    /// Production resolver used by the native shell. The persistent root is
    /// ZYMAIL_HOME (default ~/.zymail); ~/.coremail-local and COREMAIL_LOCAL_DIR are
    /// only probed as legacy roots to adopt or migrate once.
    pub fn from_env(data_root: &Path) -> Self {
        let home = std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."));
        let mut legacy_data_root = None;
        if let Some(raw) = std::env::var_os("COREMAIL_LOCAL_DIR") {
            let candidate = PathBuf::from(raw);
            if !candidate.as_os_str().is_empty() && !same_path(&candidate, data_root) {
                legacy_data_root = Some(candidate);
            }
        }
        if legacy_data_root.is_none() {
            let candidate = home.join(LEGACY_DESKTOP_DATA_DIR_NAME);
            if !same_path(&candidate, data_root) {
                legacy_data_root = Some(candidate);
            }
        }
        let anchor_candidate = default_anchor_path(&home);
        let anchor_path = if anchor_candidate.is_file() {
            Some(anchor_candidate)
        } else {
            None
        };
        Self {
            home_dir: home,
            data_root: data_root.to_path_buf(),
            legacy_data_root,
            anchor_path,
        }
    }
}

fn default_anchor_path(home: &Path) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let local = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Local"));
        local
            .join("ZyMail")
            .join("app")
            .join(LEGACY_ANCHOR_FILE_NAME)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let data = std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| home.join(".local").join("share"));
        data.join("zy-mail").join(LEGACY_ANCHOR_FILE_NAME)
    }
}

fn same_path(left: &Path, right: &Path) -> bool {
    if left == right {
        return true;
    }
    match (fs::canonicalize(left), fs::canonicalize(right)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// Output of a single system command; kept small so both OS paths are unit-testable.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandOutput {
    pub success: bool,
    pub stdout: String,
    pub stderr: String,
}

pub trait SystemCommandRunner: Send + Sync {
    fn run(&self, program: &str, args: &[String]) -> std::io::Result<CommandOutput>;
}

pub struct ProcessCommandRunner;

impl SystemCommandRunner for ProcessCommandRunner {
    fn run(&self, program: &str, args: &[String]) -> std::io::Result<CommandOutput> {
        let output = std::process::Command::new(program).args(args).output()?;
        Ok(CommandOutput {
            success: output.status.success(),
            stdout: String::from_utf8_lossy(&output.stdout).trim().to_string(),
            stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
        })
    }
}

fn command_error(output: &CommandOutput) -> String {
    if !output.stderr.is_empty() {
        output.stderr.clone()
    } else if !output.stdout.is_empty() {
        output.stdout.clone()
    } else {
        "command failed".to_string()
    }
}

pub trait LegacyServiceController {
    fn detect(&self) -> Option<LegacyServiceDetection>;
    fn stop_and_disable(
        &self,
        service: &LegacyServiceDetection,
        archive_dir: &Path,
    ) -> Result<(), MigrationError>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LegacyHostPlatform {
    Macos,
    Windows,
}

fn default_host_platform() -> LegacyHostPlatform {
    #[cfg(target_os = "windows")]
    {
        LegacyHostPlatform::Windows
    }
    #[cfg(not(target_os = "windows"))]
    {
        LegacyHostPlatform::Macos
    }
}

#[cfg(unix)]
fn current_uid() -> u32 {
    // SAFETY: getuid has no preconditions and cannot fail.
    unsafe { libc::getuid() }
}

#[cfg(not(unix))]
fn current_uid() -> u32 {
    0
}

pub struct OsLegacyServiceController {
    home_dir: PathBuf,
    runner: Arc<dyn SystemCommandRunner>,
    platform: LegacyHostPlatform,
}

impl OsLegacyServiceController {
    pub fn new(home_dir: PathBuf) -> Self {
        Self::with_runner_and_platform(
            home_dir,
            Arc::new(ProcessCommandRunner),
            default_host_platform(),
        )
    }

    pub fn with_runner(home_dir: PathBuf, runner: Arc<dyn SystemCommandRunner>) -> Self {
        Self::with_runner_and_platform(home_dir, runner, default_host_platform())
    }

    pub fn with_runner_and_platform(
        home_dir: PathBuf,
        runner: Arc<dyn SystemCommandRunner>,
        platform: LegacyHostPlatform,
    ) -> Self {
        Self {
            home_dir,
            runner,
            platform,
        }
    }

    pub fn platform(&self) -> LegacyHostPlatform {
        self.platform
    }

    pub fn macos_plist_path(&self) -> PathBuf {
        self.home_dir
            .join("Library")
            .join("LaunchAgents")
            .join(MACOS_LEGACY_PLIST_NAME)
    }

    fn macos_target(&self) -> String {
        format!("gui/{}/{}", current_uid(), MACOS_LEGACY_LAUNCH_AGENT_LABEL)
    }

    fn invoke(&self, program: &str, args: &[&str]) -> CommandOutput {
        let owned: Vec<String> = args.iter().map(|arg| (*arg).to_string()).collect();
        match self.runner.run(program, &owned) {
            Ok(output) => output,
            Err(error) => CommandOutput {
                success: false,
                stdout: String::new(),
                stderr: error.to_string(),
            },
        }
    }

    fn invoke_ok(&self, program: &str, args: &[&str]) -> bool {
        self.invoke(program, args).success
    }

    fn stop_macos(&self, archive_dir: &Path) -> Result<(), MigrationError> {
        let plist = self.macos_plist_path();
        let target = self.macos_target();
        if self.invoke_ok("launchctl", &["print", &target]) {
            let gui_domain = format!("gui/{}", current_uid());
            let plist_arg = plist.display().to_string();
            let out = self.invoke("launchctl", &["bootout", &gui_domain, &plist_arg]);
            if !out.success {
                return Err(MigrationError::StopServiceFailed(format!(
                    "launchctl bootout {gui_domain} {plist_arg} failed: {}",
                    command_error(&out)
                )));
            }
        }
        // Disable the label so a re-created plist cannot revive the old service at login.
        let out = self.invoke("launchctl", &["disable", &target]);
        if !out.success {
            return Err(MigrationError::StopServiceFailed(format!(
                "launchctl disable {target} failed: {}",
                command_error(&out)
            )));
        }
        // launchctl bootout is asynchronous; wait until launchctl print no longer sees it.
        let mut attempts = 0;
        let mut loaded = self.invoke_ok("launchctl", &["print", &target]);
        while loaded && attempts < 20 {
            std::thread::sleep(Duration::from_millis(50));
            loaded = self.invoke_ok("launchctl", &["print", &target]);
            attempts += 1;
        }
        if loaded {
            return Err(MigrationError::StopServiceFailed(format!(
                "legacy LaunchAgent {target} is still loaded after bootout"
            )));
        }
        if plist.exists() {
            let dest = archive_dir.join("launchd").join(MACOS_LEGACY_PLIST_NAME);
            move_file(&plist, &dest).map_err(|error| {
                MigrationError::ArchiveFailed(format!("archive LaunchAgent plist: {error}"))
            })?;
        }
        if plist.exists() {
            return Err(MigrationError::ArchiveFailed(
                "LaunchAgent plist still exists in ~/Library/LaunchAgents".to_string(),
            ));
        }
        Ok(())
    }

    fn stop_windows(&self, archive_dir: &Path) -> Result<(), MigrationError> {
        let task = WINDOWS_LEGACY_TASK_NAME;
        // Archive the original task XML before deleting the task definition.
        let xml = self.invoke("schtasks.exe", &["/Query", "/TN", task, "/XML"]);
        if !xml.success {
            return Err(MigrationError::StopServiceFailed(format!(
                "schtasks /Query /TN {task} /XML failed: {}",
                command_error(&xml)
            )));
        }
        let archive = archive_dir.join("windows").join("Zy-Mail WebUI.xml");
        if let Some(parent) = archive.parent() {
            fs::create_dir_all(parent).map_err(|error| {
                MigrationError::ArchiveFailed(format!("create Windows archive directory: {error}"))
            })?;
        }
        fs::write(&archive, &xml.stdout).map_err(|error| {
            MigrationError::ArchiveFailed(format!("archive scheduled task XML: {error}"))
        })?;
        // /End can fail when the task is not running; /Delete /F below must still succeed.
        let _ = self.invoke("schtasks.exe", &["/End", "/TN", task]);
        let delete = self.invoke("schtasks.exe", &["/Delete", "/TN", task, "/F"]);
        if !delete.success {
            return Err(MigrationError::StopServiceFailed(format!(
                "schtasks /Delete /TN {task} /F failed: {}",
                command_error(&delete)
            )));
        }
        if self.invoke_ok("schtasks.exe", &["/Query", "/TN", task]) {
            return Err(MigrationError::StopServiceFailed(format!(
                "scheduled task {task} still exists after deletion"
            )));
        }
        Ok(())
    }
}

impl LegacyServiceController for OsLegacyServiceController {
    fn detect(&self) -> Option<LegacyServiceDetection> {
        match self.platform {
            LegacyHostPlatform::Macos => {
                let plist = self.macos_plist_path();
                let target = self.macos_target();
                let loaded = self.invoke_ok("launchctl", &["print", &target]);
                // A leftover plist revives at next login even when the job is currently
                // unloaded, so its presence alone still needs the takeover prompt.
                if plist.exists() || loaded {
                    Some(LegacyServiceDetection {
                        kind: LegacyServiceKind::MacosLaunchAgent,
                        descriptor: plist.display().to_string(),
                        active: loaded,
                    })
                } else {
                    None
                }
            }
            LegacyHostPlatform::Windows => {
                let out = self.invoke("schtasks.exe", &["/Query", "/TN", WINDOWS_LEGACY_TASK_NAME]);
                if out.success {
                    Some(LegacyServiceDetection {
                        kind: LegacyServiceKind::WindowsScheduledTask,
                        descriptor: WINDOWS_LEGACY_TASK_NAME.to_string(),
                        active: true,
                    })
                } else {
                    None
                }
            }
        }
    }

    fn stop_and_disable(
        &self,
        service: &LegacyServiceDetection,
        archive_dir: &Path,
    ) -> Result<(), MigrationError> {
        match service.kind {
            LegacyServiceKind::MacosLaunchAgent => self.stop_macos(archive_dir),
            LegacyServiceKind::WindowsScheduledTask => self.stop_windows(archive_dir),
        }
    }
}

fn copy_dir_recursive(src: &Path, dest: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dest)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let from = entry.path();
        let to = dest.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else {
            fs::copy(&from, &to)?;
        }
    }
    Ok(())
}

/// Move a file or directory, falling back to copy+remove across filesystems.
fn move_path(src: &Path, dest: &Path) -> std::io::Result<()> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)?;
    }
    if dest.is_dir() {
        return merge_dir(src, dest).map_err(|error| std::io::Error::other(error.to_string()));
    }
    if dest.exists() {
        fs::remove_file(dest)?;
    }
    match fs::rename(src, dest) {
        Ok(()) => Ok(()),
        Err(rename_error) => {
            if src.is_dir() {
                copy_dir_recursive(src, dest).map_err(|_| rename_error)?;
                fs::remove_dir_all(src)?;
            } else {
                fs::copy(src, dest).map_err(|_| rename_error)?;
                fs::remove_file(src)?;
            }
            Ok(())
        }
    }
}

fn move_file(src: &Path, dest: &Path) -> std::io::Result<()> {
    move_path(src, dest)
}

/// Merge a legacy root into the target root without overwriting anything; conflicts fail closed.
fn merge_dir(src: &Path, dest: &Path) -> Result<(), MigrationError> {
    if !src.is_dir() {
        return Err(MigrationError::DataRootMigrationFailed(format!(
            "legacy data root is not a directory: {}",
            src.display()
        )));
    }
    fs::create_dir_all(dest).map_err(|error| {
        MigrationError::DataRootMigrationFailed(format!("create {}: {error}", dest.display()))
    })?;
    let entries = fs::read_dir(src).map_err(|error| {
        MigrationError::DataRootMigrationFailed(format!("read {}: {error}", src.display()))
    })?;
    for entry in entries {
        let entry = entry.map_err(|error| {
            MigrationError::DataRootMigrationFailed(format!("read {}: {error}", src.display()))
        })?;
        let from = entry.path();
        let to = dest.join(entry.file_name());
        let file_type = entry.file_type().map_err(|error| {
            MigrationError::DataRootMigrationFailed(format!("stat {}: {error}", from.display()))
        })?;
        if to.exists() {
            if file_type.is_dir() && to.is_dir() {
                merge_dir(&from, &to)?;
                let _ = fs::remove_dir(&from);
            } else {
                return Err(MigrationError::DataRootMigrationFailed(format!(
                    "conflicting legacy data path {} (refusing to overwrite {})",
                    from.display(),
                    to.display()
                )));
            }
        } else {
            move_path(&from, &to).map_err(|error| {
                MigrationError::DataRootMigrationFailed(format!(
                    "move {} to {}: {error}",
                    from.display(),
                    to.display()
                ))
            })?;
        }
    }
    Ok(())
}

fn table_exists(conn: &Connection, name: &str) -> Result<bool, MigrationError> {
    match conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1 LIMIT 1",
        [name],
        |_row| Ok(()),
    ) {
        Ok(()) => Ok(true),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(false),
        Err(error) => Err(MigrationError::SchemaCheckFailed(error.to_string())),
    }
}

fn migration_ids(conn: &Connection) -> Result<Vec<String>, MigrationError> {
    let mut statement = conn
        .prepare("SELECT id FROM schema_migrations ORDER BY rowid ASC")
        .map_err(|error| MigrationError::SchemaCheckFailed(error.to_string()))?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|error| MigrationError::SchemaCheckFailed(error.to_string()))?;
    let mut ids = Vec::new();
    for row in rows {
        ids.push(row.map_err(|error| MigrationError::SchemaCheckFailed(error.to_string()))?);
    }
    Ok(ids)
}

fn count_rows(conn: &Connection, table: &str) -> Result<i64, MigrationError> {
    conn.query_row(&format!("SELECT COUNT(*) FROM \"{table}\""), [], |row| {
        row.get(0)
    })
    .map_err(|error| MigrationError::SchemaCheckFailed(format!("count {table}: {error}")))
}

/// Performs a strictly read-only SQLite validation of an existing mail database and
/// returns the detected schema epoch (1 for the legacy chain, 2 for the current epoch).
/// Returns Ok(0) when the database file does not exist yet (fresh install).
pub fn inspect_sqlite_schema_readonly(db_path: &Path) -> Result<i64, MigrationError> {
    if !db_path.exists() {
        return Ok(0);
    }
    Ok(inspect_schema_state_readonly(db_path)?.epoch)
}

/// Full read-only schema validation used before the legacy service is stopped.
pub fn inspect_schema_state_readonly(db_path: &Path) -> Result<SchemaInspection, MigrationError> {
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| MigrationError::SchemaCheckFailed(format!("open read-only: {error}")))?;

    let integrity: String = conn
        .query_row("PRAGMA quick_check(1)", [], |row| row.get(0))
        .map_err(|error| MigrationError::SchemaCheckFailed(format!("quick_check: {error}")))?;
    if integrity.to_lowercase() != "ok" {
        return Err(MigrationError::SchemaCheckFailed(format!(
            "SQLite quick_check failed: {integrity}"
        )));
    }

    let user_version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|error| MigrationError::SchemaCheckFailed(format!("user_version: {error}")))?;
    if user_version > MAX_SCHEMA_EPOCH {
        return Err(MigrationError::FutureSchemaEpoch {
            found: user_version,
            max: MAX_SCHEMA_EPOCH,
        });
    }
    let epoch = match user_version {
        0 => SCHEMA_EPOCH_V1,
        2 => SCHEMA_EPOCH_V2,
        other => {
            return Err(MigrationError::SchemaCheckFailed(format!(
                "unsupported schema epoch user_version={other}"
            )))
        }
    };

    let required = if epoch == SCHEMA_EPOCH_V1 {
        V1_REQUIRED_TABLES
    } else {
        V2_REQUIRED_TABLES
    };
    for table in required {
        if !table_exists(&conn, table)? {
            return Err(MigrationError::SchemaCheckFailed(format!(
                "{table} table is missing from the {} schema",
                if epoch == SCHEMA_EPOCH_V1 {
                    "V1 legacy"
                } else {
                    "V2"
                }
            )));
        }
    }

    let ids = migration_ids(&conn)?;
    let head = ids.last().cloned().unwrap_or_default();
    if epoch == SCHEMA_EPOCH_V1 {
        if head != V1_SCHEMA_HEAD {
            return Err(MigrationError::SchemaCheckFailed(format!(
                "V1 migration head {head:?} is not the audited head {V1_SCHEMA_HEAD:?}; run the legacy migration first"
            )));
        }
    } else {
        if !ids.iter().any(|id| id == V2_SCHEMA_EPOCH_MARKER) {
            return Err(MigrationError::SchemaCheckFailed(format!(
                "V2 schema is missing the {V2_SCHEMA_EPOCH_MARKER} epoch marker"
            )));
        }
        let v2_ids: Vec<&str> = ids
            .iter()
            .filter(|id| id.starts_with("v2-"))
            .map(String::as_str)
            .collect();
        let mut expected = 0usize;
        for id in &v2_ids {
            match V2_KNOWN_MIGRATIONS.iter().position(|known| known == id) {
                Some(index) if index == expected => expected += 1,
                Some(_) => {
                    return Err(MigrationError::SchemaCheckFailed(format!(
                        "V2 incremental migration {id} is out of order"
                    )))
                }
                None => {
                    return Err(MigrationError::SchemaCheckFailed(format!(
                        "unknown V2 incremental migration {id}"
                    )))
                }
            }
        }
        let recognized_head =
            head == V2_SCHEMA_EPOCH_MARKER || V2_KNOWN_MIGRATIONS.contains(&head.as_str());
        if !recognized_head {
            return Err(MigrationError::SchemaCheckFailed(format!(
                "V2 incremental head {head:?} is not a known migration"
            )));
        }
    }

    Ok(SchemaInspection {
        epoch,
        user_version,
        migration_head: head,
        counts: RowCounts {
            emails: count_rows(&conn, "emails")?,
            attachments: count_rows(&conn, "attachments")?,
            pipeline_cursors: count_rows(&conn, "pipeline_cursors")?,
        },
    })
}

fn valid_store_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (index, byte) in bytes.iter().enumerate() {
        let is_hyphen = index == 8 || index == 13 || index == 18 || index == 23;
        if is_hyphen {
            if *byte != b'-' {
                return false;
            }
        } else if !byte.is_ascii_hexdigit() {
            return false;
        }
    }
    (bytes[14] == b'4') && matches!(bytes[19], b'8' | b'9' | b'a' | b'b' | b'A' | b'B')
}

#[cfg(unix)]
fn owned_by_current_user(metadata: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    metadata.uid() == current_uid()
}

#[cfg(not(unix))]
fn owned_by_current_user(_metadata: &fs::Metadata) -> bool {
    true
}

/// Read-only validation of the legacy CLI installation anchor (coremail-installation-v1.json).
pub fn read_legacy_anchor_readonly(
    path: &Path,
    home_dir: &Path,
) -> Result<Option<LegacyAnchorInspection>, MigrationError> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(MigrationError::LegacyAnchorInvalid(error.to_string())),
    };
    if !metadata.file_type().is_file() {
        return Err(MigrationError::LegacyAnchorInvalid(
            "anchor is not a regular file".to_string(),
        ));
    }
    if metadata.len() == 0 || metadata.len() > ANCHOR_READ_LIMIT {
        return Err(MigrationError::LegacyAnchorInvalid(
            "anchor size is outside the accepted bound".to_string(),
        ));
    }
    if !owned_by_current_user(&metadata) {
        return Err(MigrationError::LegacyAnchorInvalid(
            "anchor is not owned by the current user".to_string(),
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.mode() & 0o077 != 0 {
            return Err(MigrationError::LegacyAnchorInvalid(
                "anchor permissions expose private data to other users".to_string(),
            ));
        }
    }
    let raw = fs::read_to_string(path)
        .map_err(|error| MigrationError::LegacyAnchorInvalid(error.to_string()))?;
    let value: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|error| MigrationError::LegacyAnchorInvalid(error.to_string()))?;
    let object = value.as_object().ok_or_else(|| {
        MigrationError::LegacyAnchorInvalid("anchor is not a JSON object".to_string())
    })?;
    let allowed = ["schema", "store_id", "user_home", "app_root", "data_home"];
    if object.len() != allowed.len() || !allowed.iter().all(|key| object.contains_key(*key)) {
        return Err(MigrationError::LegacyAnchorInvalid(
            "anchor fields do not match coremail-installation-v1".to_string(),
        ));
    }
    if object.get("schema").and_then(|v| v.as_str()) != Some(LEGACY_ANCHOR_SCHEMA) {
        return Err(MigrationError::LegacyAnchorInvalid(
            "anchor schema is not coremail-installation-v1".to_string(),
        ));
    }
    let store_id = object
        .get("store_id")
        .and_then(|v| v.as_str())
        .filter(|value| valid_store_id(value))
        .ok_or_else(|| {
            MigrationError::LegacyAnchorInvalid("anchor store_id is invalid".to_string())
        })?
        .to_string();
    let read_path = |key: &str| -> Result<PathBuf, MigrationError> {
        let value = object.get(key).and_then(|v| v.as_str()).ok_or_else(|| {
            MigrationError::LegacyAnchorInvalid(format!("anchor {key} is not a string"))
        })?;
        let path = PathBuf::from(value);
        if !path.is_absolute() || value.contains('\0') {
            return Err(MigrationError::LegacyAnchorInvalid(format!(
                "anchor {key} must be an absolute local path"
            )));
        }
        Ok(path)
    };
    let user_home = read_path("user_home")?;
    let app_root = read_path("app_root")?;
    let data_home = read_path("data_home")?;
    if !same_path(&user_home, home_dir) {
        return Err(MigrationError::LegacyAnchorInvalid(
            "anchor user_home does not match this user".to_string(),
        ));
    }
    Ok(Some(LegacyAnchorInspection {
        path: path.display().to_string(),
        store_id,
        app_root: app_root.display().to_string(),
        data_home: data_home.display().to_string(),
    }))
}

fn legacy_root_has_payload(root: &Path) -> bool {
    if !root.is_dir() {
        return false;
    }
    [
        "data/mail.db",
        "config.toml",
        "data/api-session.json",
        "desktop-profile.json",
    ]
    .iter()
    .any(|relative| root.join(relative).exists())
}

fn push_distinct(paths: &mut Vec<PathBuf>, candidate: &Path) {
    if candidate.is_file() && !paths.iter().any(|existing| same_path(existing, candidate)) {
        paths.push(candidate.to_path_buf());
    }
}

fn session_file_path(paths: &LegacyTakeoverPaths) -> PathBuf {
    paths
        .data_root
        .join("data")
        .join(LEGACY_PLAINTEXT_SESSION_FILE_NAME)
}

/// Strictly read-only probe of everything a takeover would touch. Returns None when there
/// is no legacy service, anchor or data root to take over.
pub fn probe_legacy_takeover(
    controller: &(dyn LegacyServiceController + Sync),
    paths: &LegacyTakeoverPaths,
) -> Result<Option<TakeoverPreview>, MigrationError> {
    let service = controller.detect();
    let anchor = match &paths.anchor_path {
        Some(path) => read_legacy_anchor_readonly(path, &paths.home_dir)?,
        None => None,
    };

    let target_db = paths.data_root.join("data").join("mail.db");
    let mut databases: Vec<PathBuf> = Vec::new();
    push_distinct(&mut databases, &target_db);

    let mut legacy_data_root: Option<PathBuf> = None;
    if let Some(candidate) = &paths.legacy_data_root {
        if legacy_root_has_payload(candidate) {
            push_distinct(&mut databases, &candidate.join("data").join("mail.db"));
            legacy_data_root = Some(candidate.clone());
        }
    }
    if let Some(anchor) = &anchor {
        let anchor_home = PathBuf::from(&anchor.data_home);
        if !same_path(&anchor_home, &paths.data_root) && legacy_root_has_payload(&anchor_home) {
            push_distinct(&mut databases, &anchor_home.join("data").join("mail.db"));
            if legacy_data_root.is_none() {
                legacy_data_root = Some(anchor_home);
            }
        }
    }
    if databases.len() > 1 {
        let listed = databases
            .iter()
            .map(|path| path.display().to_string())
            .collect::<Vec<_>>()
            .join(", ");
        return Err(MigrationError::DualDatabase(listed));
    }
    let schema = match databases.first() {
        Some(db) => Some(inspect_schema_state_readonly(db)?),
        None => None,
    };

    if service.is_none() && anchor.is_none() && legacy_data_root.is_none() {
        return Ok(None);
    }

    let mut session_present = session_file_path(paths).is_file();
    if let Some(legacy) = &legacy_data_root {
        session_present = session_present
            || legacy
                .join("data")
                .join(LEGACY_PLAINTEXT_SESSION_FILE_NAME)
                .is_file();
    }

    Ok(Some(TakeoverPreview {
        service,
        data_root: paths.data_root.display().to_string(),
        schema_version: schema.as_ref().map(|state| state.epoch).unwrap_or(0),
        counts: schema.map(|state| state.counts),
        legacy_data_root: legacy_data_root.map(|path| path.display().to_string()),
        anchor,
        plaintext_session_present: session_present,
        requires_relogin: true,
    }))
}

fn migrate_legacy_data_root(
    paths: &LegacyTakeoverPaths,
    legacy: Option<&Path>,
) -> Result<Option<String>, MigrationError> {
    let Some(legacy) = legacy else {
        return Ok(None);
    };
    if same_path(legacy, &paths.data_root) || !legacy.exists() {
        return Ok(None);
    }
    if !legacy.is_dir() {
        return Err(MigrationError::DataRootMigrationFailed(format!(
            "legacy data root is not a directory: {}",
            legacy.display()
        )));
    }
    let target_db = paths.data_root.join("data").join("mail.db");
    let legacy_db = legacy.join("data").join("mail.db");
    if target_db.is_file() && legacy_db.is_file() {
        return Err(MigrationError::DualDatabase(format!(
            "{} and {}",
            target_db.display(),
            legacy_db.display()
        )));
    }
    if !paths.data_root.exists() {
        if let Some(parent) = paths.data_root.parent() {
            fs::create_dir_all(parent).map_err(|error| {
                MigrationError::DataRootMigrationFailed(format!(
                    "create {}: {error}",
                    parent.display()
                ))
            })?;
        }
        move_path(legacy, &paths.data_root).map_err(|error| {
            MigrationError::DataRootMigrationFailed(format!(
                "move {} to {}: {error}",
                legacy.display(),
                paths.data_root.display()
            ))
        })?;
    } else {
        merge_dir(legacy, &paths.data_root)?;
        let _ = fs::remove_dir(legacy);
    }
    Ok(Some(legacy.display().to_string()))
}

fn archive_anchor(paths: &LegacyTakeoverPaths, archive_dir: &Path) -> Result<bool, MigrationError> {
    let Some(anchor_path) = &paths.anchor_path else {
        return Ok(false);
    };
    if !anchor_path.is_file() {
        return Ok(false);
    }
    let dest = archive_dir.join(LEGACY_ANCHOR_FILE_NAME);
    move_file(anchor_path, &dest).map_err(|error| {
        MigrationError::ArchiveFailed(format!("archive legacy installation anchor: {error}"))
    })?;
    if anchor_path.exists() {
        return Err(MigrationError::ArchiveFailed(
            "legacy installation anchor still exists after archiving".to_string(),
        ));
    }
    Ok(true)
}

/// Q4 option (a): never read, import or copy the legacy plaintext session. Overwrite its
/// bytes and remove it so no plaintext credential survives the takeover.
fn purge_plaintext_session(paths: &LegacyTakeoverPaths) -> Result<bool, MigrationError> {
    let path = session_file_path(paths);
    let metadata = match fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(MigrationError::SessionCleanupFailed(error.to_string())),
    };
    if !metadata.file_type().is_file() {
        // A symlink is not followed; remove only the link itself.
        fs::remove_file(&path).map_err(|error| {
            MigrationError::SessionCleanupFailed(format!(
                "remove non-regular session path: {error}"
            ))
        })?;
        return Ok(true);
    }
    if let Ok(mut file) = fs::OpenOptions::new().write(true).open(&path) {
        let zeros = vec![0u8; metadata.len() as usize];
        let _ = file.write_all(&zeros);
        let _ = file.sync_all();
    }
    fs::remove_file(&path).map_err(|error| {
        MigrationError::SessionCleanupFailed(format!("remove legacy plaintext session: {error}"))
    })?;
    if path.exists() {
        return Err(MigrationError::SessionCleanupFailed(
            "legacy plaintext session still exists after removal".to_string(),
        ));
    }
    Ok(true)
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TakeoverMarker {
    schema: u32,
    schema_version: i64,
    stopped_service: Option<LegacyServiceKind>,
    migrated_from: Option<String>,
    anchor_archived: bool,
    session_purged: bool,
    completed_at_ms: u64,
}

fn write_takeover_marker(
    paths: &LegacyTakeoverPaths,
    preview: &TakeoverPreview,
    migrated_from: Option<&str>,
    anchor_archived: bool,
    session_purged: bool,
) -> Result<(), MigrationError> {
    let data_dir = paths.data_root.join("data");
    fs::create_dir_all(&data_dir).map_err(|error| {
        MigrationError::ArchiveFailed(format!(
            "create data directory for takeover marker: {error}"
        ))
    })?;
    let marker = TakeoverMarker {
        schema: 1,
        schema_version: preview.schema_version,
        stopped_service: preview.service.as_ref().map(|service| service.kind.clone()),
        migrated_from: migrated_from.map(str::to_string),
        anchor_archived,
        session_purged,
        completed_at_ms: now_epoch_ms(),
    };
    let serialized = serde_json::to_string_pretty(&marker).map_err(|error| {
        MigrationError::ArchiveFailed(format!("serialize takeover marker: {error}"))
    })?;
    let target = data_dir.join(TAKEOVER_MARKER_FILE_NAME);
    let temporary = data_dir.join(format!("{TAKEOVER_MARKER_FILE_NAME}.tmp"));
    fs::write(&temporary, serialized).map_err(|error| {
        MigrationError::ArchiveFailed(format!("write takeover marker: {error}"))
    })?;
    fs::rename(&temporary, &target).map_err(|error| {
        MigrationError::ArchiveFailed(format!("commit takeover marker: {error}"))
    })?;
    Ok(())
}

/// Append a redacted takeover failure entry to logs/desktop-takeover.log so the existing
/// export_sanitized_diagnostics command can include it.
pub fn record_takeover_failure(data_dir: &Path, message: &str) {
    let log_dir = data_dir.join("logs");
    if fs::create_dir_all(&log_dir).is_err() {
        return;
    }
    let safe = crate::diagnostics::redact_sensitive_log_lines(message);
    let path = log_dir.join(TAKEOVER_LOG_FILE_NAME);
    if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "[{}] legacy takeover failed: {safe}", now_epoch_ms());
    }
}

/// Runs the D5/ADR-03 six-step takeover state machine:
/// 1. detect legacy service/anchor/data root (read-only),
/// 2. validate SQLite schema and dual databases (read-only, fail-closed before any stop),
/// 3. require the explicit user confirmation,
/// 4. stop and remove the old service (bootout+disable+archive / End+Delete+XML archive),
/// 5. inherit data in place / migrate legacy root once, archive the old anchor and purge
///    the legacy plaintext session (Q4),
/// 6. write the takeover completion marker.
pub fn run_legacy_takeover<F>(
    controller: &(dyn LegacyServiceController + Sync),
    paths: &LegacyTakeoverPaths,
    prompt_user: F,
) -> Result<MigrationOutcome, MigrationError>
where
    F: FnOnce(&TakeoverPreview) -> TakeoverDecision,
{
    let Some(preview) = probe_legacy_takeover(controller, paths)? else {
        return Ok(MigrationOutcome::NoLegacyService);
    };

    if prompt_user(&preview) == TakeoverDecision::CancelAndExit {
        return Ok(MigrationOutcome::CancelledByUser);
    }

    let archive_dir = paths.data_root.join("data").join(TAKEOVER_ARCHIVE_DIR_NAME);
    if let Some(service) = &preview.service {
        controller.stop_and_disable(service, &archive_dir)?;
    }

    let legacy_root = preview.legacy_data_root.as_deref().map(PathBuf::from);
    let migrated_from = migrate_legacy_data_root(paths, legacy_root.as_deref())?;
    let anchor_archived = archive_anchor(paths, &archive_dir)?;
    let session_purged = purge_plaintext_session(paths)?;
    write_takeover_marker(
        paths,
        &preview,
        migrated_from.as_deref(),
        anchor_archived,
        session_purged,
    )?;

    Ok(MigrationOutcome::TakenOverInPlace {
        schema_version: preview.schema_version,
        stopped_service: preview.service.as_ref().map(|service| service.kind.clone()),
        migrated_from,
        session_purged,
        anchor_archived,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    fn make_db(path: &Path, epoch: i64, head: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT, checksum TEXT, app_version TEXT);
             CREATE TABLE emails (id INTEGER PRIMARY KEY AUTOINCREMENT, subject TEXT);
             CREATE TABLE attachments (id INTEGER PRIMARY KEY AUTOINCREMENT, email_id INTEGER, stored_name TEXT);
             CREATE TABLE pipeline_cursors (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, value TEXT);"
        )
        .unwrap();
        if epoch == 2 {
            conn.execute_batch(
                "CREATE TABLE knowledge_entries (id TEXT PRIMARY KEY); PRAGMA user_version = 2;",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO schema_migrations (id, applied_at, checksum, app_version) VALUES (?1, '2026-01-01T00:00:00Z', 'sha256:00', '2.0.0')",
                [V2_SCHEMA_EPOCH_MARKER],
            )
            .unwrap();
            for id in V2_KNOWN_MIGRATIONS {
                conn.execute(
                    "INSERT INTO schema_migrations (id, applied_at, checksum, app_version) VALUES (?1, '2026-01-01T00:00:00Z', 'sha256:00', '2.0.0')",
                    [id],
                )
                .unwrap();
            }
        }
        conn.execute(
            "INSERT INTO schema_migrations (id, applied_at, checksum, app_version) VALUES (?1, '2026-01-01T00:00:00Z', 'sha256:00', '1.29.0')",
            [head],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO emails (subject) VALUES ('a'), ('b'), ('c')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO attachments (email_id, stored_name) VALUES (1, 'x'), (2, 'y')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO pipeline_cursors (name, value) VALUES ('patrol', '7')",
            [],
        )
        .unwrap();
        conn.close().unwrap();
    }

    fn make_v1_db(path: &Path) {
        make_db(path, 1, V1_SCHEMA_HEAD);
    }

    fn make_v2_db(path: &Path) {
        // V1 head must not also be present in a V2 chain; this helper writes the V2 marker first.
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT, checksum TEXT, app_version TEXT);
             CREATE TABLE emails (id INTEGER PRIMARY KEY AUTOINCREMENT, subject TEXT);
             CREATE TABLE attachments (id INTEGER PRIMARY KEY AUTOINCREMENT, email_id INTEGER, stored_name TEXT);
             CREATE TABLE pipeline_cursors (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, value TEXT);
             CREATE TABLE knowledge_entries (id TEXT PRIMARY KEY);
             PRAGMA user_version = 2;"
        )
        .unwrap();
        for id in std::iter::once(V2_SCHEMA_EPOCH_MARKER).chain(V2_KNOWN_MIGRATIONS.iter().copied())
        {
            conn.execute(
                "INSERT INTO schema_migrations (id, applied_at, checksum, app_version) VALUES (?1, '2026-01-01T00:00:00Z', 'sha256:00', '2.0.0')",
                [id],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO emails (subject) VALUES ('a'), ('b'), ('c')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO attachments (email_id, stored_name) VALUES (1, 'x'), (2, 'y')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO pipeline_cursors (name, value) VALUES ('patrol', '7')",
            [],
        )
        .unwrap();
        conn.close().unwrap();
    }

    fn counts(path: &Path) -> RowCounts {
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        RowCounts {
            emails: count_rows(&conn, "emails").unwrap(),
            attachments: count_rows(&conn, "attachments").unwrap(),
            pipeline_cursors: count_rows(&conn, "pipeline_cursors").unwrap(),
        }
    }

    fn service() -> LegacyServiceDetection {
        LegacyServiceDetection {
            kind: LegacyServiceKind::MacosLaunchAgent,
            descriptor: "/Users/test/Library/LaunchAgents/com.zymail.webui.plist".into(),
            active: true,
        }
    }

    struct MockController {
        service: Mutex<Option<LegacyServiceDetection>>,
        stopped: Mutex<Vec<String>>,
        fail_stops: Mutex<usize>,
    }

    impl MockController {
        fn new(service: Option<LegacyServiceDetection>) -> Self {
            Self {
                service: Mutex::new(service),
                stopped: Mutex::new(Vec::new()),
                fail_stops: Mutex::new(0),
            }
        }
        fn stops(&self) -> usize {
            self.stopped.lock().unwrap().len()
        }
    }

    impl LegacyServiceController for MockController {
        fn detect(&self) -> Option<LegacyServiceDetection> {
            self.service.lock().unwrap().clone()
        }
        fn stop_and_disable(
            &self,
            service: &LegacyServiceDetection,
            _archive_dir: &Path,
        ) -> Result<(), MigrationError> {
            let mut remaining = self.fail_stops.lock().unwrap();
            if *remaining > 0 {
                *remaining -= 1;
                return Err(MigrationError::StopServiceFailed(
                    "simulated stop failure".into(),
                ));
            }
            self.stopped
                .lock()
                .unwrap()
                .push(service.descriptor.clone());
            *self.service.lock().unwrap() = None;
            Ok(())
        }
    }

    #[test]
    fn cancel_decision_leaves_service_data_anchor_and_session_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let data_root = home.join(".zymail");
        let db = data_root.join("data").join("mail.db");
        make_v2_db(&db);
        let session = data_root.join("data").join("api-session.json");
        fs::write(&session, "{\"sid\":\"secret\"}").unwrap();
        let before = fs::read(&db).unwrap();
        let ctrl = MockController::new(Some(service()));
        let paths = LegacyTakeoverPaths {
            home_dir: home.to_path_buf(),
            data_root: data_root.clone(),
            legacy_data_root: None,
            anchor_path: None,
        };
        let outcome =
            run_legacy_takeover(&ctrl, &paths, |_| TakeoverDecision::CancelAndExit).unwrap();
        assert_eq!(outcome, MigrationOutcome::CancelledByUser);
        assert_eq!(ctrl.stops(), 0);
        assert_eq!(fs::read(&db).unwrap(), before);
        assert_eq!(
            fs::read_to_string(&session).unwrap(),
            "{\"sid\":\"secret\"}"
        );
        assert!(!data_root
            .join("data")
            .join(TAKEOVER_MARKER_FILE_NAME)
            .exists());
    }

    #[test]
    fn accepts_v1_and_v2_epochs_and_rejects_future_epochs_before_stopping() {
        let dir = tempfile::tempdir().unwrap();
        let v1 = dir.path().join("v1.db");
        make_v1_db(&v1);
        assert_eq!(
            inspect_sqlite_schema_readonly(&v1).unwrap(),
            SCHEMA_EPOCH_V1
        );
        let state = inspect_schema_state_readonly(&v1).unwrap();
        assert_eq!(state.migration_head, V1_SCHEMA_HEAD);
        assert_eq!(state.counts.emails, 3);

        let v2 = dir.path().join("v2.db");
        make_v2_db(&v2);
        assert_eq!(
            inspect_sqlite_schema_readonly(&v2).unwrap(),
            SCHEMA_EPOCH_V2
        );
        assert_eq!(
            inspect_schema_state_readonly(&v2).unwrap().migration_head,
            V2_SCHEMA_HEAD
        );

        let future = dir.path().join("future.db");
        let conn = Connection::open(&future).unwrap();
        conn.execute_batch(
            "PRAGMA user_version = 3; CREATE TABLE emails (id INTEGER PRIMARY KEY);",
        )
        .unwrap();
        let error = inspect_sqlite_schema_readonly(&future).unwrap_err();
        assert_eq!(
            error,
            MigrationError::FutureSchemaEpoch {
                found: 3,
                max: MAX_SCHEMA_EPOCH
            }
        );
        let ctrl = MockController::new(Some(service()));
        let paths = LegacyTakeoverPaths::isolated(dir.path());
        fs::create_dir_all(dir.path().join("data")).unwrap();
        fs::copy(&future, dir.path().join("data").join("mail.db")).unwrap();
        let error =
            run_legacy_takeover(&ctrl, &paths, |_| TakeoverDecision::ConfirmStopAndTakeover)
                .unwrap_err();
        assert!(matches!(error, MigrationError::FutureSchemaEpoch { .. }));
        assert_eq!(
            ctrl.stops(),
            0,
            "future epoch must fail closed before stopping the service"
        );
    }

    #[test]
    fn rejects_incomplete_v1_chain_and_missing_v2_epoch_marker() {
        let dir = tempfile::tempdir().unwrap();
        let v1 = dir.path().join("v1-old.db");
        make_db(&v1, 1, "030-recall-approval");
        assert!(matches!(
            inspect_sqlite_schema_readonly(&v1).unwrap_err(),
            MigrationError::SchemaCheckFailed(_)
        ));
        let missing = dir.path().join("v1-missing.db");
        let conn = Connection::open(&missing).unwrap();
        conn.execute_batch(
            "CREATE TABLE schema_migrations (id TEXT PRIMARY KEY);
             INSERT INTO schema_migrations VALUES ('031-cli-ui-approval');",
        )
        .unwrap();
        assert!(matches!(
            inspect_sqlite_schema_readonly(&missing).unwrap_err(),
            MigrationError::SchemaCheckFailed(_)
        ));
        let v2_no_marker = dir.path().join("v2-no-marker.db");
        let conn = Connection::open(&v2_no_marker).unwrap();
        conn.execute_batch(
            "CREATE TABLE schema_migrations (id TEXT PRIMARY KEY);
             CREATE TABLE emails (id INTEGER PRIMARY KEY);
             CREATE TABLE attachments (id INTEGER PRIMARY KEY);
             CREATE TABLE pipeline_cursors (id INTEGER PRIMARY KEY);
             CREATE TABLE knowledge_entries (id TEXT PRIMARY KEY);
             INSERT INTO schema_migrations VALUES ('v2-005-priority-rule-history');
             PRAGMA user_version = 2;",
        )
        .unwrap();
        assert!(matches!(
            inspect_sqlite_schema_readonly(&v2_no_marker).unwrap_err(),
            MigrationError::SchemaCheckFailed(_)
        ));
    }

    #[test]
    fn dual_database_fails_closed_before_stopping_the_legacy_service() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let data_root = home.join(".zymail");
        let legacy_root = home.join(".coremail-local");
        make_v2_db(&data_root.join("data").join("mail.db"));
        make_v1_db(&legacy_root.join("data").join("mail.db"));
        let ctrl = MockController::new(Some(service()));
        let paths = LegacyTakeoverPaths {
            home_dir: home.to_path_buf(),
            data_root: data_root.clone(),
            legacy_data_root: Some(legacy_root.clone()),
            anchor_path: None,
        };
        let error =
            run_legacy_takeover(&ctrl, &paths, |_| TakeoverDecision::ConfirmStopAndTakeover)
                .unwrap_err();
        assert!(matches!(error, MigrationError::DualDatabase(_)));
        assert_eq!(ctrl.stops(), 0);
        assert!(data_root.join("data").join("mail.db").is_file());
        assert!(legacy_root.join("data").join("mail.db").is_file());
    }

    #[test]
    fn stop_failure_keeps_service_and_data_then_retry_completes_without_revival() {
        let dir = tempfile::tempdir().unwrap();
        let data_root = dir.path();
        let db = data_root.join("data").join("mail.db");
        make_v2_db(&db);
        let session = data_root.join("data").join("api-session.json");
        fs::write(&session, "plaintext-secret").unwrap();
        let before = counts(&db);
        let ctrl = MockController::new(Some(service()));
        *ctrl.fail_stops.lock().unwrap() = 1;
        let paths = LegacyTakeoverPaths::isolated(data_root);

        let first =
            run_legacy_takeover(&ctrl, &paths, |_| TakeoverDecision::ConfirmStopAndTakeover)
                .unwrap_err();
        assert!(matches!(first, MigrationError::StopServiceFailed(_)));
        // Failed stop must not revive or pretend success; data/session stay untouched.
        assert!(ctrl.detect().is_some());
        assert!(session.exists());
        assert!(!data_root
            .join("data")
            .join(TAKEOVER_MARKER_FILE_NAME)
            .exists());

        let second =
            run_legacy_takeover(&ctrl, &paths, |_| TakeoverDecision::ConfirmStopAndTakeover)
                .unwrap();
        match second {
            MigrationOutcome::TakenOverInPlace { session_purged, .. } => assert!(session_purged),
            other => panic!("unexpected outcome: {other:?}"),
        }
        assert!(ctrl.detect().is_none());
        assert!(!session.exists());
        assert_eq!(counts(&db), before);
        assert!(data_root
            .join("data")
            .join(TAKEOVER_MARKER_FILE_NAME)
            .is_file());
    }

    #[test]
    fn confirm_purges_plaintext_session_without_importing_or_copying_it() {
        let dir = tempfile::tempdir().unwrap();
        let data_root = dir.path();
        make_v2_db(&data_root.join("data").join("mail.db"));
        let session = data_root.join("data").join("api-session.json");
        fs::write(&session, "PLAINTEXT_SESSION_SECRET_123").unwrap();
        let ctrl = MockController::new(Some(service()));
        let paths = LegacyTakeoverPaths::isolated(data_root);
        let preview = probe_legacy_takeover(&ctrl, &paths).unwrap().unwrap();
        assert!(preview.plaintext_session_present);
        assert!(preview.requires_relogin);
        let outcome =
            run_legacy_takeover(&ctrl, &paths, |_| TakeoverDecision::ConfirmStopAndTakeover)
                .unwrap();
        assert!(matches!(
            outcome,
            MigrationOutcome::TakenOverInPlace {
                session_purged: true,
                ..
            }
        ));
        assert!(!session.exists());
        let mut leftovers = Vec::new();
        fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
            for entry in fs::read_dir(dir).unwrap() {
                let entry = entry.unwrap();
                let path = entry.path();
                if path.is_dir() {
                    walk(&path, out);
                } else {
                    out.push(path);
                }
            }
        }
        walk(data_root, &mut leftovers);
        for file in leftovers {
            let name = file.file_name().unwrap().to_string_lossy().to_string();
            assert_ne!(name, "api-session.json");
            if let Ok(content) = fs::read_to_string(&file) {
                assert!(!content.contains("PLAINTEXT_SESSION_SECRET_123"));
            }
        }
        let marker =
            fs::read_to_string(data_root.join("data").join(TAKEOVER_MARKER_FILE_NAME)).unwrap();
        assert!(!marker.contains("PLAINTEXT_SESSION_SECRET_123"));
    }

    #[test]
    fn legacy_anchor_is_validated_archived_and_legacy_data_root_is_migrated_once() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let legacy_root = home.join(".coremail-local");
        make_v1_db(&legacy_root.join("data").join("mail.db"));
        let anchor = home.join("coremail-installation-v1.json");
        let anchor_json = serde_json::json!({
            "schema": LEGACY_ANCHOR_SCHEMA,
            "store_id": "12345678-1234-4123-8123-123456789abc",
            "user_home": home.display().to_string(),
            "app_root": home.join("app").display().to_string(),
            "data_home": legacy_root.display().to_string(),
        });
        fs::write(&anchor, serde_json::to_string(&anchor_json).unwrap()).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&anchor, fs::Permissions::from_mode(0o600)).unwrap();
        }
        let data_root = home.join(".zymail");
        let ctrl = MockController::new(Some(service()));
        let paths = LegacyTakeoverPaths {
            home_dir: home.to_path_buf(),
            data_root: data_root.clone(),
            legacy_data_root: Some(legacy_root.clone()),
            anchor_path: Some(anchor.clone()),
        };
        let outcome =
            run_legacy_takeover(&ctrl, &paths, |_| TakeoverDecision::ConfirmStopAndTakeover)
                .unwrap();
        match outcome {
            MigrationOutcome::TakenOverInPlace {
                schema_version,
                migrated_from,
                anchor_archived,
                ..
            } => {
                assert_eq!(schema_version, SCHEMA_EPOCH_V1);
                assert_eq!(
                    migrated_from.as_deref(),
                    Some(legacy_root.display().to_string().as_str())
                );
                assert!(anchor_archived);
            }
            other => panic!("unexpected outcome: {other:?}"),
        }
        assert!(
            !legacy_root.exists(),
            "the old data root must stop existing after migration"
        );
        assert!(!anchor.exists());
        assert_eq!(counts(&data_root.join("data").join("mail.db")).emails, 3);
        assert!(data_root
            .join("data")
            .join("takeover-archive")
            .join(LEGACY_ANCHOR_FILE_NAME)
            .is_file());
        let marker =
            fs::read_to_string(data_root.join("data").join(TAKEOVER_MARKER_FILE_NAME)).unwrap();
        assert!(marker.contains("migratedFrom"));
        assert!(!data_root.join("data").join("api-session.json").exists());
    }

    #[test]
    fn invalid_anchor_fails_closed_before_stopping_the_service() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let data_root = home.join(".zymail");
        make_v2_db(&data_root.join("data").join("mail.db"));
        let anchor = home.join("coremail-installation-v1.json");
        fs::write(&anchor, "{\"schema\":\"coremail-installation-v1\"}").unwrap();
        let ctrl = MockController::new(Some(service()));
        let paths = LegacyTakeoverPaths {
            home_dir: home.to_path_buf(),
            data_root: data_root.clone(),
            legacy_data_root: None,
            anchor_path: Some(anchor.clone()),
        };
        let error =
            run_legacy_takeover(&ctrl, &paths, |_| TakeoverDecision::ConfirmStopAndTakeover)
                .unwrap_err();
        assert!(matches!(error, MigrationError::LegacyAnchorInvalid(_)));
        assert_eq!(ctrl.stops(), 0);
        assert!(anchor.exists());
    }

    #[test]
    fn schema_migrations_checks_reject_unknown_v2_migration() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("unknown.db");
        make_v2_db(&path);
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute(
                "INSERT INTO schema_migrations (id, applied_at, checksum, app_version) VALUES ('v2-099-unknown', '2026-01-01', 'sha256:00', '9.9.9')",
                [],
            )
            .unwrap();
        }
        assert!(matches!(
            inspect_sqlite_schema_readonly(&path).unwrap_err(),
            MigrationError::SchemaCheckFailed(_)
        ));
    }

    #[derive(Default)]
    struct FakeRunner {
        macos_loaded: Mutex<bool>,
        macos_bootout_failures: Mutex<usize>,
        windows_task_present: Mutex<bool>,
        calls: Mutex<Vec<(String, Vec<String>)>>,
    }

    impl FakeRunner {
        fn calls(&self) -> Vec<(String, Vec<String>)> {
            self.calls.lock().unwrap().clone()
        }
        fn has_call(&self, program: &str, expected: &[&str]) -> bool {
            let expected: Vec<String> = expected.iter().map(|s| s.to_string()).collect();
            self.calls()
                .iter()
                .any(|(p, args)| p == program && *args == expected)
        }
        fn position_of(&self, program: &str, first_arg: &str) -> Option<usize> {
            self.calls().iter().position(|(p, args)| {
                p == program && args.first().map(String::as_str) == Some(first_arg)
            })
        }
    }

    impl SystemCommandRunner for FakeRunner {
        fn run(&self, program: &str, args: &[String]) -> std::io::Result<CommandOutput> {
            self.calls
                .lock()
                .unwrap()
                .push((program.to_string(), args.to_vec()));
            if program == "launchctl" {
                match args.first().map(String::as_str) {
                    Some("print") => {
                        let loaded = *self.macos_loaded.lock().unwrap();
                        return Ok(CommandOutput {
                            success: loaded,
                            stdout: if loaded { "state = running" } else { "" }.to_string(),
                            stderr: if loaded { "" } else { "Could not find service" }.to_string(),
                        });
                    }
                    Some("bootout") => {
                        let mut failures = self.macos_bootout_failures.lock().unwrap();
                        if *failures > 0 {
                            *failures -= 1;
                            return Ok(CommandOutput {
                                success: false,
                                stdout: String::new(),
                                stderr: "Boot-out failed: 5: Input/output error".to_string(),
                            });
                        }
                        *self.macos_loaded.lock().unwrap() = false;
                        return Ok(CommandOutput {
                            success: true,
                            stdout: String::new(),
                            stderr: String::new(),
                        });
                    }
                    Some("disable") => {
                        return Ok(CommandOutput {
                            success: true,
                            stdout: String::new(),
                            stderr: String::new(),
                        });
                    }
                    _ => {}
                }
            }
            if program == "schtasks.exe" {
                let first = args.first().map(String::as_str).unwrap_or("");
                let has_xml = args.iter().any(|arg| arg == "/XML");
                match first {
                    "/Query" if has_xml => {
                        let present = *self.windows_task_present.lock().unwrap();
                        return Ok(CommandOutput {
                            success: present,
                            stdout: if present {
                                "<Task version=\"1.2\"><Actions>...</Actions></Task>".to_string()
                            } else {
                                String::new()
                            },
                            stderr: if present {
                                ""
                            } else {
                                "ERROR: The system cannot find the file specified."
                            }
                            .to_string(),
                        });
                    }
                    "/Query" => {
                        let present = *self.windows_task_present.lock().unwrap();
                        return Ok(CommandOutput {
                            success: present,
                            stdout: if present {
                                "TaskName: Zy-Mail WebUI".to_string()
                            } else {
                                String::new()
                            },
                            stderr: String::new(),
                        });
                    }
                    "/End" => {
                        return Ok(CommandOutput {
                            success: true,
                            stdout: String::new(),
                            stderr: String::new(),
                        });
                    }
                    "/Delete" => {
                        *self.windows_task_present.lock().unwrap() = false;
                        return Ok(CommandOutput {
                            success: true,
                            stdout: String::new(),
                            stderr: String::new(),
                        });
                    }
                    _ => {}
                }
            }
            Ok(CommandOutput {
                success: false,
                stdout: String::new(),
                stderr: format!("unexpected command: {program} {args:?}"),
            })
        }
    }

    #[test]
    fn macos_launch_agent_is_booted_out_disabled_and_plist_archived_before_retry() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let plist = home
            .join("Library")
            .join("LaunchAgents")
            .join(MACOS_LEGACY_PLIST_NAME);
        fs::create_dir_all(plist.parent().unwrap()).unwrap();
        fs::write(&plist, "<plist>legacy</plist>").unwrap();
        let data_root = home.join(".zymail");
        make_v2_db(&data_root.join("data").join("mail.db"));
        let before = counts(&data_root.join("data").join("mail.db"));

        let runner = Arc::new(FakeRunner::default());
        *runner.macos_loaded.lock().unwrap() = true;
        *runner.macos_bootout_failures.lock().unwrap() = 1;
        let ctrl = OsLegacyServiceController::with_runner_and_platform(
            home.clone(),
            runner.clone(),
            LegacyHostPlatform::Macos,
        );
        assert_eq!(
            ctrl.detect().unwrap().kind,
            LegacyServiceKind::MacosLaunchAgent
        );
        assert!(ctrl.detect().unwrap().active);

        let paths = LegacyTakeoverPaths::isolated(&data_root);
        let first =
            run_legacy_takeover(&ctrl, &paths, |_| TakeoverDecision::ConfirmStopAndTakeover)
                .unwrap_err();
        assert!(matches!(first, MigrationError::StopServiceFailed(_)));
        // A failed bootout leaves the plist and the loaded job detectable for retry.
        assert!(plist.is_file());
        assert!(ctrl.detect().is_some());
        assert!(ctrl.detect().unwrap().active);
        assert!(!data_root
            .join("data")
            .join(TAKEOVER_MARKER_FILE_NAME)
            .exists());

        let outcome =
            run_legacy_takeover(&ctrl, &paths, |_| TakeoverDecision::ConfirmStopAndTakeover)
                .unwrap();
        assert!(matches!(outcome, MigrationOutcome::TakenOverInPlace { .. }));
        assert!(!plist.exists(), "plist must leave LaunchAgents");
        let archive = data_root
            .join("data")
            .join(TAKEOVER_ARCHIVE_DIR_NAME)
            .join("launchd")
            .join(MACOS_LEGACY_PLIST_NAME);
        assert_eq!(
            fs::read_to_string(&archive).unwrap(),
            "<plist>legacy</plist>"
        );
        assert!(ctrl.detect().is_none());
        assert_eq!(counts(&data_root.join("data").join("mail.db")), before);

        let target = ctrl.macos_target();
        assert!(runner.has_call(
            "launchctl",
            &[
                "bootout",
                &format!("gui/{}", current_uid()),
                &plist.display().to_string()
            ]
        ));
        assert!(runner.has_call("launchctl", &["disable", &target]));
    }

    #[test]
    fn windows_task_xml_is_archived_and_task_is_ended_then_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let data_root = dir.path().join("data-root");
        make_v2_db(&data_root.join("data").join("mail.db"));
        let runner = Arc::new(FakeRunner::default());
        *runner.windows_task_present.lock().unwrap() = true;
        let ctrl = OsLegacyServiceController::with_runner_and_platform(
            home,
            runner.clone(),
            LegacyHostPlatform::Windows,
        );
        assert_eq!(
            ctrl.detect().unwrap().kind,
            LegacyServiceKind::WindowsScheduledTask
        );
        let paths = LegacyTakeoverPaths::isolated(&data_root);
        let outcome =
            run_legacy_takeover(&ctrl, &paths, |_| TakeoverDecision::ConfirmStopAndTakeover)
                .unwrap();
        assert!(matches!(
            outcome,
            MigrationOutcome::TakenOverInPlace {
                stopped_service: Some(LegacyServiceKind::WindowsScheduledTask),
                ..
            }
        ));
        assert!(ctrl.detect().is_none());
        let xml = data_root
            .join("data")
            .join(TAKEOVER_ARCHIVE_DIR_NAME)
            .join("windows")
            .join("Zy-Mail WebUI.xml");
        assert_eq!(
            fs::read_to_string(&xml).unwrap(),
            "<Task version=\"1.2\"><Actions>...</Actions></Task>"
        );
        let first_query = runner.position_of("schtasks.exe", "/Query").unwrap();
        let end = runner.position_of("schtasks.exe", "/End").unwrap();
        let delete = runner.position_of("schtasks.exe", "/Delete").unwrap();
        assert!(first_query < end && end < delete);
        assert!(runner.has_call(
            "schtasks.exe",
            &["/Delete", "/TN", WINDOWS_LEGACY_TASK_NAME, "/F"]
        ));
    }
}
