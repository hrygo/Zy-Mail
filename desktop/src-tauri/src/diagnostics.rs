//! Sanitized desktop diagnostics export and credential redaction.
//!
//! Every `desktop-*` log (including the legacy takeover failure log and auth
//! trace) is read, credential-like values are redacted, and the combined bundle
//! is written next to the logs for the user to attach to a report.

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

const MAX_DIAGNOSTIC_FILE_BYTES: u64 = 4 * 1024 * 1024;
const MAX_DIAGNOSTIC_BUNDLE_BYTES: usize = 16 * 1024 * 1024;

/// Sensitive credential, header, cookie, and message payload keys truncated to `[REDACTED]`.
pub const SENSITIVE_KEYS: &[&str] = &[
    "sid=",
    "\"sid\":",
    "cookieString",
    "Coremail.sid",
    "brokerToken",
    "broker_token",
    "controlToken",
    "control_token",
    "sessionImportToken",
    "session_import_token",
    "localApiToken",
    "local_api_token",
    "token=",
    "sessionKey",
    "session_key",
    "ZYMAIL_LOCAL_API_TOKEN",
    "ZYMAIL_SESSION_IMPORT_TOKEN",
    "x-coremail-local-token",
    "x-coremail-control-token",
    "x-coremail-auth-broker-token",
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
    "token\":",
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
    if let Some(prefix) = rest_after_variant.as_bytes().get(..3) {
        if prefix.eq_ignore_ascii_case(b"%2f") || prefix.eq_ignore_ascii_case(b"%5c") {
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
    if let Some(stripped) = native.strip_prefix(r"\\?\") {
        push_home_variants_for_root(stripped, &mut variants);
    }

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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MultilineRedactionState {
    None,
    Pem,
    Json {
        brace_depth: isize,
        bracket_depth: isize,
        in_string: bool,
    },
    Payload,
}

fn scan_delimited_key_matches(
    lower: &str,
    needle: &str,
    require_left_boundary: bool,
    colon_label: &'static str,
    eq_label: &'static str,
    matches: &mut Vec<(usize, usize, &'static str)>,
) {
    let bytes = lower.as_bytes();
    let mut offset = 0usize;
    while let Some(rel) = lower[offset..].find(needle) {
        let pos = offset + rel;
        let left_ok = !require_left_boundary
            || pos == 0
            || !(bytes[pos - 1].is_ascii_alphanumeric() || bytes[pos - 1] == b'_');
        if left_ok {
            let mut cursor = pos + needle.len();
            if bytes.get(cursor) == Some(&b'\\')
                && matches!(bytes.get(cursor + 1), Some(b'"' | b'\''))
            {
                cursor += 2;
            } else if matches!(bytes.get(cursor), Some(b'"' | b'\'')) {
                cursor += 1;
            }
            while let Some(&ws) = bytes.get(cursor) {
                if ws == b' ' || ws == b'\t' {
                    cursor += 1;
                } else {
                    break;
                }
            }
            match bytes.get(cursor) {
                Some(b':') => matches.push((pos, (cursor + 1) - pos, colon_label)),
                Some(b'=') => matches.push((pos, (cursor + 1) - pos, eq_label)),
                _ => {}
            }
        }
        offset = pos + needle.len();
    }
}

fn collect_sensitive_key_matches(line: &str) -> Vec<(usize, usize, &'static str)> {
    let lower = line.to_ascii_lowercase();
    let mut matches = Vec::new();
    for &key in SENSITIVE_KEYS {
        if key == "sid=" {
            continue;
        }
        let lower_key = key.to_ascii_lowercase();
        let mut offset = 0usize;
        while let Some(rel) = lower[offset..].find(&lower_key) {
            let pos = offset + rel;
            matches.push((pos, key.len(), key));
            offset = pos + lower_key.len();
        }
    }
    scan_delimited_key_matches(&lower, "sid", true, "sid:", "sid=", &mut matches);
    scan_delimited_key_matches(&lower, "token", false, "token:", "token=", &mut matches);
    matches
}

fn find_pem_begin(line: &str) -> Option<usize> {
    line.to_ascii_uppercase().find("-----BEGIN ")
}

fn find_last_pem_begin(line: &str) -> Option<usize> {
    line.to_ascii_uppercase().rfind("-----BEGIN ")
}

fn find_pem_end_offset(line: &str) -> Option<usize> {
    let upper = line.to_ascii_uppercase();
    let start = upper.find("-----END ")?;
    let label_start = start + "-----END ".len();
    let rel_close = upper[label_start..].find("-----")?;
    Some(label_start + rel_close + "-----".len())
}

fn has_inline_pem_end_after(line: &str, pem_pos: usize) -> bool {
    let start = pem_pos + "-----BEGIN ".len();
    if start >= line.len() {
        return false;
    }
    find_pem_end_offset(&line[start..]).is_some()
}

fn is_multiline_payload_key(key: &str) -> bool {
    MULTILINE_PAYLOAD_KEYS
        .iter()
        .any(|candidate| candidate.eq_ignore_ascii_case(key))
}

fn state_rank(state: MultilineRedactionState) -> u8 {
    match state {
        MultilineRedactionState::None => 0,
        MultilineRedactionState::Pem => 1,
        MultilineRedactionState::Json { .. } => 2,
        MultilineRedactionState::Payload => 3,
    }
}

fn merge_multiline_states(
    a: MultilineRedactionState,
    b: MultilineRedactionState,
) -> MultilineRedactionState {
    let ra = state_rank(a);
    let rb = state_rank(b);
    if ra > rb {
        return a;
    }
    if rb > ra {
        return b;
    }
    if let (
        MultilineRedactionState::Json {
            brace_depth: ab,
            bracket_depth: ak,
            in_string: ais,
        },
        MultilineRedactionState::Json {
            brace_depth: bb,
            bracket_depth: bk,
            in_string: bis,
        },
    ) = (a, b)
    {
        let ad = ab.max(0) + ak.max(0);
        let bd = bb.max(0) + bk.max(0);
        if bd > ad || (bd == ad && bis && !ais) {
            return b;
        }
    }
    a
}

fn starts_with_iso8601_timestamp(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() < 19 {
        return false;
    }
    bytes[0..4].iter().all(u8::is_ascii_digit)
        && bytes[4] == b'-'
        && bytes[5..7].iter().all(u8::is_ascii_digit)
        && bytes[7] == b'-'
        && bytes[8..10].iter().all(u8::is_ascii_digit)
        && matches!(bytes[10], b'T' | b't' | b' ')
        && bytes[11..13].iter().all(u8::is_ascii_digit)
        && bytes[13] == b':'
        && bytes[14..16].iter().all(u8::is_ascii_digit)
        && bytes[16] == b':'
        && bytes[17..19].iter().all(u8::is_ascii_digit)
}

fn starts_with_bracketed_log_level(s: &str) -> bool {
    const LEVELS: &[&str] = &["[INFO]", "[WARN]", "[ERROR]", "[DEBUG]", "[TRACE]"];
    LEVELS.iter().any(|level| {
        s.as_bytes()
            .get(..level.len())
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(level.as_bytes()))
    })
}

fn is_strict_log_header_boundary(line: &str) -> bool {
    let trimmed = line.trim_start();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.starts_with("=== ")
        || starts_with_iso8601_timestamp(trimmed)
        || starts_with_bracketed_log_level(trimmed)
    {
        return true;
    }
    if let Some(rest) = trimmed.strip_prefix('[') {
        if starts_with_iso8601_timestamp(rest) && rest[19..].contains(']') {
            return true;
        }
    }
    false
}

fn advance_json_state(
    segment: &str,
    mut brace_depth: isize,
    mut bracket_depth: isize,
    mut in_string: bool,
) -> (isize, isize, bool, Option<usize>) {
    let mut escaped = false;
    for (byte_idx, ch) in segment.char_indices() {
        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
        } else {
            match ch {
                '"' => in_string = true,
                '{' => brace_depth += 1,
                '}' => brace_depth = (brace_depth - 1).max(0),
                '[' => bracket_depth += 1,
                ']' => bracket_depth = (bracket_depth - 1).max(0),
                _ => {}
            }
        }
        if !in_string && brace_depth == 0 && bracket_depth == 0 {
            return (0, 0, false, Some(byte_idx + ch.len_utf8()));
        }
    }
    (brace_depth, bracket_depth, in_string, None)
}

fn advance_single_json_value(segment: &str) -> (isize, isize, bool, Option<usize>) {
    let mut brace_depth = 0isize;
    let mut bracket_depth = 0isize;
    let mut in_string = false;
    let mut escaped = false;
    let mut started = false;

    for (byte_idx, ch) in segment.char_indices() {
        if !started {
            match ch {
                '"' => {
                    started = true;
                    in_string = true;
                }
                '{' => {
                    started = true;
                    brace_depth = 1;
                }
                '[' => {
                    started = true;
                    bracket_depth = 1;
                }
                _ => {}
            }
            continue;
        }

        if in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
        } else {
            match ch {
                '"' => in_string = true,
                '{' => brace_depth += 1,
                '}' => brace_depth = (brace_depth - 1).max(0),
                '[' => bracket_depth += 1,
                ']' => bracket_depth = (bracket_depth - 1).max(0),
                _ => {}
            }
        }

        if !in_string && brace_depth == 0 && bracket_depth == 0 {
            return (0, 0, false, Some(byte_idx + ch.len_utf8()));
        }
    }

    (brace_depth, bracket_depth, in_string, None)
}

fn extract_value_after_key<'a>(key: &str, after_key: &'a str) -> (bool, &'a str) {
    if key.ends_with(':') || key.ends_with('=') {
        return (true, after_key.trim_start());
    }
    let mut rest = after_key.trim_start();
    if let Some(stripped) = rest.strip_prefix('"').or_else(|| rest.strip_prefix('\'')) {
        let trimmed = stripped.trim_start();
        if trimmed.starts_with(':') || trimmed.starts_with('=') {
            rest = trimmed;
        }
    }
    if let Some(stripped) = rest.strip_prefix(':').or_else(|| rest.strip_prefix('=')) {
        return (true, stripped.trim_start());
    }
    (false, rest)
}

