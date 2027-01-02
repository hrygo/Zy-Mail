//! Sanitized desktop diagnostics export and credential redaction.
//!
//! Every `desktop-*` log (including the legacy takeover failure log and auth
//! trace) is read, credential-like values are redacted, and the combined bundle
//! is written next to the logs for the user to attach to a report.

use std::fs;
use std::path::{Path, PathBuf};

/// Sensitive credential, header, cookie, and message payload keys truncated to `[REDACTED]`.
pub const SENSITIVE_KEYS: &[&str] = &[
    "sid=",
    "cookieString",
    "Coremail.sid",
    "brokerToken",
    "sessionImportToken",
    "localApiToken",
    "local_api_token",
    "token=",
    "sessionKey",
    "ZYMAIL_LOCAL_API_TOKEN",
    "ZYMAIL_SESSION_IMPORT_TOKEN",
    "x-coremail-local-token",
    "zymail_desktop_token",
    "zymail_local_session",
    "user_prompt",
    "assistant_markdown",
    "text_body",
    "html_body",
];

fn is_home_path_boundary(next: Option<char>) -> bool {
    match next {
        None => true,
        Some(ch) => {
            ch == '/'
                || ch == '\\'
                || ch.is_whitespace()
                || matches!(
                    ch,
                    '"' | '\'' | ')' | ']' | '}' | ',' | ':' | ';' | '='
                )
        }
    }
}

fn replace_home_variant(input: &str, variant: &str) -> String {
    if variant.is_empty() || !input.contains(variant) {
        return input.to_string();
    }
    let mut result = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = rest.find(variant) {
        result.push_str(&rest[..pos]);
        let after = &rest[pos + variant.len()..];
        let next_char = after.chars().next();
        if is_home_path_boundary(next_char) {
            result.push('~');
        } else {
            result.push_str(variant);
        }
        rest = after;
    }
    result.push_str(rest);
    result
}

/// Replaces occurrences of `home_dir` (POSIX, Windows backslash, forward-slash, and
/// JSON-escaped backslash forms) with `~` when aligned on a path/token boundary.
pub fn redact_home_dir_paths(raw: &str, home_dir: Option<&Path>) -> String {
    let Some(home) = home_dir else {
        return raw.to_string();
    };
    let native = home
        .to_string_lossy()
        .trim_end_matches(['/', '\\'])
        .to_string();
    if native.is_empty()
        || native == "/"
        || native == "\\"
        || (native.len() == 2 && native.ends_with(':'))
    {
        return raw.to_string();
    }

    let mut variants = Vec::with_capacity(3);
    if native.contains('\\') {
        // Replace JSON-escaped backslash form before single-backslash form.
        variants.push(native.replace('\\', "\\\\"));
        variants.push(native.clone());
        variants.push(native.replace('\\', "/"));
    } else {
        variants.push(native);
    }

    let mut out = raw.to_string();
    for variant in &variants {
        out = replace_home_variant(&out, variant);
    }
    out
}

/// Redacts sensitive credential/payload keys and user home directory paths with an
/// explicit `home_dir` for deterministic cross-platform testing.
pub fn redact_sensitive_log_lines_with_home(raw: &str, home_dir: Option<&Path>) -> String {
    let mut sanitized = Vec::new();
    for line in raw.lines() {
        let mut out = line.to_string();
        for key in SENSITIVE_KEYS {
            if let Some(pos) = out.find(key) {
                out.truncate(pos + key.len());
                out.push_str("[REDACTED]");
            }
        }
        sanitized.push(redact_home_dir_paths(&out, home_dir));
    }
    sanitized.join("\n")
}

/// Redacts sensitive credential/payload tokens and user home paths before exporting
/// diagnostic logs.
pub fn redact_sensitive_log_lines(raw: &str) -> String {
    let home = crate::cli_installer::home_directory();
    redact_sensitive_log_lines_with_home(raw, home.as_deref())
}

/// Exports the sanitized diagnostics bundle from the default desktop log directory.
pub fn export_sanitized_diagnostics() -> Result<String, String> {
    let log_dir = crate::ipc_server::resolve_desktop_local_dir().join("logs");
    export_sanitized_diagnostics_from(&log_dir)
}

