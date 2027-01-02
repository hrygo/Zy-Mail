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
    "x-coremail-session-import-token",
    "zymail_desktop_token",
    "zymail_local_session",
    "authorization",
    "set-cookie",
    "cookie",
    "openai_api_key",
    "anthropic_api_key",
    "user_prompt",
    "userPrompt",
    "assistant_markdown",
    "assistantMarkdown",
    "text_body",
    "html_body",
    "\"token\":",
    "token:",
];

const MULTILINE_PAYLOAD_KEYS: &[&str] = &[
    "user_prompt",
    "userPrompt",
    "assistant_markdown",
    "assistantMarkdown",
    "text_body",
    "html_body",
];

fn is_home_path_boundary(next: Option<char>, rest_after_variant: &str) -> bool {
    if rest_after_variant.len() >= 3 {
        let prefix = &rest_after_variant[..3];
        if prefix.eq_ignore_ascii_case("%2f") || prefix.eq_ignore_ascii_case("%5c") {
            return true;
        }
    }
    match next {
        None => true,
        Some(ch) => {
            ch == '/'
                || ch == '\\'
                || ch.is_whitespace()
                || matches!(
                    ch,
                    '"' | '\'' | ')' | ']' | '}' | ',' | ':' | ';' | '=' | '?' | '#' | '&'
                )
        }
    }
}

