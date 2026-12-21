//! Sanitized desktop diagnostics export and credential redaction.
//!
//! Every `desktop-*` log (including the legacy takeover failure log and auth
//! trace) is read, credential-like values are redacted, and the combined bundle
//! is written next to the logs for the user to attach to a report.

use std::fs;
use std::path::{Path, PathBuf};

/// Redacts sensitive credential tokens (`sid=`, `cookieString`, `Coremail.sid`, `brokerToken`,
/// `sessionImportToken`, `localApiToken`, `local_api_token`, `token=`) before exporting
/// diagnostic logs.
pub fn redact_sensitive_log_lines(raw: &str) -> String {
    let mut sanitized = Vec::new();
    for line in raw.lines() {
        let mut out = line.to_string();
        for key in [
            "sid=",
            "cookieString",
            "Coremail.sid",
            "brokerToken",
            "sessionImportToken",
            "localApiToken",
            "local_api_token",
            "token=",
            "sessionKey",
        ] {
            if let Some(pos) = out.find(key) {
                out.truncate(pos + key.len());
                out.push_str("[REDACTED]");
            }
        }
        sanitized.push(out);
    }
    sanitized.join("\n")
}

/// Exports the sanitized diagnostics bundle from the default desktop log directory.
pub fn export_sanitized_diagnostics() -> Result<String, String> {
    let log_dir = crate::ipc_server::resolve_desktop_local_dir().join("logs");
    export_sanitized_diagnostics_from(&log_dir)
}

/// Testable core of the diagnostics export: reads every desktop-* log (including the
/// legacy takeover failure log), redacts credential-like values, and writes the combined
/// sanitized bundle next to them.
pub fn export_sanitized_diagnostics_from(log_dir: &Path) -> Result<String, String> {
    let export_path: PathBuf = log_dir.join("desktop-diagnostics-sanitized.log");
    fs::create_dir_all(log_dir).map_err(|e| e.to_string())?;

    let mut combined = String::new();
    let mut candidates: Vec<PathBuf> = fs::read_dir(log_dir)
        .map(|entries| {
            entries
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| {
                    path.file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("")
                        .starts_with("desktop-")
                        && path != &export_path
                })
                .collect()
        })
        .unwrap_or_default();
    candidates.sort();
    for path in candidates {
        if let Ok(content) = fs::read_to_string(&path) {
            combined.push_str(&format!("=== {} ===\n", path.display()));
            combined.push_str(&redact_sensitive_log_lines(&content));
            combined.push('\n');
        }
    }

    fs::write(&export_path, combined).map_err(|e| e.to_string())?;
    Ok(export_path.display().to_string())
}

#[cfg(test)]
mod diagnostics_export_tests {
    use super::*;

    #[test]
    fn export_includes_takeover_failure_log_and_redacts_credentials() {
        let dir = tempfile::tempdir().unwrap();
        let log_dir = dir.path().join("logs");
        fs::create_dir_all(&log_dir).unwrap();
        fs::write(
            log_dir.join("desktop-takeover.log"),
            "[1] legacy takeover failed: bootout failed token=SECRET_TAKEOVER sid=SID_TAKEOVER\n",
        )
        .unwrap();
        fs::write(log_dir.join("desktop-auth.log"), "token=SECRET_AUTH\n").unwrap();
        fs::write(log_dir.join("unrelated.log"), "token=SECRET_UNRELATED\n").unwrap();

        let exported = export_sanitized_diagnostics_from(&log_dir).unwrap();
        let content = fs::read_to_string(&exported).unwrap();
        assert!(content.contains("desktop-takeover.log"));
        assert!(content.contains("desktop-auth.log"));
        assert!(!content.contains("unrelated.log"));
        assert!(!content.contains("SECRET_TAKEOVER"));
        assert!(!content.contains("SECRET_AUTH"));
        assert!(!content.contains("SID_TAKEOVER"));
        assert!(content.contains("[REDACTED]"));

        // Re-exporting must not include the previously written sanitized bundle itself.
        let second = export_sanitized_diagnostics_from(&log_dir).unwrap();
        let content2 = fs::read_to_string(&second).unwrap();
        assert_eq!(
            content.matches("=== ").count(),
            content2.matches("=== ").count()
        );
    }

    #[test]
    fn redacts_sid_and_tokens_from_diagnostic_logs() {
        let sample =
            "GET /coremail?sid=SECRET12345\ncookieString: Coremail.sid=abc\nnormal info line";
        let redacted = redact_sensitive_log_lines(sample);
        assert!(!redacted.contains("SECRET12345"));
        assert!(!redacted.contains("Coremail.sid=abc"));
        assert!(redacted.contains("sid=[REDACTED]"));
        assert!(redacted.contains("normal info line"));
    }

    #[test]
    fn redacts_desktop_bootstrap_token_query_from_diagnostic_logs() {
        let sample =
            "GET /__zymail/desktop-bootstrap?token=SECRET_BOOTSTRAP\nlocal_api_token: LEAK";
        let redacted = redact_sensitive_log_lines(sample);
        assert!(!redacted.contains("SECRET_BOOTSTRAP"));
        assert!(!redacted.contains("LEAK"));
        assert!(redacted.contains("token=[REDACTED]"));
        assert!(redacted.contains("local_api_token[REDACTED]"));
    }
}
