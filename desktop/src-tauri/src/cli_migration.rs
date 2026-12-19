//! Legacy 1.29.0 CLI service detection, confirmation state machine, and read-only SQLite
//! schema verification for zero-copy in-place takeover (Decision D5).
//!
//! Guarantees:
//! - Never copies or deletes the user's ~12 GB local mail directory.
//! - Only stops legacy LaunchAgent (`~/Library/LaunchAgents/com.zymail.webui.plist`) or
//!   Windows Scheduled Task (`Zy-Mail WebUI`) after explicit user confirmation.
//! - Runs read-only SQLite inspection (`SQLITE_OPEN_READ_ONLY`) before takeover.

use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use thiserror::Error;

pub const MACOS_LEGACY_PLIST_NAME: &str = "com.zymail.webui.plist";
pub const MACOS_LEGACY_LAUNCH_AGENT_LABEL: &str = "com.zymail.webui";
pub const WINDOWS_LEGACY_TASK_NAME: &str = "Zy-Mail WebUI";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LegacyServiceKind {
    MacosLaunchAgent,
    WindowsScheduledTask,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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
        stopped_service: LegacyServiceKind,
    },
}

#[derive(Debug, Error)]
pub enum MigrationError {
    #[error("Failed to stop legacy service: {0}")]
    StopServiceFailed(String),
    #[error("Read-only SQLite schema check failed: {0}")]
    SchemaCheckFailed(String),
}

pub trait LegacyServiceController {
    fn detect(&self) -> Option<LegacyServiceDetection>;
    fn stop_and_disable(&self, service: &LegacyServiceDetection) -> Result<(), MigrationError>;
}

pub struct OsLegacyServiceController {
    home_dir: PathBuf,
}

impl OsLegacyServiceController {
    pub fn new(home_dir: PathBuf) -> Self {
        Self { home_dir }
    }

    pub fn macos_plist_path(&self) -> PathBuf {
        self.home_dir
            .join("Library")
            .join("LaunchAgents")
            .join(MACOS_LEGACY_PLIST_NAME)
    }
}

impl LegacyServiceController for OsLegacyServiceController {
    fn detect(&self) -> Option<LegacyServiceDetection> {
        #[cfg(target_os = "macos")]
        {
            let plist = self.macos_plist_path();
            // `stop_and_disable` unloads and disables the LaunchAgent but leaves
            // the plist in place as a reversible record. Only an actually loaded
            // service needs the takeover prompt on the next launch.
            let loaded = std::process::Command::new("launchctl")
                .args(["list", MACOS_LEGACY_LAUNCH_AGENT_LABEL])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .map(|status| status.success())
                .unwrap_or(false);
            if plist.exists() && loaded {
                return Some(LegacyServiceDetection {
                    kind: LegacyServiceKind::MacosLaunchAgent,
                    descriptor: plist.display().to_string(),
                    active: true,
                });
            }
        }
        #[cfg(target_os = "windows")]
        {
            let output = std::process::Command::new("schtasks.exe")
                .args(["/Query", "/TN", WINDOWS_LEGACY_TASK_NAME])
                .output();
            if let Ok(out) = output {
                if out.status.success() {
                    return Some(LegacyServiceDetection {
                        kind: LegacyServiceKind::WindowsScheduledTask,
                        descriptor: WINDOWS_LEGACY_TASK_NAME.to_string(),
                        active: true,
                    });
                }
            }
        }
        None
    }

    fn stop_and_disable(&self, service: &LegacyServiceDetection) -> Result<(), MigrationError> {
        match service.kind {
            LegacyServiceKind::MacosLaunchAgent => {
                #[cfg(target_os = "macos")]
                {
                    let status = std::process::Command::new("launchctl")
                        .args(["unload", "-w", &service.descriptor])
                        .status()
                        .map_err(|e| MigrationError::StopServiceFailed(e.to_string()))?;
                    if !status.success() {
                        return Err(MigrationError::StopServiceFailed(format!(
                            "launchctl unload exited with {}",
                            status
                        )));
                    }
                    Ok(())
                }
                #[cfg(not(target_os = "macos"))]
                {
                    Err(MigrationError::StopServiceFailed(
                        "LaunchAgent only supported on macOS".into(),
                    ))
                }
            }
            LegacyServiceKind::WindowsScheduledTask => {
                #[cfg(target_os = "windows")]
                {
                    let _ = std::process::Command::new("schtasks.exe")
                        .args(["/End", "/TN", &service.descriptor])
                        .status();
                    let status = std::process::Command::new("schtasks.exe")
                        .args(["/Change", "/TN", &service.descriptor, "/DISABLE"])
                        .status()
                        .map_err(|e| MigrationError::StopServiceFailed(e.to_string()))?;
                    if !status.success() {
                        return Err(MigrationError::StopServiceFailed(format!(
                            "schtasks /DISABLE exited with {}",
                            status
                        )));
                    }
                    Ok(())
                }
                #[cfg(not(target_os = "windows"))]
                {
                    Err(MigrationError::StopServiceFailed(
                        "Scheduled Task only supported on Windows".into(),
                    ))
                }
            }
        }
    }
}