fn is_windows_drive_path(path_str: &str) -> bool {
    let stripped = path_str.strip_prefix(r"\\?\").unwrap_or(path_str);
    let bytes = stripped.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn replace_home_variant(input: &str, variant: &str, case_insensitive: bool) -> String {
    if variant.is_empty() {
        return input.to_string();
    }
    if !case_insensitive {
        if !input.contains(variant) {
            return input.to_string();
        }
        let mut result = String::with_capacity(input.len());
        let mut rest = input;
        while let Some(pos) = rest.find(variant) {
            result.push_str(&rest[..pos]);
            let after = &rest[pos + variant.len()..];
            if is_home_path_boundary(after.chars().next(), after) {
                result.push('~');
            } else {
                result.push_str(&rest[pos..pos + variant.len()]);
            }
            rest = after;
        }
        result.push_str(rest);
        return result;
    }

    // ASCII case-insensitive match: `to_ascii_lowercase` preserves exact byte
    // length and UTF-8 char boundaries for every valid UTF-8 string.
    let lower_input = input.to_ascii_lowercase();
    let lower_variant = variant.to_ascii_lowercase();
    if !lower_input.contains(&lower_variant) {
        return input.to_string();
    }
    let mut result = String::with_capacity(input.len());
    let mut offset = 0usize;
    while let Some(rel_pos) = lower_input[offset..].find(&lower_variant) {
        let pos = offset + rel_pos;
        let end = pos + variant.len();
        result.push_str(&input[offset..pos]);
        let after = &input[end..];
        if is_home_path_boundary(after.chars().next(), after) {
            result.push('~');
        } else {
            result.push_str(&input[pos..end]);
        }
        offset = end;
    }
    result.push_str(&input[offset..]);
    result
}

fn push_home_variants_for_root(native: &str, out: &mut Vec<(String, bool)>) {
    let trimmed = native.trim_end_matches(['/', '\\']);
    if trimmed.is_empty()
        || trimmed == "/"
        || trimmed == "\\"
        || (trimmed.len() == 2 && trimmed.ends_with(':'))
    {
        return;
    }

    let case_insensitive = is_windows_drive_path(trimmed) || trimmed.contains('\\');
    let mut add = |candidate: String, ci: bool| {
        if !candidate.is_empty() && !out.iter().any(|(v, c)| v == &candidate && *c == ci) {
            out.push((candidate, ci));
        }
    };

    if trimmed.contains('\\') {
        // Double JSON-escaped (`\\\\`), single JSON-escaped (`\\`), native (`\`),
        // and forward-slash (`/`) forms.
        add(trimmed.replace('\\', "\\\\\\\\"), case_insensitive);
        add(trimmed.replace('\\', "\\\\"), case_insensitive);
        add(trimmed.to_string(), case_insensitive);
        let fwd = trimmed.replace('\\', "/");
        add(fwd.clone(), case_insensitive);
        if fwd.contains(' ') {
            add(fwd.replace(' ', "%20"), case_insensitive);
        }
        // Full slash/space percent-encoded forms.
        let pct_fwd = fwd.replace('/', "%2F").replace(' ', "%20");
        add(pct_fwd.replace(':', "%3A"), case_insensitive);
        add(pct_fwd, case_insensitive);
        let pct_back = trimmed.replace('\\', "%5C").replace(' ', "%20");
        add(pct_back.replace(':', "%3A"), case_insensitive);
        add(pct_back, case_insensitive);
    } else {
        add(trimmed.to_string(), case_insensitive);
        if trimmed.contains(' ') {
            add(trimmed.replace(' ', "%20"), case_insensitive);
        }
        let pct_upper = trimmed.replace('/', "%2F").replace(' ', "%20");
        let pct_lower = trimmed.replace('/', "%2f").replace(' ', "%20");
        add(pct_upper, case_insensitive);
        add(pct_lower, case_insensitive);
    }
}

/// Replaces occurrences of `home_dir` (including canonicalized, Windows
/// backslash/forward-slash/case-insensitive, JSON-escaped `\\`/`\\\\`, and
/// URL-encoded forms) with `~` when aligned on a path/token boundary.
pub fn redact_home_dir_paths(raw: &str, home_dir: Option<&Path>) -> String {
    let Some(home) = home_dir else {
        return raw.to_string();
    };

    let mut variants: Vec<(String, bool)> = Vec::new();
    let native = home.to_string_lossy().to_string();
    push_home_variants_for_root(&native, &mut variants);

    if let Ok(canon) = fs::canonicalize(home) {
        let canon_str = canon.to_string_lossy().to_string();
        if canon_str != native {
            push_home_variants_for_root(&canon_str, &mut variants);
            if let Some(stripped) = canon_str.strip_prefix(r"\\?\") {
                push_home_variants_for_root(stripped, &mut variants);
            }
        }
    }

    if variants.is_empty() {
        return raw.to_string();
    }

    // Apply longest variants first so `\\\\` beats `\\` beats `\`, and
    // `%2F`/`%20` or `/private/var/...` beat shorter prefixes.
    variants.sort_by_key(|a| std::cmp::Reverse(a.0.len()));

    let mut out = raw.to_string();
    for (variant, case_insensitive) in &variants {
        out = replace_home_variant(&out, variant, *case_insensitive);
    }
    out
}

fn find_earliest_sensitive_key(line: &str) -> Option<(usize, usize)> {
    let lower = line.to_ascii_lowercase();
    let mut best: Option<(usize, usize)> = None;
    for key in SENSITIVE_KEYS {
        let lower_key = key.to_ascii_lowercase();
        if let Some(pos) = lower.find(&lower_key) {
            let candidate = (pos, key.len());
            best = match best {
                None => Some(candidate),
                Some((best_pos, best_len)) => {
                    if pos < best_pos || (pos == best_pos && key.len() > best_len) {
                        Some(candidate)
                    } else {
                        Some((best_pos, best_len))
                    }
                }
            };
        }
    }
    best
}

fn line_matches_multiline_payload_key(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    MULTILINE_PAYLOAD_KEYS
        .iter()
        .any(|key| lower.contains(&key.to_ascii_lowercase()))
}

fn is_multiline_payload_boundary(line: &str) -> bool {
    let trimmed = line.trim_start();
    if trimmed.is_empty() {
        return true;
    }
    if trimmed.starts_with("=== ")
        || trimmed.starts_with("{\"")
        || trimmed.starts_with("[20")
        || trimmed.starts_with("202")
    {
        return true;
    }
    if let Some(rest) = trimmed.strip_prefix('[') {
        if let Some(close) = rest.find(']') {
            let inside = &rest[..close];
            if !inside.is_empty()
                && inside.bytes().all(|b| {
                    b.is_ascii_digit()
                        || matches!(b, b'-' | b':' | b'T' | b'Z' | b'.' | b'+' | b' ')
                })
            {
                return true;
            }
        }
    }
    false
}

/// Redacts sensitive credential/payload keys and user home directory paths with an
/// explicit `home_dir` for deterministic cross-platform testing.
pub fn redact_sensitive_log_lines_with_home(raw: &str, home_dir: Option<&Path>) -> String {
    let mut sanitized = Vec::new();
    let mut in_multiline_payload = false;

    for line in raw.lines() {
        if in_multiline_payload {
            if is_multiline_payload_boundary(line) {
                in_multiline_payload = false;
            } else {
                sanitized.push("[REDACTED]".to_string());
                continue;
            }
        }

        let mut out = line.to_string();
        let multiline_hit = line_matches_multiline_payload_key(&out);
        if let Some((pos, len)) = find_earliest_sensitive_key(&out) {
            out.truncate(pos + len);
            out.push_str("[REDACTED]");
        }
        if multiline_hit {
            let trimmed = line.trim();
            let closed_single_line_json =
                trimmed.starts_with('{') && (trimmed.ends_with('}') || trimmed.ends_with("},"));
            if !closed_single_line_json {
                in_multiline_payload = true;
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

    #[test]
    fn redacts_case_insensitive_headers_api_keys_and_camel_case_payload_keys() {
        let cases = [
            ("X-Coremail-Local-Token: SECRET_HDR_1", "SECRET_HDR_1"),
            (
                "X-Coremail-Session-Import-Token: SECRET_HDR_2",
                "SECRET_HDR_2",
            ),
            ("Authorization: Bearer sk-live-SECRET_HDR_3", "SECRET_HDR_3"),
            ("Cookie: Coremail.sid=SECRET_COOKIE", "SECRET_COOKIE"),
            ("Set-Cookie: session=SECRET_SET_COOKIE", "SECRET_SET_COOKIE"),
            ("OPENAI_API_KEY=sk-SECRET_OAI", "SECRET_OAI"),
            ("ANTHROPIC_API_KEY=sk-ant-SECRET_ANT", "SECRET_ANT"),
            ("{\"userPrompt\":\"SECRET_CAMEL_PROMPT\"}", "SECRET_CAMEL_PROMPT"),
            (
                "{\"assistantMarkdown\":\"SECRET_CAMEL_MD\"}",
                "SECRET_CAMEL_MD",
            ),
            ("{\"token\":\"SECRET_JSON_TOKEN\"}", "SECRET_JSON_TOKEN"),
            ("token: SECRET_YAML_TOKEN", "SECRET_YAML_TOKEN"),
            ("日志中文 X-Coremail-Local-Token: SECRET_UTF8", "SECRET_UTF8"),
        ];
        for (line, secret) in cases {
            let redacted = redact_sensitive_log_lines_with_home(line, None);
            assert!(
                !redacted.contains(secret),
                "secret {secret} leaked in {redacted}"
            );
            assert!(
                redacted.contains("[REDACTED]"),
                "missing marker in {redacted}"
            );
        }
    }

    #[test]
    fn redacts_multiline_sensitive_payload_blocks_until_boundary() {
        let sample = [
            "[2027-01-02T08:00:00Z] start",
            "text_body: Line 1 CONFIDENTIAL_BODY_1",
            "Line 2 CONFIDENTIAL_BODY_2",
            "Line 3 CONFIDENTIAL_BODY_3",
            "[2027-01-02T08:00:01Z] safe after timestamp",
            "userPrompt: CONFIDENTIAL_PROMPT_1",
            "CONFIDENTIAL_PROMPT_2",
            "",
            "safe after blank line",
            "{\"assistantMarkdown\":\"MULTILINE_MD_1",
            "MULTILINE_MD_2\"}",
            "{\"event\":\"safe_json_boundary\"}",
        ]
        .join("\n");

        let redacted = redact_sensitive_log_lines_with_home(&sample, None);
        for leaked in [
            "CONFIDENTIAL_BODY_1",
            "CONFIDENTIAL_BODY_2",
            "CONFIDENTIAL_BODY_3",
            "CONFIDENTIAL_PROMPT_1",
            "CONFIDENTIAL_PROMPT_2",
            "MULTILINE_MD_1",
            "MULTILINE_MD_2",
        ] {
            assert!(!redacted.contains(leaked), "{leaked} leaked in:\n{redacted}");
        }
        assert!(redacted.contains("[2027-01-02T08:00:00Z] start"));
        assert!(redacted.contains("[2027-01-02T08:00:01Z] safe after timestamp"));
        assert!(redacted.contains("safe after blank line"));
        assert!(redacted.contains("{\"event\":\"safe_json_boundary\"}"));
    }

    #[test]
    fn redacts_windows_case_insensitive_double_escaped_url_encoded_and_query_boundaries() {
        let win_home = Path::new(r"C:\Users\Alice");
        assert_eq!(
            redact_home_dir_paths(r"path=c:\users\alice\AppData\Local", Some(win_home)),
            r"path=~\AppData\Local"
        );
        assert_eq!(
            redact_home_dir_paths(r#"{"p":"C:\\\\Users\\\\Alice\\\\work"}"#, Some(win_home)),
            r#"{"p":"~\\\\work"}"#
        );

        let spaced_win_home = Path::new(r"C:\Users\John Doe");
        assert_eq!(
            redact_home_dir_paths(
                "open file:///C:/Users/John%20Doe/.zymail/logs?a=1",
                Some(spaced_win_home)
            ),
            "open file:///~/.zymail/logs?a=1"
        );
        assert_eq!(
            redact_home_dir_paths(
                "open file:///c:/users/john%20doe?foo=1",
                Some(spaced_win_home)
            ),
            "open file:///~?foo=1"
        );

        let posix_home = Path::new("/Users/alice");
        assert_eq!(
            redact_home_dir_paths(
                "q=https://127.0.0.1/?dir=/Users/alice&k=1 ref=/Users/alice#top enc=%2FUsers%2Falice%2F.zymail",
                Some(posix_home)
            ),
            "q=https://127.0.0.1/?dir=~&k=1 ref=~#top enc=~%2F.zymail"
        );
        assert_eq!(
            redact_home_dir_paths("keep=%2FUsers%2Falice2%2Ffile", Some(posix_home)),
            "keep=%2FUsers%2Falice2%2Ffile"
        );
    }
}