fn next_multiline_state_for_sensitive_line(
    line: &str,
    key: &str,
    after_key: &str,
    multiline_payload_hit: bool,
) -> MultilineRedactionState {
    let pem_state = if let Some(pem_pos) = find_last_pem_begin(line) {
        if !has_inline_pem_end_after(line, pem_pos) {
            MultilineRedactionState::Pem
        } else {
            MultilineRedactionState::None
        }
    } else {
        MultilineRedactionState::None
    };

    let (has_separator, value) = extract_value_after_key(key, after_key);
    let trimmed_value = value.trim();

    let key_state = if has_separator {
        if trimmed_value.starts_with("<<")
            || matches!(trimmed_value, "|" | "|-" | "|+" | ">" | ">-" | ">+")
            || (multiline_payload_hit && trimmed_value.is_empty())
        {
            MultilineRedactionState::Payload
        } else if trimmed_value.starts_with('"')
            || trimmed_value.starts_with('{')
            || trimmed_value.starts_with('[')
        {
            let (brace_depth, bracket_depth, in_string, close_offset) =
                advance_single_json_value(trimmed_value);
            if in_string || brace_depth > 0 || bracket_depth > 0 {
                MultilineRedactionState::Json {
                    brace_depth,
                    bracket_depth,
                    in_string,
                }
            } else if multiline_payload_hit {
                let trailing = close_offset
                    .map(|off| trimmed_value[off..].trim_start())
                    .unwrap_or("");
                if trailing.is_empty()
                    || trailing.starts_with(',')
                    || trailing.starts_with('}')
                    || trailing.starts_with(']')
                {
                    MultilineRedactionState::None
                } else {
                    MultilineRedactionState::Payload
                }
            } else {
                MultilineRedactionState::None
            }
        } else if multiline_payload_hit {
            MultilineRedactionState::Payload
        } else {
            MultilineRedactionState::None
        }
    } else if multiline_payload_hit && after_key.trim().is_empty() {
        MultilineRedactionState::Payload
    } else {
        MultilineRedactionState::None
    };

    merge_multiline_states(key_state, pem_state)
}