/// Performs a strictly read-only SQLite schema check on an existing mail database.
/// Returns `Ok(0)` if the database file does not yet exist (fresh install).
pub fn inspect_sqlite_schema_readonly(db_path: &Path) -> Result<i64, MigrationError> {
    if !db_path.exists() {
        return Ok(0);
    }
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| MigrationError::SchemaCheckFailed(e.to_string()))?;

    let integrity: String = conn
        .query_row("PRAGMA quick_check(1)", [], |row| row.get(0))
        .map_err(|e| MigrationError::SchemaCheckFailed(e.to_string()))?;
    if integrity.to_lowercase() != "ok" {
        return Err(MigrationError::SchemaCheckFailed(format!(
            "SQLite quick_check failed: {}",
            integrity
        )));
    }

    let user_version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap_or(0);
    Ok(user_version)
}

/// Runs the D5 takeover state machine:
/// 1. Detect legacy service. If none, return `NoLegacyService`.
/// 2. Require explicit `decision` (`ConfirmStopAndTakeover` or `CancelAndExit`).
/// 3. Verify SQLite schema read-only before stopping the legacy service.
/// 4. Stop/disable legacy service and reuse data directory in place (zero copy).
pub fn run_legacy_takeover<F>(
    controller: &dyn LegacyServiceController,
    db_path: &Path,
    prompt_user: F,
) -> Result<MigrationOutcome, MigrationError>
where
    F: FnOnce(&LegacyServiceDetection) -> TakeoverDecision,
{
    let Some(detected) = controller.detect() else {
        return Ok(MigrationOutcome::NoLegacyService);
    };

    if prompt_user(&detected) == TakeoverDecision::CancelAndExit {
        return Ok(MigrationOutcome::CancelledByUser);
    }

    let schema_version = inspect_sqlite_schema_readonly(db_path)?;
    controller.stop_and_disable(&detected)?;

    Ok(MigrationOutcome::TakenOverInPlace {
        schema_version,
        stopped_service: detected.kind,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    struct MockController {
        service: Option<LegacyServiceDetection>,
        stopped: Cell<bool>,
    }

    impl LegacyServiceController for MockController {
        fn detect(&self) -> Option<LegacyServiceDetection> {
            self.service.clone()
        }
        fn stop_and_disable(&self, _service: &LegacyServiceDetection) -> Result<(), MigrationError> {
            self.stopped.set(true);
            Ok(())
        }
    }

    #[test]
    fn cancel_decision_leaves_legacy_service_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("mail.db");
        let ctrl = MockController {
            service: Some(LegacyServiceDetection {
                kind: LegacyServiceKind::MacosLaunchAgent,
                descriptor: "/Users/test/Library/LaunchAgents/com.zymail.webui.plist".into(),
                active: true,
            }),
            stopped: Cell::new(false),
        };
        let outcome = run_legacy_takeover(&ctrl, &db, |_| TakeoverDecision::CancelAndExit).unwrap();
        assert_eq!(outcome, MigrationOutcome::CancelledByUser);
        assert!(!ctrl.stopped.get());
    }

    #[test]
    fn confirm_decision_validates_sqlite_readonly_and_stops_legacy_service() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("mail.db");
        {
            let conn = Connection::open(&db).unwrap();
            conn.execute_batch("PRAGMA user_version = 14; CREATE TABLE emails (id INTEGER PRIMARY KEY);")
                .unwrap();
        }
        let ctrl = MockController {
            service: Some(LegacyServiceDetection {
                kind: LegacyServiceKind::WindowsScheduledTask,
                descriptor: WINDOWS_LEGACY_TASK_NAME.into(),
                active: true,
            }),
            stopped: Cell::new(false),
        };
        let outcome =
            run_legacy_takeover(&ctrl, &db, |_| TakeoverDecision::ConfirmStopAndTakeover).unwrap();
        assert_eq!(
            outcome,
            MigrationOutcome::TakenOverInPlace {
                schema_version: 14,
                stopped_service: LegacyServiceKind::WindowsScheduledTask,
            }
        );
        assert!(ctrl.stopped.get());
    }
}