/// Testable core of the diagnostics export: reads every desktop-* log (including the
/// legacy takeover failure log), redacts home directory paths from both section headers
/// and body lines plus credential/payload keys, and writes the combined sanitized bundle.
pub fn export_sanitized_diagnostics_from_with_home(
    log_dir: &Path,
    home_dir: Option<&Path>,
) -> Result<String, String> {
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
            let redacted_header_path = redact_home_dir_paths(&path.display().to_string(), home_dir);
            combined.push_str(&format!("=== {} ===\n", redacted_header_path));
            combined.push_str(&redact_sensitive_log_lines_with_home(&content, home_dir));
            combined.push('\n');
        }
    }

    fs::write(&export_path, combined).map_err(|e| e.to_string())?;
    Ok(export_path.display().to_string())
}

/// Exports sanitized diagnostics using the active process home directory.
pub fn export_sanitized_diagnostics_from(log_dir: &Path) -> Result<String, String> {
    let home = crate::cli_installer::home_directory();
    export_sanitized_diagnostics_from_with_home(log_dir, home.as_deref())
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

    #[test]
    fn redacts_all_nine_new_agent_and_payload_sensitive_keys() {
        let cases = [
            ("ZYMAIL_LOCAL_API_TOKEN=S1", "S1"),
            ("ZYMAIL_SESSION_IMPORT_TOKEN=S2", "S2"),
            ("x-coremail-local-token: S3", "S3"),
            ("zymail_desktop_token=S4", "S4"),
            ("zymail_local_session=S5", "S5"),
            ("{\"user_prompt\":\"S6\"}", "S6"),
            ("{\"assistant_markdown\":\"S7\"}", "S7"),
            ("{\"text_body\":\"S8\"}", "S8"),
            ("{\"html_body\":\"<p>S9</p>\"}", "S9"),
        ];
        for (line, secret) in cases {
            let redacted = redact_sensitive_log_lines_with_home(line, None);
            assert!(!redacted.contains(secret), "secret leaked in {redacted}");
            assert!(redacted.contains("[REDACTED]"), "missing marker in {redacted}");
        }
    }

    #[test]
    fn redacts_home_dir_paths_across_posix_and_windows_variants_on_boundaries() {
        let posix_home = Path::new("/Users/alice");
        let posix_input = "open /Users/alice/.zymail/data/mail.db and keep /Users/alice2/file";
        let posix_out = redact_home_dir_paths(posix_input, Some(posix_home));
        assert_eq!(posix_out, "open ~/.zymail/data/mail.db and keep /Users/alice2/file");

        let win_home = Path::new(r"C:\Users\alice");
        assert_eq!(
            redact_home_dir_paths(r"bin=C:\Users\alice\AppData\Local\Zy-Mail", Some(win_home)),
            r"bin=~\AppData\Local\Zy-Mail"
        );
        assert_eq!(
            redact_home_dir_paths("url=C:/Users/alice/.zymail/logs", Some(win_home)),
            "url=~/.zymail/logs"
        );
        assert_eq!(
            redact_home_dir_paths(r#"{"cwd":"C:\\Users\\alice\\work"}"#, Some(win_home)),
            r#"{"cwd":"~\\work"}"#
        );
        assert_eq!(
            redact_home_dir_paths(r"keep C:\Users\alice2\other", Some(win_home)),
            r"keep C:\Users\alice2\other"
        );
    }

    #[test]
    fn export_redacts_home_dir_from_both_section_headers_and_body_lines() {
        let dir = tempfile::tempdir().unwrap();
        let fake_home = dir.path().join("users").join("alice");
        let log_dir = fake_home.join(".zymail").join("logs");
        fs::create_dir_all(&log_dir).unwrap();
        fs::write(
            log_dir.join("desktop-agent.log"),
            format!(
                "spawn {}/.local/bin/zy-mail\nZYMAIL_LOCAL_API_TOKEN=TOK123\nuser_prompt: PRIVATE_PROMPT\n",
                fake_home.display()
            ),
        )
        .unwrap();

        let exported = export_sanitized_diagnostics_from_with_home(&log_dir, Some(&fake_home)).unwrap();
        let content = fs::read_to_string(&exported).unwrap();
        let raw_home = fake_home.display().to_string();

        assert!(content.contains("=== ~/.zymail/logs/desktop-agent.log ===") || content.contains("desktop-agent.log ==="));
        assert!(content.contains("=== ~"));
        assert!(!content.contains(&raw_home), "raw home leaked: {content}");
        assert!(!content.contains("TOK123"));
        assert!(!content.contains("PRIVATE_PROMPT"));
        assert!(content.contains("spawn ~/.local/bin/zy-mail"));
    }
}