fn evaluate_tail_for_multiline_state(tail: &str) -> MultilineRedactionState {
    if tail.is_empty() {
        return MultilineRedactionState::None;
    }
    let matches = collect_sensitive_key_matches(tail);
    if !matches.is_empty() {
        let mut next_state = MultilineRedactionState::None;
        for &(pos, len, key) in &matches {
            let after_key = &tail[pos + len..];
            let candidate = next_multiline_state_for_sensitive_line(
                tail,
                key,
                after_key,
                is_multiline_payload_key(key),
            );
            next_state = merge_multiline_states(next_state, candidate);
        }
        return next_state;
    }
    if let Some(last_pem_pos) = find_last_pem_begin(tail) {
        if !has_inline_pem_end_after(tail, last_pem_pos) {
            return MultilineRedactionState::Pem;
        }
    }
    MultilineRedactionState::None
}

/// Redacts sensitive credential/payload keys and user home directory paths with an
/// explicit `home_dir` for deterministic cross-platform testing.
pub fn redact_sensitive_log_lines_with_home(raw: &str, home_dir: Option<&Path>) -> String {
    let mut sanitized = Vec::new();
    let mut state = MultilineRedactionState::None;

    for line in raw.lines() {
        if state != MultilineRedactionState::None {
            if is_strict_log_header_boundary(line) {
                state = MultilineRedactionState::None;
            } else {
                match state {
                    MultilineRedactionState::Pem => {
                        sanitized.push("[REDACTED]".to_string());
                        if let Some(end_offset) = find_pem_end_offset(line) {
                            state = evaluate_tail_for_multiline_state(&line[end_offset..]);
                        }
                        continue;
                    }
                    MultilineRedactionState::Json {
                        brace_depth,
                        bracket_depth,
                        in_string,
                    } => {
                        let (next_brace, next_bracket, next_in_string, close_offset) =
                            advance_json_state(line, brace_depth, bracket_depth, in_string);
                        sanitized.push("[REDACTED]".to_string());
                        if !next_in_string && next_brace == 0 && next_bracket == 0 {
                            state = close_offset
                                .map(|off| evaluate_tail_for_multiline_state(&line[off..]))
                                .unwrap_or(MultilineRedactionState::None);
                        } else {
                            state = MultilineRedactionState::Json {
                                brace_depth: next_brace,
                                bracket_depth: next_bracket,
                                in_string: next_in_string,
                            };
                        }
                        continue;
                    }
                    MultilineRedactionState::Payload => {
                        sanitized.push("[REDACTED]".to_string());
                        continue;
                    }
                    MultilineRedactionState::None => {}
                }
            }
        }

        let mut out = line.to_string();
        let matches = collect_sensitive_key_matches(&out);
        let pem_begin_pos = find_pem_begin(&out);

        if let Some(&(first_pos, first_len, _)) = matches
            .iter()
            .min_by_key(|&&(pos, len, _)| (pos, std::cmp::Reverse(len)))
        {
            let mut next_state = MultilineRedactionState::None;
            for &(pos, len, key) in &matches {
                let after_key = &line[pos + len..];
                let candidate = next_multiline_state_for_sensitive_line(
                    line,
                    key,
                    after_key,
                    is_multiline_payload_key(key),
                );
                next_state = merge_multiline_states(next_state, candidate);
            }
            state = next_state;
            if let Some(pem_pos) = pem_begin_pos {
                if pem_pos < first_pos {
                    out.truncate(pem_pos);
                } else {
                    out.truncate(first_pos + first_len);
                }
            } else {
                out.truncate(first_pos + first_len);
            }
            out.push_str("[REDACTED]");
        } else if let Some(pem_pos) = pem_begin_pos {
            out.truncate(pem_pos);
            out.push_str("[REDACTED]");
            if let Some(last_pem_pos) = find_last_pem_begin(line) {
                if !has_inline_pem_end_after(line, last_pem_pos) {
                    state = MultilineRedactionState::Pem;
                }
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

fn floor_char_boundary_compat(s: &str, mut index: usize) -> usize {
    if index >= s.len() {
        return s.len();
    }
    while index > 0 && !s.is_char_boundary(index) {
        index -= 1;
    }
    index
}

fn random_temp_suffix() -> String {
    let mut bytes = [0u8; 8];
    if getrandom::getrandom(&mut bytes).is_err() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        return format!("{nanos:x}");
    }
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn open_regular_log_file_readonly(path: &Path) -> Option<fs::File> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_file() {
        return None;
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let file = options.open(path).ok()?;
    let opened_meta = file.metadata().ok()?;
    if !opened_meta.is_file() {
        return None;
    }
    Some(file)
}

fn write_export_atomic(export_path: &Path, content: &[u8]) -> Result<(), String> {
    let parent = export_path
        .parent()
        .ok_or_else(|| "invalid diagnostics export path".to_string())?;
    let temp_path = parent.join(format!(
        ".desktop-diagnostics-sanitized.{}.{}.tmp",
        std::process::id(),
        random_temp_suffix()
    ));
    let written = (|| -> std::io::Result<()> {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp_path)?;
        file.write_all(content)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(err) = written {
        let _ = fs::remove_file(&temp_path);
        return Err(err.to_string());
    }
    if let Err(err) = fs::rename(&temp_path, export_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(err.to_string());
    }
    Ok(())
}

/// Testable core of the diagnostics export: reads every desktop-* regular log file
/// (skipping symlinks and non-regular entries, capped at 4 MiB per file and 16 MiB total),
/// redacts home directory paths from both section headers and body lines plus
/// credential/payload keys, and atomically writes the combined sanitized bundle.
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
        if combined.len() >= MAX_DIAGNOSTIC_BUNDLE_BYTES {
            break;
        }
        let Some(file) = open_regular_log_file_readonly(&path) else {
            continue;
        };
        let mut buf = Vec::new();
        if file.take(MAX_DIAGNOSTIC_FILE_BYTES).read_to_end(&mut buf).is_err() {
            continue;
        }
        let content = String::from_utf8_lossy(&buf);
        let redacted_header_path = redact_home_dir_paths(&path.display().to_string(), home_dir);
        let section_header = format!("=== {} ===\n", redacted_header_path);
        let section_body = redact_sensitive_log_lines_with_home(&content, home_dir);
        let section_len = section_header.len() + section_body.len() + 1;
        if combined.len() + section_len > MAX_DIAGNOSTIC_BUNDLE_BYTES {
            let budget = MAX_DIAGNOSTIC_BUNDLE_BYTES.saturating_sub(combined.len());
            if budget > section_header.len() {
                combined.push_str(&section_header);
                let body_budget = budget - section_header.len();
                let end = floor_char_boundary_compat(&section_body, body_budget);
                combined.push_str(&section_body[..end]);
                if combined.len() < MAX_DIAGNOSTIC_BUNDLE_BYTES {
                    combined.push('\n');
                }
            }
            break;
        }
        combined.push_str(&section_header);
        combined.push_str(&section_body);
        combined.push('\n');
    }

    write_export_atomic(&export_path, combined.as_bytes())?;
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
            (
                concat!("Authorization: Bearer ", "sk-live-", "SECRET_HDR_3"),
                "SECRET_HDR_3",
            ),
            ("Cookie: Coremail.sid=SECRET_COOKIE", "SECRET_COOKIE"),
            ("Set-Cookie: session=SECRET_SET_COOKIE", "SECRET_SET_COOKIE"),
            (concat!("OPENAI_API_KEY=", "sk-", "SECRET_OAI"), "SECRET_OAI"),
            (
                concat!("ANTHROPIC_API_KEY=", "sk-ant-", "SECRET_ANT"),
                "SECRET_ANT",
            ),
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
            "",
            "2026年营收 CONFIDENTIAL_YEAR_LINE",
            "[1] CONFIDENTIAL_BRACKET_LINE",
            "Line 3 CONFIDENTIAL_BODY_3",
            "[2027-01-02T08:00:01Z] safe after timestamp",
            "userPrompt: CONFIDENTIAL_PROMPT_1",
            "CONFIDENTIAL_PROMPT_2",
            "",
            "CONFIDENTIAL_AFTER_BLANK",
            "[INFO] safe after log level",
            "{\"assistantMarkdown\":\"MULTILINE_MD_1",
            "",
            "2026年机密 MULTILINE_MD_YEAR",
            "MULTILINE_MD_2\"}",
            "{\"event\":\"safe_json_boundary\"}",
        ]
        .join("\n");

        let redacted = redact_sensitive_log_lines_with_home(&sample, None);
        for leaked in [
            "CONFIDENTIAL_BODY_1",
            "CONFIDENTIAL_BODY_2",
            "CONFIDENTIAL_YEAR_LINE",
            "CONFIDENTIAL_BRACKET_LINE",
            "CONFIDENTIAL_BODY_3",
            "CONFIDENTIAL_PROMPT_1",
            "CONFIDENTIAL_PROMPT_2",
            "CONFIDENTIAL_AFTER_BLANK",
            "MULTILINE_MD_1",
            "MULTILINE_MD_YEAR",
            "MULTILINE_MD_2",
        ] {
            assert!(!redacted.contains(leaked), "{leaked} leaked in:\n{redacted}");
        }
        assert!(redacted.contains("[2027-01-02T08:00:00Z] start"));
        assert!(redacted.contains("[2027-01-02T08:00:01Z] safe after timestamp"));
        assert!(redacted.contains("[INFO] safe after log level"));
        assert!(redacted.contains("{\"event\":\"safe_json_boundary\"}"));
    }

    #[test]
    fn redacts_chinese_paths_under_home_without_utf8_panic() {
        let posix_home = Path::new("/Users/alice");
        assert_eq!(
            redact_home_dir_paths("/Users/alice/文档/报告.docx", Some(posix_home)),
            "~/文档/报告.docx"
        );
        assert_eq!(
            redact_home_dir_paths("file:///Users/alice/文档/报告.docx", Some(posix_home)),
            "file://~/文档/报告.docx"
        );
        assert_eq!(
            redact_home_dir_paths("keep /Users/alice文档/报告.docx", Some(posix_home)),
            "keep /Users/alice文档/报告.docx"
        );

        let win_home = Path::new(r"C:\Users\alice");
        assert_eq!(
            redact_home_dir_paths(r"C:\Users\alice\文档\报告.docx", Some(win_home)),
            r"~\文档\报告.docx"
        );
    }

    #[test]
    fn redacts_multiline_pem_and_json_with_blank_lines_and_year_prefixes() {
        let sample = [
            "2027-01-02 09:00:00 [INFO] loading key",
            concat!("-----BEGIN ", "PRIVATE KEY-----"),
            "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw",
            "",
            "2026年营收密钥注释 SECRET_PEM_YEAR",
            "[1] SECRET_PEM_BRACKET",
            concat!("-----END ", "PRIVATE KEY-----"),
            "normal line after PEM end",
            "{\"user_prompt\": {",
            "  \"summary\": \"SECRET_JSON_OBJ_1\",",
            "",
            "  \"note\": \"2026年营收 SECRET_JSON_OBJ_2\"",
            "}}",
            "[WARN] safe after json object",
        ]
        .join("\n");

        let redacted = redact_sensitive_log_lines_with_home(&sample, None);
        for leaked in [
            "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw",
            "SECRET_PEM_YEAR",
            "SECRET_PEM_BRACKET",
            "SECRET_JSON_OBJ_1",
            "SECRET_JSON_OBJ_2",
        ] {
            assert!(!redacted.contains(leaked), "{leaked} leaked in:\n{redacted}");
        }
        assert!(redacted.contains("2027-01-02 09:00:00 [INFO] loading key"));
        assert!(redacted.contains("normal line after PEM end"));
        assert!(redacted.contains("[WARN] safe after json object"));
    }

    #[test]
    fn single_line_sensitive_logs_do_not_swallow_following_lines_or_stack_traces() {
        let sample = [
            "2027-01-02T10:00:00Z [ERROR] request failed token=SECRET_SINGLE_1",
            "Error: upstream timeout",
            "    at dispatchRequest (src/client.js:42:9)",
            "[INFO] retry scheduled",
            "controlToken=SECRET_SINGLE_2",
            "subsequent safe diagnostic line",
        ]
        .join("\n");

        let redacted = redact_sensitive_log_lines_with_home(&sample, None);
        assert!(!redacted.contains("SECRET_SINGLE_1"));
        assert!(!redacted.contains("SECRET_SINGLE_2"));
        assert!(redacted.contains("Error: upstream timeout"));
        assert!(redacted.contains("    at dispatchRequest (src/client.js:42:9)"));
        assert!(redacted.contains("[INFO] retry scheduled"));
        assert!(redacted.contains("subsequent safe diagnostic line"));
    }

    #[test]
    fn redacts_all_newly_added_token_and_session_keys() {
        let cases = [
            ("controlToken=SECRET_CT_1", "SECRET_CT_1"),
            ("CONTROLTOKEN: SECRET_CT_UPPER", "SECRET_CT_UPPER"),
            ("control_token=SECRET_CT_2", "SECRET_CT_2"),
            ("broker_token=SECRET_BT_1", "SECRET_BT_1"),
            ("session_import_token=SECRET_SIT_1", "SECRET_SIT_1"),
            ("session_key=SECRET_SK_1", "SECRET_SK_1"),
            ("{\"accessToken\":\"SECRET_AT_1\"}", "SECRET_AT_1"),
            ("{\"refresh_token\":\"SECRET_RT_1\"}", "SECRET_RT_1"),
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

    #[test]
    fn redacts_single_line_multi_key_json_without_negative_depth_leak() {
        let sample = [
            "{\"token\": \"x\", \"user_prompt\": {",
            "  \"body\": \"SECRET_MULTI_KEY_BODY\"",
            "}}",
            "[INFO] safe after multi-key json",
        ]
        .join("\n");

        let redacted = redact_sensitive_log_lines_with_home(&sample, None);
        assert!(!redacted.contains("SECRET_MULTI_KEY_BODY"), "leaked:\n{redacted}");
        assert!(redacted.contains("[INFO] safe after multi-key json"));

        // Ensure single-line JSON value closing does not decrement into outer `}`
        // and hide a subsequent unclosed key or leak sibling keys on the next line.
        let nested = [
            "{\"token\": \"short\"}, {\"user_prompt\": {\"a\": \"SECRET_NESTED\"",
            "  \"b\": \"SECRET_NESTED_2\"",
            "}}",
            "[WARN] safe after nested",
        ]
        .join("\n");
        let redacted_nested = redact_sensitive_log_lines_with_home(&nested, None);
        assert!(!redacted_nested.contains("SECRET_NESTED"));
        assert!(!redacted_nested.contains("SECRET_NESTED_2"));
        assert!(redacted_nested.contains("[WARN] safe after nested"));
    }

    #[test]
    fn redacts_sid_json_and_colon_without_matching_resid() {
        let sample = [
            "{\"sid\":\"SECRET_JSON_SID\"}",
            "SessionImportRequest { sid: \"SECRET_STRUCT_SID\" }",
            "sid: SECRET_YAML_SID",
            "x-coremail-control-token: SECRET_CTRL_HDR",
            "x-coremail-auth-broker-token: SECRET_BROKER_HDR",
            "resid: KEEP_RESID_VALUE",
            "user_sid: KEEP_USER_SID_VALUE",
        ]
        .join("\n");

        let redacted = redact_sensitive_log_lines_with_home(&sample, None);
        for leaked in [
            "SECRET_JSON_SID",
            "SECRET_STRUCT_SID",
            "SECRET_YAML_SID",
            "SECRET_CTRL_HDR",
            "SECRET_BROKER_HDR",
        ] {
            assert!(!redacted.contains(leaked), "{leaked} leaked in:\n{redacted}");
        }
        assert!(redacted.contains("resid: KEEP_RESID_VALUE"));
        assert!(redacted.contains("user_sid: KEEP_USER_SID_VALUE"));
    }

    #[test]
    fn handles_same_line_pem_end_before_begin_and_embedded_pem_in_payload_or_json() {
        let end_before_begin = [
            concat!(
                "-----END ",
                "CERTIFICATE----- next ",
                "-----BEGIN ",
                "PRIVATE KEY-----"
            ),
            "SECRET_AFTER_REORDERED_PEM",
            concat!("-----END ", "PRIVATE KEY-----"),
            "safe after reordered pem end",
        ]
        .join("\n");
        let redacted_pem = redact_sensitive_log_lines_with_home(&end_before_begin, None);
        assert!(!redacted_pem.contains("SECRET_AFTER_REORDERED_PEM"));
        assert!(redacted_pem.contains("safe after reordered pem end"));

        let payload_with_pem = [
            "text_body:",
            concat!("-----BEGIN ", "PRIVATE KEY-----"),
            "SECRET_PAYLOAD_PEM_1",
            concat!("-----END ", "PRIVATE KEY-----"),
            "SECRET_AFTER_EMBEDDED_PEM_END",
            "[INFO] safe after payload header",
        ]
        .join("\n");
        let redacted_payload = redact_sensitive_log_lines_with_home(&payload_with_pem, None);
        assert!(!redacted_payload.contains("SECRET_PAYLOAD_PEM_1"));
        assert!(!redacted_payload.contains("SECRET_AFTER_EMBEDDED_PEM_END"));
        assert!(redacted_payload.contains("[INFO] safe after payload header"));

        let json_with_pem = [
            concat!(
                "{\"user_prompt\": \"-----BEGIN ",
                "PRIVATE KEY-----"
            ),
            "SECRET_JSON_PEM_1",
            concat!("-----END ", "PRIVATE KEY-----"),
            "SECRET_JSON_AFTER_PEM_END\"}",
            "[INFO] safe after json pem",
        ]
        .join("\n");
        let redacted_json = redact_sensitive_log_lines_with_home(&json_with_pem, None);
        assert!(!redacted_json.contains("SECRET_JSON_PEM_1"));
        assert!(!redacted_json.contains("SECRET_JSON_AFTER_PEM_END"));
        assert!(redacted_json.contains("[INFO] safe after json pem"));
    }

    #[test]
    fn narrative_error_mentioning_html_body_preserves_stack_trace() {
        let sample = [
            "Error: failed to parse html_body in message payload",
            "    at parseMessage (src/parser.js:12:5)",
            "    at processBatch (src/sync.js:88:3)",
        ]
        .join("\n");
        let redacted = redact_sensitive_log_lines_with_home(&sample, None);
        assert!(redacted.contains("    at parseMessage (src/parser.js:12:5)"));
        assert!(redacted.contains("    at processBatch (src/sync.js:88:3)"));
    }

    #[test]
    fn redacts_extended_length_windows_home_dir() {
        let extended_home = Path::new(r"\\?\C:\Users\Alice");
        assert_eq!(
            redact_home_dir_paths(
                r"log=C:\Users\Alice\.zymail\logs\desktop.log ext=\\?\C:\Users\Alice\.zymail\bin",
                Some(extended_home)
            ),
            r"log=~\.zymail\logs\desktop.log ext=~\.zymail\bin"
        );
        assert_eq!(
            redact_home_dir_paths(r"keep C:\Users\Alice2\other", Some(extended_home)),
            r"keep C:\Users\Alice2\other"
        );
    }

    #[test]
    fn json_closing_midline_evaluates_trailing_sensitive_key_and_pem_header() {
        let sample = [
            "{\"user_prompt\": {",
            "  \"escaped\": \"a\\\\b\\\"}\"",
            "}, {\"text_body\": \"SECRET_MIDLINE_JSON_1",
            "SECRET_MIDLINE_JSON_2\"}",
            "[INFO] safe after midline json",
            "{\"assistantMarkdown\": \"start",
            concat!("done\"}, ", "-----BEGIN ", "PRIVATE KEY-----"),
            "SECRET_PEM_AFTER_JSON_CLOSE",
            concat!("-----END ", "PRIVATE KEY-----"),
            "safe after pem close",
        ]
        .join("\n");

        let redacted = redact_sensitive_log_lines_with_home(&sample, None);
        for leaked in [
            "SECRET_MIDLINE_JSON_1",
            "SECRET_MIDLINE_JSON_2",
            "SECRET_PEM_AFTER_JSON_CLOSE",
        ] {
            assert!(!redacted.contains(leaked), "{leaked} leaked in:\n{redacted}");
        }
        assert!(redacted.contains("[INFO] safe after midline json"));
        assert!(redacted.contains("safe after pem close"));
    }

    #[test]
    fn pem_end_evaluates_trailing_unclosed_begin_and_sensitive_key_on_same_line() {
        let sample = [
            concat!("-----BEGIN ", "CERTIFICATE-----"),
            "CERT_BODY_1",
            concat!(
                "-----END ",
                "CERTIFICATE----- ",
                "-----BEGIN ",
                "RSA PRIVATE KEY-----"
            ),
            "RSA_BODY_SECRET",
            concat!(
                "-----END ",
                "RSA PRIVATE KEY----- ",
                "-----BEGIN ",
                "EC PRIVATE KEY----- ",
                "-----END ",
                "EC PRIVATE KEY-----"
            ),
            "safe after inline second pem",
            concat!("-----BEGIN ", "CERTIFICATE-----"),
            "CERT_BODY_2",
            concat!("-----END ", "CERTIFICATE----- text_body: SECRET_AFTER_PEM_1"),
            "SECRET_AFTER_PEM_2",
            "[WARN] safe after pem trailing payload",
        ]
        .join("\n");

        let redacted = redact_sensitive_log_lines_with_home(&sample, None);
        for leaked in [
            "CERT_BODY_1",
            "RSA_BODY_SECRET",
            "CERT_BODY_2",
            "SECRET_AFTER_PEM_1",
            "SECRET_AFTER_PEM_2",
        ] {
            assert!(!redacted.contains(leaked), "{leaked} leaked in:\n{redacted}");
        }
        assert!(redacted.contains("safe after inline second pem"));
        assert!(redacted.contains("[WARN] safe after pem trailing payload"));
    }

    #[test]
    fn bracketed_payload_prefix_redacts_continuations_and_empty_non_payload_keys_preserve_traces() {
        let sample = [
            "text_body: [Confidential] line 1 SECRET_BRACKET_1",
            "continuation line 2 SECRET_BRACKET_2",
            "[INFO] safe after bracket payload",
            "Cookie:",
            "Error: session header missing",
            "    at readSession (src/auth.js:12:3)",
            "GET /api?sid=",
            "Error: sid empty",
            "    at validate (src/api.js:24:5)",
            "text_body:",
            "SECRET_EMPTY_PAYLOAD_LINE",
            "[WARN] safe after empty payload",
            "token: |",
            "SECRET_YAML_BLOCK_LINE",
            "[ERROR] safe after yaml block",
            "token: <<EOF",
            "SECRET_HEREDOC_LINE",
            "[INFO] safe after heredoc",
        ]
        .join("\n");

        let redacted = redact_sensitive_log_lines_with_home(&sample, None);
        for leaked in [
            "SECRET_BRACKET_1",
            "SECRET_BRACKET_2",
            "SECRET_EMPTY_PAYLOAD_LINE",
            "SECRET_YAML_BLOCK_LINE",
            "SECRET_HEREDOC_LINE",
        ] {
            assert!(!redacted.contains(leaked), "{leaked} leaked in:\n{redacted}");
        }
        assert!(redacted.contains("[INFO] safe after bracket payload"));
        assert!(redacted.contains("Error: session header missing"));
        assert!(redacted.contains("    at readSession (src/auth.js:12:3)"));
        assert!(redacted.contains("Error: sid empty"));
        assert!(redacted.contains("    at validate (src/api.js:24:5)"));
        assert!(redacted.contains("[WARN] safe after empty payload"));
        assert!(redacted.contains("[ERROR] safe after yaml block"));
        assert!(redacted.contains("[INFO] safe after heredoc"));
    }

    #[test]
    fn redacts_spaced_json_and_toml_sid_and_token_keys_with_word_boundaries() {
        let sample = [
            "token = \"SECRET_TOML_TOKEN\"",
            "sid = \"SECRET_TOML_SID\"",
            "{\"token\" : \"SECRET_SPACED_JSON_TOKEN\"}",
            "{\"sid\" : \"SECRET_SPACED_JSON_SID\"}",
            "custom_token = \"SECRET_CUSTOM_TOKEN\"",
            "\"access_token\" : \"SECRET_QUOTED_CUSTOM_TOKEN\"",
            "resid = \"KEEP_RESID\"",
            "user_sid = \"KEEP_USER_SID\"",
            "token_count = 5",
        ]
        .join("\n");

        let redacted = redact_sensitive_log_lines_with_home(&sample, None);
        for leaked in [
            "SECRET_TOML_TOKEN",
            "SECRET_TOML_SID",
            "SECRET_SPACED_JSON_TOKEN",
            "SECRET_SPACED_JSON_SID",
            "SECRET_CUSTOM_TOKEN",
            "SECRET_QUOTED_CUSTOM_TOKEN",
        ] {
            assert!(!redacted.contains(leaked), "{leaked} leaked in:\n{redacted}");
        }
        assert!(redacted.contains("resid = \"KEEP_RESID\""));
        assert!(redacted.contains("user_sid = \"KEEP_USER_SID\""));
        assert!(redacted.contains("token_count = 5"));
    }

    #[test]
    fn redacts_escaped_json_keys_and_preserves_unspaced_sid_suffixes() {
        let escaped_sid_val = concat!("SECRET_", "ESCAPED_SID");
        let escaped_tok_val = concat!("SECRET_", "ESCAPED_TOKEN");
        let escaped_acc_val = concat!("SECRET_", "ESCAPED_ACCESS");
        let sample = [
            format!(r#"{{\"sid\":\"{escaped_sid_val}\"}}"#),
            format!(r#"{{\"token\":\"{escaped_tok_val}\"}}"#),
            format!(r#"{{\"access_token\":\"{escaped_acc_val}\"}}"#),
            "resid=KEEP_RESID".to_string(),
            "user_sid=KEEP_USER_SID".to_string(),
            "sid=REDACT_DIRECT_SID".to_string(),
            "GET /api?sid=REDACT_QUERY_SID".to_string(),
            "Coremail.sid=REDACT_COREMAIL_SID".to_string(),
        ]
        .join("\n");

        let redacted = redact_sensitive_log_lines_with_home(&sample, None);
        for leaked in [
            escaped_sid_val,
            escaped_tok_val,
            escaped_acc_val,
            "REDACT_DIRECT_SID",
            "REDACT_QUERY_SID",
            "REDACT_COREMAIL_SID",
        ] {
            assert!(!redacted.contains(leaked), "{leaked} leaked in:\n{redacted}");
        }
        assert!(redacted.contains("resid=KEEP_RESID"));
        assert!(redacted.contains("user_sid=KEEP_USER_SID"));
    }

    #[cfg(unix)]
    #[test]
    fn export_skips_symlink_inputs_replaces_symlink_output_atomically_and_caps_sizes() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let log_dir = dir.path().join("logs");
        fs::create_dir_all(&log_dir).unwrap();

        let outside_secret = dir.path().join("secret.txt");
        fs::write(&outside_secret, "TOP_SECRET_SYMLINK_CONTENT\n").unwrap();
        symlink(&outside_secret, log_dir.join("desktop-symlink.log")).unwrap();

        let export_target = dir.path().join("do-not-clobber.txt");
        fs::write(&export_target, "ORIGINAL_TARGET_INTACT").unwrap();
        let export_path = log_dir.join("desktop-diagnostics-sanitized.log");
        symlink(&export_target, &export_path).unwrap();

        fs::write(log_dir.join("desktop-a-regular.log"), "REGULAR_OK\n").unwrap();
        // Write 5 files of 4.5 MiB each: each file must be capped at 4 MiB, total <= 16 MiB.
        let large_chunk = vec![b'A'; 4 * 1024 * 1024 + 512 * 1024];
        for idx in 0..5 {
            fs::write(log_dir.join(format!("desktop-big-{idx}.log")), &large_chunk).unwrap();
        }

        let exported = export_sanitized_diagnostics_from_with_home(&log_dir, None).unwrap();
        assert_eq!(Path::new(&exported), export_path.as_path());
        assert_eq!(
            fs::read_to_string(&export_target).unwrap(),
            "ORIGINAL_TARGET_INTACT"
        );
        let export_meta = fs::symlink_metadata(&export_path).unwrap();
        assert!(export_meta.file_type().is_file());
        assert!(!export_meta.file_type().is_symlink());
        assert!(export_meta.len() <= MAX_DIAGNOSTIC_BUNDLE_BYTES as u64);

        let content = fs::read_to_string(&export_path).unwrap();
        assert!(!content.contains("TOP_SECRET_SYMLINK_CONTENT"));
        assert!(!content.contains("desktop-symlink.log"));
        assert!(content.contains("desktop-a-regular.log"));
        assert!(content.contains("REGULAR_OK"));
        assert!(content.contains("desktop-big-0.log"));
        assert!(!content.contains("desktop-big-4.log"));
        // Verify each big file section was capped at 4 MiB (not 4.5 MiB).
        let big0_section = content
            .split("=== ")
            .find(|section| section.contains("desktop-big-0.log"))
            .expect("desktop-big-0.log section missing");
        let big0_body = big0_section
            .split_once('\n')
            .map(|(_, body)| body)
            .expect("desktop-big-0.log body missing");
        let big0_a_count = big0_body.bytes().filter(|&b| b == b'A').count();
        assert_eq!(big0_a_count, MAX_DIAGNOSTIC_FILE_BYTES as usize);
    }
}
