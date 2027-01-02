//! App-embedded zy-mail CLI wrapper installer.
//!
//! The native desktop app is the sole holder. This module installs a thin
//! wrapper that points at the app's bundled Node binary and CLI entry so that
//! zy-mail on the user's PATH follows the app's bundled runtime and can be
//! renewed when the app moves or upgrades. It never silently replaces an
//! independent install: an unowned file at the wrapper path is reported as a
//! conflict unless the caller passes explicit force.

use serde::{Deserialize, Serialize};
use std::fmt;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

pub const CLI_WRAPPER_METADATA_FILE: &str = "cli-wrapper.json";
pub const CLI_WRAPPER_SCHEMA_VERSION: u32 = 1;
pub const CLI_WRAPPER_MARKER: &str = "zymail-embedded-cli-wrapper-v1";
pub const CLI_WRAPPER_PROFILE_START: &str = "# >>> zy-mail >>>";
pub const CLI_WRAPPER_PROFILE_END: &str = "# <<< zy-mail <<<";
pub const CLI_WRAPPER_NODE_WARNING_FLAG: &str = "--disable-warning=ExperimentalWarning";
const MAX_LEGACY_WRAPPER_BYTES: u64 = 64 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CliWrapperMetadata {
    pub schema_version: u32,
    pub app_version: String,
    pub wrapper_path: String,
    pub node_path: String,
    pub entry_path: String,
    #[serde(default)]
    pub app_executable_path: String,
    pub installed_at_epoch_seconds: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CliWrapperState {
    NotInstalled,
    Installed,
    NeedsRenewal,
    Conflict,
    Corrupt,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CliWrapperStatus {
    pub state: CliWrapperState,
    pub wrapper_path: String,
    pub wrapper_dir: String,
    pub in_path: bool,
    pub metadata: Option<CliWrapperMetadata>,
    pub current_app_version: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CliPathOutcome {
    pub in_path: bool,
    pub changed: bool,
    pub bin_dir: String,
    pub profiles: Vec<String>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliWrapperError {
    pub code: &'static str,
    pub message: String,
}

impl CliWrapperError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl fmt::Display for CliWrapperError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for CliWrapperError {}

#[derive(Debug, Clone)]
pub struct CliInstallContext {
    pub app_version: String,
    pub wrapper_path: PathBuf,
    pub metadata_path: PathBuf,
    pub node_path: PathBuf,
    pub entry_path: PathBuf,
    pub app_executable_path: PathBuf,
}

impl CliInstallContext {
    pub fn new(
        app_version: &str,
        data_dir: &Path,
        node_path: PathBuf,
        entry_path: PathBuf,
        app_executable_path: PathBuf,
    ) -> Self {
        Self {
            app_version: app_version.to_string(),
            wrapper_path: default_cli_wrapper_path(),
            metadata_path: data_dir.join(CLI_WRAPPER_METADATA_FILE),
            node_path,
            entry_path,
            app_executable_path,
        }
    }
}

pub fn default_cli_wrapper_path() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(app_data) = std::env::var_os("APPDATA").map(PathBuf::from) {
            if !app_data.as_os_str().is_empty() {
                return app_data.join("npm").join("zy-mail.cmd");
            }
        }
        home_directory()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("AppData")
            .join("Roaming")
            .join("npm")
            .join("zy-mail.cmd")
    }
    #[cfg(not(windows))]
    {
        home_directory()
            .unwrap_or_else(|| PathBuf::from("."))
            .join(".local")
            .join("bin")
            .join("zy-mail")
    }
}

pub fn home_directory() -> Option<PathBuf> {
    let value = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
    if value.is_empty() {
        return None;
    }
    Some(PathBuf::from(value))
}

fn shell_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

fn runtime_bundle_root(entry_path: &Path) -> String {
    let text = entry_path.to_string_lossy();
    let separator = if text.rfind('\\').unwrap_or(0) > text.rfind('/').unwrap_or(0) {
        '\\'
    } else {
        '/'
    };
    let mut parts = text.rsplitn(3, separator);
    let _file = parts.next();
    let bin = parts.next();
    let root = parts.next();
    if bin == Some("bin") && root.is_some_and(|value| !value.is_empty()) {
        root.unwrap_or(text.as_ref()).to_string()
    } else {
        text.to_string()
    }
}

pub fn render_unix_cli_wrapper_content(node_path: &Path, entry_path: &Path) -> String {
    let node = shell_single_quote(&node_path.to_string_lossy());
    let entry = shell_single_quote(&entry_path.to_string_lossy());
    let bundle = shell_single_quote(&runtime_bundle_root(entry_path));
    format!(
        "#!/bin/sh\n\
         # Zy-Mail embedded CLI wrapper ({marker})\n\
         # Managed by the Zy-Mail desktop app. Edits will be replaced on renewal.\n\
         ZYMAIL_NODE={node}\n\
         ZYMAIL_ENTRY={entry}\n\
         ZYMAIL_DESKTOP_BUNDLE_ROOT={bundle}\n\
         export ZYMAIL_DESKTOP_BUNDLE_ROOT\n\
         if [ ! -x \"$ZYMAIL_NODE\" ] || ! \"$ZYMAIL_NODE\" --version >/dev/null 2>&1; then\n\
         \x20 ZYMAIL_NODE=$(command -v node 2>/dev/null || true)\n\
         fi\n\
         if [ ! -f \"$ZYMAIL_ENTRY\" ] || [ -z \"$ZYMAIL_NODE\" ] || [ ! -x \"$ZYMAIL_NODE\" ] || ! \"$ZYMAIL_NODE\" --version >/dev/null 2>&1; then\n\
         \x20 echo \"zy-mail runtime is unavailable; reopen the Zy-Mail app to renew the CLI wrapper.\" >&2\n\
         \x20 exit 127\n\
         fi\n\
         exec \"$ZYMAIL_NODE\" {flag} \"$ZYMAIL_ENTRY\" \"$@\"\n",
        marker = CLI_WRAPPER_MARKER,
        flag = CLI_WRAPPER_NODE_WARNING_FLAG,
    )
}

fn batch_path(value: &str) -> String {
    value.replace('%', "%%")
}

pub fn render_windows_cli_wrapper_content(node_path: &Path, entry_path: &Path) -> String {
    let node = batch_path(&node_path.to_string_lossy());
    let entry = batch_path(&entry_path.to_string_lossy());
    let bundle = batch_path(&runtime_bundle_root(entry_path));
    [
        "@echo off",
        "setlocal EnableExtensions DisableDelayedExpansion",
        &format!("rem Zy-Mail embedded CLI wrapper ({CLI_WRAPPER_MARKER})"),
        &format!("set \"ZYMAIL_NODE={node}\""),
        &format!("set \"ZYMAIL_ENTRY={entry}\""),
        &format!("set \"ZYMAIL_DESKTOP_BUNDLE_ROOT={bundle}\""),
        "set \"ERRORLEVEL=\"",
        "if not exist \"%ZYMAIL_ENTRY%\" goto unavailable",
        "if not exist \"%ZYMAIL_NODE%\" goto unavailable",
        "\"%ZYMAIL_NODE%\" --version >nul 2>&1",
        "if not errorlevel 1 goto run",
        "goto unavailable",
        ":run",
        &format!("\"%ZYMAIL_NODE%\" {CLI_WRAPPER_NODE_WARNING_FLAG} \"%ZYMAIL_ENTRY%\" %*"),
        "exit /b %ERRORLEVEL%",
        ":unavailable",
        ">&2 echo zy-mail runtime is unavailable; reopen the Zy-Mail app to renew the CLI wrapper.",
        "exit /b 127",
        "",
    ]
    .join("\r\n")
}

pub fn render_cli_wrapper_content(context: &CliInstallContext) -> String {
    #[cfg(windows)]
    {
        render_windows_cli_wrapper_content(&context.node_path, &context.entry_path)
    }
    #[cfg(not(windows))]
    {
        render_unix_cli_wrapper_content(&context.node_path, &context.entry_path)
    }
}

fn now_epoch_seconds() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

fn random_token() -> String {
    let mut bytes = [0u8; 8];
    if getrandom::getrandom(&mut bytes).is_err() {
        return format!("{}-{}", std::process::id(), now_epoch_seconds());
    }
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn write_atomic(
    target: &Path,
    bytes: &[u8],
    unix_mode: Option<u32>,
) -> Result<(), CliWrapperError> {
    #[cfg(not(unix))]
    let _ = unix_mode;
    let parent = target.parent().ok_or_else(|| {
        CliWrapperError::new("CLI_WRAPPER_WRITE_FAILED", "invalid CLI wrapper path")
    })?;
    fs::create_dir_all(parent).map_err(|error| {
        CliWrapperError::new(
            "CLI_WRAPPER_WRITE_FAILED",
            format!("cannot create CLI wrapper directory: {error}"),
        )
    })?;
    let file_name = target
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| "zy-mail".to_string());
    let staging = parent.join(format!(
        ".{file_name}.{}.{}.tmp",
        std::process::id(),
        random_token()
    ));
    let written = (|| -> std::io::Result<()> {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        if let Some(mode) = unix_mode {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(mode);
        }
        let mut file = options.open(&staging)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        #[cfg(unix)]
        if let Some(mode) = unix_mode {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&staging, fs::Permissions::from_mode(mode))?;
        }
        Ok(())
    })();
    if let Err(error) = written {
        let _ = fs::remove_file(&staging);
        return Err(CliWrapperError::new(
            "CLI_WRAPPER_WRITE_FAILED",
            format!("cannot write CLI wrapper staging file: {error}"),
        ));
    }
    if let Err(error) = fs::rename(&staging, target) {
        let _ = fs::remove_file(&staging);
        return Err(CliWrapperError::new(
            "CLI_WRAPPER_WRITE_FAILED",
            format!("cannot replace CLI wrapper: {error}"),
        ));
    }
    Ok(())
}

fn read_metadata(
    context: &CliInstallContext,
) -> Result<Option<CliWrapperMetadata>, CliWrapperError> {
    match fs::symlink_metadata(&context.metadata_path) {
        Ok(meta) => {
            if !meta.file_type().is_file() {
                return Err(CliWrapperError::new(
                    "CLI_WRAPPER_CORRUPT",
                    "CLI wrapper metadata path is not a regular file",
                ));
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(CliWrapperError::new(
                "CLI_WRAPPER_CORRUPT",
                format!("cannot inspect CLI wrapper metadata: {error}"),
            ));
        }
    }
    let bytes = fs::read(&context.metadata_path).map_err(|error| {
        CliWrapperError::new(
            "CLI_WRAPPER_CORRUPT",
            format!("cannot read CLI wrapper metadata: {error}"),
        )
    })?;
    let metadata: CliWrapperMetadata = serde_json::from_slice(&bytes).map_err(|error| {
        CliWrapperError::new(
            "CLI_WRAPPER_CORRUPT",
            format!("CLI wrapper metadata is invalid: {error}"),
        )
    })?;
    if metadata.schema_version != CLI_WRAPPER_SCHEMA_VERSION {
        return Err(CliWrapperError::new(
            "CLI_WRAPPER_CORRUPT",
            format!(
                "unsupported CLI wrapper metadata schema {}",
                metadata.schema_version
            ),
        ));
    }
    if metadata.app_version.trim().is_empty()
        || metadata.wrapper_path.trim().is_empty()
        || metadata.node_path.trim().is_empty()
        || metadata.entry_path.trim().is_empty()
    {
        return Err(CliWrapperError::new(
            "CLI_WRAPPER_CORRUPT",
            "CLI wrapper metadata is missing required fields",
        ));
    }
    Ok(Some(metadata))
}

fn wrapper_has_marker(path: &Path) -> bool {
    fs::read_to_string(path)
        .map(|content| content.contains(CLI_WRAPPER_MARKER))
        .unwrap_or(false)
}

/// Recognize the known standalone CLI wrapper written by Zy-Mail's versioned
/// runtime installer. A desktop app may take this file over silently because
/// both entries invoke the same product, but every unrelated script remains a
/// protected conflict.
fn is_legacy_zymail_wrapper(path: &Path) -> bool {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return false;
    };
    if !metadata.file_type().is_file() || metadata.len() > MAX_LEGACY_WRAPPER_BYTES {
        return false;
    }
    let Ok(content) = fs::read_to_string(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        if !content.starts_with("#!/bin/sh\n") {
            return false;
        }
        let entry = content
            .lines()
            .find(|line| line.starts_with("ZYMAIL_ENTRY='"));
        let node = content
            .lines()
            .find(|line| line.starts_with("ZYMAIL_NODE='"));
        let exec = content.lines().any(|line| {
            line.starts_with("exec \"$ZYMAIL_NODE\"") && line.contains("\"$ZYMAIL_ENTRY\" \"$@\"")
        });
        let node_has_value = node
            .map(|line| line.len() > "ZYMAIL_NODE='".len() + 1 && line.ends_with('\''))
            .unwrap_or(false);
        let entry_is_product = entry
            .map(|line| line.contains("/node_modules/zymail/bin/zy-mail.js"))
            .unwrap_or(false);
        entry_is_product && node_has_value && exec && content.contains("command -v node")
    }
    #[cfg(windows)]
    {
        let normalized = content.replace("\r\n", "\n");
        normalized
            .lines()
            .any(|line| line.eq_ignore_ascii_case("@echo off"))
            && normalized
                .lines()
                .any(|line| line.starts_with("set \"ZYMAIL_NODE=") && line.ends_with('"'))
            && normalized.lines().any(|line| {
                line.starts_with("set \"ZYMAIL_ENTRY=")
                    && line
                        .to_ascii_lowercase()
                        .contains("\\node_modules\\zymail\\bin\\zy-mail.js\"")
            })
            && normalized.contains("%*")
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = content;
        false
    }
}

fn normalize_path_for_compare(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

#[cfg_attr(not(windows), allow(dead_code))]
fn normalize_windows_path_string(raw: &str) -> String {
    let mut s = raw.replace('/', "\\");
    if s.as_bytes()
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(br"\\?\UNC\"))
    {
        s = format!(r"\\{}", &s[8..]);
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        s = rest.to_string();
    }
    while s.len() > 1 && s.ends_with('\\') {
        let bytes = s.as_bytes();
        if bytes.len() == 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            break;
        }
        if s == r"\\" {
            break;
        }
        s.pop();
    }
    s
}

#[cfg(windows)]
fn paths_equal(left: &Path, right: &Path) -> bool {
    let left_raw = normalize_windows_path_string(&left.to_string_lossy());
    let right_raw = normalize_windows_path_string(&right.to_string_lossy());
    if left_raw.eq_ignore_ascii_case(&right_raw) {
        return true;
    }
    let left_canon = normalize_path_for_compare(left);
    let right_canon = normalize_path_for_compare(right);
    let left_norm = normalize_windows_path_string(&left_canon.to_string_lossy());
    let right_norm = normalize_windows_path_string(&right_canon.to_string_lossy());
    left_norm.eq_ignore_ascii_case(&right_norm)
}

#[cfg(not(windows))]
fn paths_equal(left: &Path, right: &Path) -> bool {
    if left == right {
        return true;
    }
    normalize_path_for_compare(left) == normalize_path_for_compare(right)
}

pub fn wrapper_dir_in_path(wrapper_dir: &Path) -> bool {
    let Some(path) = std::env::var_os("PATH") else {
        return false;
    };
    std::env::split_paths(&path).any(|entry| paths_equal(&entry, wrapper_dir))
}

fn metadata_matches_context(metadata: &CliWrapperMetadata, context: &CliInstallContext) -> bool {
    let wrapper = Path::new(&metadata.wrapper_path);
    let node = Path::new(&metadata.node_path);
    let entry = Path::new(&metadata.entry_path);
    metadata.app_version == context.app_version
        && paths_equal(wrapper, &context.wrapper_path)
        && paths_equal(node, &context.node_path)
        && paths_equal(entry, &context.entry_path)
        && node.exists()
        && entry.exists()
}

pub fn inspect_cli_wrapper(context: &CliInstallContext) -> CliWrapperStatus {
    let wrapper_path = context.wrapper_path.to_string_lossy().to_string();
    let wrapper_dir = context
        .wrapper_path
        .parent()
        .map(|dir| dir.to_string_lossy().to_string())
        .unwrap_or_default();
    let in_path = wrapper_dir_in_path(
        context
            .wrapper_path
            .parent()
            .unwrap_or_else(|| Path::new("")),
    );
    let current_app_version = context.app_version.clone();

    let file_meta = match fs::symlink_metadata(&context.wrapper_path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return CliWrapperStatus {
                state: CliWrapperState::NotInstalled,
                wrapper_path,
                wrapper_dir,
                in_path,
                metadata: None,
                current_app_version,
                detail: None,
            };
        }
        Err(error) => {
            return CliWrapperStatus {
                state: CliWrapperState::Conflict,
                wrapper_path,
                wrapper_dir,
                in_path,
                metadata: None,
                current_app_version,
                detail: Some(format!(
                    "cannot inspect existing zy-mail wrapper entry: {error}"
                )),
            };
        }
    };

    if file_meta.file_type().is_symlink() || !file_meta.file_type().is_file() {
        return CliWrapperStatus {
            state: CliWrapperState::Conflict,
            wrapper_path,
            wrapper_dir,
            in_path,
            metadata: None,
            current_app_version,
            detail: Some(
                "an existing zy-mail entry not owned by the desktop app was found; confirm an explicit replace".into(),
            ),
        };
    }

    if !wrapper_has_marker(&context.wrapper_path) {
        return CliWrapperStatus {
            state: CliWrapperState::Conflict,
            wrapper_path,
            wrapper_dir,
            in_path,
            metadata: None,
            current_app_version,
            detail: Some(
                "the zy-mail wrapper does not carry the desktop app marker; refusing to replace it automatically".into(),
            ),
        };
    }

    match read_metadata(context) {
        Ok(Some(metadata)) => {
            if metadata_matches_context(&metadata, context) {
                CliWrapperStatus {
                    state: CliWrapperState::Installed,
                    wrapper_path,
                    wrapper_dir,
                    in_path,
                    metadata: Some(metadata),
                    current_app_version,
                    detail: None,
                }
            } else {
                CliWrapperStatus {
                    state: CliWrapperState::NeedsRenewal,
                    wrapper_path,
                    wrapper_dir,
                    in_path,
                    metadata: Some(metadata),
                    current_app_version,
                    detail: Some("CLI wrapper is bound to a previous app version or path".into()),
                }
            }
        }
        Ok(None) => CliWrapperStatus {
            state: CliWrapperState::NeedsRenewal,
            wrapper_path,
            wrapper_dir,
            in_path,
            metadata: None,
            current_app_version,
            detail: Some("CLI wrapper metadata is missing".into()),
        },
        Err(error) => CliWrapperStatus {
            state: CliWrapperState::Corrupt,
            wrapper_path,
            wrapper_dir,
            in_path,
            metadata: None,
            current_app_version,
            detail: Some(error.message),
        },
    }
}

/// Converge the app-owned CLI wrapper during desktop startup.
///
/// Missing or stale app wrappers are installed/renewed. The known standalone
/// Zy-Mail wrapper is backed up by the normal conflict path and adopted. Any
/// unknown file is returned as a conflict without modification.
pub fn sync_cli_wrapper(context: &CliInstallContext) -> Result<CliWrapperStatus, CliWrapperError> {
    let before = inspect_cli_wrapper(context);
    match before.state {
        CliWrapperState::Installed
        | CliWrapperState::NotInstalled
        | CliWrapperState::NeedsRenewal => install_cli_wrapper(context, false),
        CliWrapperState::Conflict if is_legacy_zymail_wrapper(&context.wrapper_path) => {
            install_cli_wrapper(context, true)
        }
        CliWrapperState::Conflict => Ok(before),
        CliWrapperState::Corrupt => Err(CliWrapperError::new(
            "CLI_WRAPPER_CORRUPT",
            before
                .detail
                .unwrap_or_else(|| "CLI wrapper metadata is invalid".into()),
        )),
    }
}

fn backup_path_for(wrapper_path: &Path) -> PathBuf {
    let file_name = wrapper_path
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| "zy-mail".to_string());
    wrapper_path.with_file_name(format!("{file_name}.zymail-backup"))
}

fn metadata_for(context: &CliInstallContext) -> CliWrapperMetadata {
    CliWrapperMetadata {
        schema_version: CLI_WRAPPER_SCHEMA_VERSION,
        app_version: context.app_version.clone(),
        wrapper_path: context.wrapper_path.to_string_lossy().to_string(),
        node_path: context.node_path.to_string_lossy().to_string(),
        entry_path: context.entry_path.to_string_lossy().to_string(),
        app_executable_path: context.app_executable_path.to_string_lossy().to_string(),
        installed_at_epoch_seconds: now_epoch_seconds(),
    }
}

pub fn install_cli_wrapper(
    context: &CliInstallContext,
    force: bool,
) -> Result<CliWrapperStatus, CliWrapperError> {
    let before = inspect_cli_wrapper(context);
    if before.state == CliWrapperState::Installed {
        return Ok(before);
    }
    if before.state == CliWrapperState::Corrupt && !force {
        return Err(CliWrapperError::new(
            "CLI_WRAPPER_CORRUPT",
            before
                .detail
                .unwrap_or_else(|| "CLI wrapper metadata is invalid".into()),
        ));
    }
    if before.state == CliWrapperState::Conflict && !force {
        return Err(CliWrapperError::new(
            "CLI_WRAPPER_CONFLICT",
            "an existing zy-mail CLI is installed and was not created by the desktop app; pass force=true only after explicit user confirmation",
        ));
    }
    let metadata = metadata_for(context);
    let metadata_bytes = serde_json::to_vec_pretty(&metadata).map_err(|error| {
        CliWrapperError::new(
            "CLI_WRAPPER_WRITE_FAILED",
            format!("cannot serialize CLI wrapper metadata: {error}"),
        )
    })?;

    let created_new_wrapper = before.state == CliWrapperState::NotInstalled;
    let mut moved_to_backup: Option<PathBuf> = None;
    let mut copied_to_backup: Option<PathBuf> = None;
    if (before.state == CliWrapperState::Conflict || before.state == CliWrapperState::Corrupt)
        && force
    {
        let backup = backup_path_for(&context.wrapper_path);
        match fs::symlink_metadata(&backup) {
            Ok(meta) => {
                let remove_res = if meta.file_type().is_dir() {
                    fs::remove_dir_all(&backup)
                } else {
                    fs::remove_file(&backup).or_else(|_| fs::remove_dir(&backup))
                };
                if let Err(error) = remove_res {
                    return Err(CliWrapperError::new(
                        "CLI_WRAPPER_WRITE_FAILED",
                        format!("cannot clean existing CLI backup before replacing it: {error}"),
                    ));
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(CliWrapperError::new(
                    "CLI_WRAPPER_WRITE_FAILED",
                    format!("cannot inspect existing CLI backup: {error}"),
                ));
            }
        }
        let existing_meta = fs::symlink_metadata(&context.wrapper_path).map_err(|error| {
            CliWrapperError::new(
                "CLI_WRAPPER_WRITE_FAILED",
                format!("cannot inspect the existing CLI before replacing it: {error}"),
            )
        })?;
        if existing_meta.file_type().is_file() {
            fs::copy(&context.wrapper_path, &backup).map_err(|error| {
                CliWrapperError::new(
                    "CLI_WRAPPER_WRITE_FAILED",
                    format!("cannot back up the existing CLI before replacing it: {error}"),
                )
            })?;
            copied_to_backup = Some(backup);
        } else {
            // Symlinks (including dangling symlinks) and non-regular entries must be
            // moved with rename so symlink targets are never dereferenced.
            fs::rename(&context.wrapper_path, &backup).map_err(|error| {
                CliWrapperError::new(
                    "CLI_WRAPPER_WRITE_FAILED",
                    format!("cannot back up the existing CLI before replacing it: {error}"),
                )
            })?;
            moved_to_backup = Some(backup);
        }
    }

    let rollback_wrapper = |moved: Option<PathBuf>, copied: Option<PathBuf>, created_new: bool| {
        if let Some(backup) = moved.or(copied) {
            let _ = fs::remove_file(&context.wrapper_path);
            let _ = fs::rename(&backup, &context.wrapper_path);
        } else if created_new {
            let _ = fs::remove_file(&context.wrapper_path);
        }
    };

    let content = render_cli_wrapper_content(context);
    if let Err(error) = write_atomic(&context.wrapper_path, content.as_bytes(), Some(0o755)) {
        if let Some(backup) = moved_to_backup {
            let _ = fs::rename(&backup, &context.wrapper_path);
        } else if let Some(backup) = copied_to_backup {
            let _ = fs::remove_file(&backup);
        }
        return Err(error);
    }

    let mut moved_metadata_dir: Option<(PathBuf, bool)> = None;
    if force {
        if let Ok(meta) = fs::symlink_metadata(&context.metadata_path) {
            if !meta.file_type().is_file() {
                let was_dir = meta.file_type().is_dir();
                let dir_backup = context.metadata_path.with_file_name(format!(
                    ".{}.{}.{}.dir-backup",
                    CLI_WRAPPER_METADATA_FILE,
                    std::process::id(),
                    random_token()
                ));
                if let Err(error) = fs::rename(&context.metadata_path, &dir_backup) {
                    rollback_wrapper(moved_to_backup, copied_to_backup, created_new_wrapper);
                    return Err(CliWrapperError::new(
                        "CLI_WRAPPER_WRITE_FAILED",
                        format!("cannot clear non-file entry at CLI wrapper metadata path: {error}"),
                    ));
                }
                moved_metadata_dir = Some((dir_backup, was_dir));
            }
        }
    }

    if let Err(error) = write_atomic(&context.metadata_path, &metadata_bytes, Some(0o600)) {
        if let Some((dir_backup, _was_dir)) = moved_metadata_dir {
            let _ = fs::rename(&dir_backup, &context.metadata_path);
        }
        rollback_wrapper(moved_to_backup, copied_to_backup, created_new_wrapper);
        return Err(error);
    }
    if let Some((dir_backup, was_dir)) = moved_metadata_dir {
        if was_dir {
            let _ = fs::remove_dir_all(&dir_backup);
        } else {
            let _ = fs::remove_file(&dir_backup).or_else(|_| fs::remove_dir(&dir_backup));
        }
    }

    Ok(inspect_cli_wrapper(context))
}

pub fn renew_cli_wrapper(context: &CliInstallContext) -> Result<CliWrapperStatus, CliWrapperError> {
    let before = inspect_cli_wrapper(context);
    match before.state {
        CliWrapperState::Installed => Ok(before),
        CliWrapperState::NeedsRenewal => install_cli_wrapper(context, false),
        CliWrapperState::Conflict => Err(CliWrapperError::new(
            "CLI_WRAPPER_CONFLICT",
            "the existing zy-mail CLI was not created by the desktop app; refusing to renew it",
        )),
        CliWrapperState::Corrupt => Err(CliWrapperError::new(
            "CLI_WRAPPER_CORRUPT",
            before
                .detail
                .unwrap_or_else(|| "CLI wrapper metadata is invalid".into()),
        )),
        CliWrapperState::NotInstalled => Err(CliWrapperError::new(
            "CLI_WRAPPER_NOT_INSTALLED",
            "no desktop-app CLI wrapper is installed",
        )),
    }
}

pub fn uninstall_cli_wrapper(
    context: &CliInstallContext,
) -> Result<CliWrapperStatus, CliWrapperError> {
    let before = inspect_cli_wrapper(context);
    match before.state {
        CliWrapperState::NotInstalled => Ok(before),
        CliWrapperState::Conflict => Err(CliWrapperError::new(
            "CLI_WRAPPER_CONFLICT",
            "refusing to remove a zy-mail CLI that was not created by the desktop app",
        )),
        CliWrapperState::Corrupt => Err(CliWrapperError::new(
            "CLI_WRAPPER_CORRUPT",
            before
                .detail
                .unwrap_or_else(|| "CLI wrapper metadata is invalid".into()),
        )),
        CliWrapperState::Installed | CliWrapperState::NeedsRenewal => {
            if context.wrapper_path.exists() && !wrapper_has_marker(&context.wrapper_path) {
                return Err(CliWrapperError::new(
                    "CLI_WRAPPER_CONFLICT",
                    "refusing to remove a zy-mail CLI that was not created by the desktop app",
                ));
            }
            if context.wrapper_path.exists() {
                fs::remove_file(&context.wrapper_path).map_err(|error| {
                    CliWrapperError::new(
                        "CLI_WRAPPER_WRITE_FAILED",
                        format!("cannot remove CLI wrapper: {error}"),
                    )
                })?;
            }
            if context.metadata_path.exists() {
                fs::remove_file(&context.metadata_path).map_err(|error| {
                    CliWrapperError::new(
                        "CLI_WRAPPER_WRITE_FAILED",
                        format!("cannot remove CLI wrapper metadata: {error}"),
                    )
                })?;
            }
            Ok(inspect_cli_wrapper(context))
        }
    }
}

#[cfg(not(windows))]
fn profile_block(bin_dir: &Path) -> String {
    let quoted = shell_single_quote(&bin_dir.to_string_lossy());
    format!(
        "{start}\ncase \":$PATH:\" in\n  *:{pattern}:*) ;;\n  *) export PATH={quoted}:\"$PATH\" ;;\nesac\n{end}\n",
        start = CLI_WRAPPER_PROFILE_START,
        end = CLI_WRAPPER_PROFILE_END,
        pattern = quoted,
        quoted = quoted,
    )
}

#[cfg(not(windows))]
fn fish_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\\', "\\\\").replace('\'', "\\'"))
}

#[cfg(not(windows))]
fn fish_profile_block(bin_dir: &Path) -> String {
    let quoted = fish_single_quote(&bin_dir.to_string_lossy());
    format!(
        "{start}\nif type -q fish_add_path\n    fish_add_path --global --prepend {quoted}\nelse\n    contains {quoted} $PATH; or set -gx PATH {quoted} $PATH\nend\n{end}\n",
        start = CLI_WRAPPER_PROFILE_START,
        end = CLI_WRAPPER_PROFILE_END,
        quoted = quoted,
    )
}

#[cfg(not(windows))]
fn profile_block_for_shell(shell: Option<&str>, bin_dir: &Path) -> String {
    let name = shell
        .and_then(|value| Path::new(value).file_name())
        .and_then(|name| name.to_str())
        .unwrap_or("");
    if name == "fish" {
        fish_profile_block(bin_dir)
    } else {
        profile_block(bin_dir)
    }
}

#[cfg(not(windows))]
fn unix_profile_paths(home: &Path, shell: Option<&str>) -> Vec<PathBuf> {
    let name = shell
        .and_then(|value| Path::new(value).file_name())
        .and_then(|name| name.to_str())
        .unwrap_or("");
    if name == "zsh" {
        vec![home.join(".zprofile"), home.join(".zshrc")]
    } else if name == "bash" {
        let login = if home.join(".bash_profile").exists() {
            home.join(".bash_profile")
        } else {
            home.join(".profile")
        };
        vec![login, home.join(".bashrc")]
    } else if name == "fish" {
        vec![home.join(".config").join("fish").join("config.fish")]
    } else {
        vec![home.join(".profile")]
    }
}

#[cfg(not(windows))]
fn ensure_unix_profiles(
    home: &Path,
    shell: Option<&str>,
    bin_dir: &Path,
) -> Result<Vec<PathBuf>, CliWrapperError> {
    let mut updated = Vec::new();
    for profile in unix_profile_paths(home, shell) {
        let existing = fs::read_to_string(&profile).unwrap_or_default();
        if existing.contains(CLI_WRAPPER_PROFILE_START) {
            continue;
        }
        let mut next = existing;
        if !next.is_empty() && !next.ends_with('\n') {
            next.push('\n');
        }
        next.push_str(&profile_block_for_shell(shell, bin_dir));
        if let Some(parent) = profile.parent() {
            fs::create_dir_all(parent).map_err(|error| {
                CliWrapperError::new(
                    "CLI_WRAPPER_PATH_UPDATE_FAILED",
                    format!("cannot create shell profile directory: {error}"),
                )
            })?;
        }
        let bytes = next.as_bytes();
        let staging = profile.with_extension(format!("zymail-{}.tmp", random_token()));
        fs::write(&staging, bytes).map_err(|error| {
            CliWrapperError::new(
                "CLI_WRAPPER_PATH_UPDATE_FAILED",
                format!("cannot write shell profile staging file: {error}"),
            )
        })?;
        fs::rename(&staging, &profile).map_err(|error| {
            let _ = fs::remove_file(&staging);
            CliWrapperError::new(
                "CLI_WRAPPER_PATH_UPDATE_FAILED",
                format!("cannot update shell profile: {error}"),
            )
        })?;
        updated.push(profile);
    }
    Ok(updated)
}

#[cfg(windows)]
fn ensure_windows_user_path(bin_dir: &Path) -> Result<bool, CliWrapperError> {
    use std::process::Command;
    let bin = bin_dir.to_string_lossy().to_string();
    let read = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-Command",
            "$v = [Environment]::GetEnvironmentVariable('Path', 'User'); if ($null -ne $v) { $b = [System.Text.UTF8Encoding]::new($false).GetBytes([string]$v); $s = [Console]::OpenStandardOutput(); $s.Write($b, 0, $b.Length); $s.Flush() }",
        ])
        .output()
        .map_err(|error| {
            CliWrapperError::new(
                "CLI_WRAPPER_PATH_UPDATE_FAILED",
                format!("cannot read the Windows user PATH: {error}"),
            )
        })?;
    if !read.status.success() {
        return Err(CliWrapperError::new(
            "CLI_WRAPPER_PATH_UPDATE_FAILED",
            "cannot read the Windows user PATH",
        ));
    }
    let current = String::from_utf8(read.stdout).map_err(|error| {
        CliWrapperError::new(
            "CLI_WRAPPER_PATH_UPDATE_FAILED",
            format!("Windows user PATH output is not valid UTF-8: {error}"),
        )
    })?;
    let entries: Vec<String> = current
        .split(';')
        .map(|entry| entry.trim().to_string())
        .filter(|entry| !entry.is_empty())
        .collect();
    let already = entries.iter().any(|entry| {
        entry.eq_ignore_ascii_case(&bin)
            || entry
                .trim_end_matches('\\')
                .eq_ignore_ascii_case(bin.trim_end_matches('\\'))
    });
    if already {
        return Ok(false);
    }
    let mut next = entries;
    next.push(bin);
    let next_value = next.join(";");
    let script = "[Environment]::SetEnvironmentVariable('Path', $env:ZYMAIL_USER_PATH_VALUE, 'User'); if ([Environment]::GetEnvironmentVariable('Path', 'User') -cne $env:ZYMAIL_USER_PATH_VALUE) { throw 'User PATH verification failed' }";
    let status = Command::new("powershell.exe")
        .args(["-NoProfile", "-Command", script])
        .env("ZYMAIL_USER_PATH_VALUE", next_value)
        .status()
        .map_err(|error| {
            CliWrapperError::new(
                "CLI_WRAPPER_PATH_UPDATE_FAILED",
                format!("cannot update the Windows user PATH: {error}"),
            )
        })?;
    if !status.success() {
        return Err(CliWrapperError::new(
            "CLI_WRAPPER_PATH_UPDATE_FAILED",
            "cannot persist the Windows user PATH",
        ));
    }
    Ok(true)
}

/// Add the wrapper directory to the current user's PATH.
///
/// On Unix this writes a guarded block into the user's shell profiles (the
/// same convention as the repository's installer). On Windows it appends the
/// directory to the HKCU user PATH through PowerShell, never a machine-wide
/// PATH and never requiring administrator rights.
pub fn ensure_cli_path(
    context: &CliInstallContext,
    home: &Path,
    shell: Option<&str>,
) -> Result<CliPathOutcome, CliWrapperError> {
    let bin_dir = context
        .wrapper_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .to_path_buf();
    #[cfg(windows)]
    {
        let _ = (home, shell);
        let changed = ensure_windows_user_path(&bin_dir)?;
        Ok(CliPathOutcome {
            in_path: true,
            changed,
            bin_dir: bin_dir.to_string_lossy().to_string(),
            profiles: vec![],
            detail: None,
        })
    }
    #[cfg(not(windows))]
    {
        let already_in_path = wrapper_dir_in_path(&bin_dir);
        let profiles = ensure_unix_profiles(home, shell, &bin_dir)?;
        Ok(CliPathOutcome {
            in_path: already_in_path || !profiles.is_empty(),
            changed: !profiles.is_empty(),
            bin_dir: bin_dir.to_string_lossy().to_string(),
            profiles: profiles
                .iter()
                .map(|path| path.to_string_lossy().to_string())
                .collect(),
            detail: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> tempfile::TempDir {
        tempfile::Builder::new()
            .prefix(&format!("zymail-cli-installer-{label}-"))
            .tempdir()
            .unwrap()
    }

    fn context_for(root: &Path) -> CliInstallContext {
        let wrapper_name = if cfg!(windows) {
            "zy-mail.cmd"
        } else {
            "zy-mail"
        };
        let node_name = if cfg!(windows) { "node.exe" } else { "node" };
        CliInstallContext {
            app_version: "2.0.0".into(),
            wrapper_path: root.join("bin").join(wrapper_name),
            metadata_path: root.join("data").join(CLI_WRAPPER_METADATA_FILE),
            node_path: root.join("app").join(node_name),
            entry_path: root.join("app").join("bin").join("zy-mail.js"),
            app_executable_path: root.join("app").join("Zy-Mail"),
        }
    }

    fn write_runtime(context: &CliInstallContext) {
        fs::create_dir_all(context.node_path.parent().unwrap()).unwrap();
        fs::create_dir_all(context.entry_path.parent().unwrap()).unwrap();
        fs::write(&context.entry_path, "// fake entry\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let node = "#!/bin/sh\nfor arg in \"$@\"; do\n  if [ \"$arg\" = \"--version\" ]; then echo \"v24.0.0\"; exit 0; fi\ndone\nprintf '%s\\n' \"$@\"\n";
            fs::write(&context.node_path, node).unwrap();
            fs::set_permissions(&context.node_path, fs::Permissions::from_mode(0o755)).unwrap();
        }
        #[cfg(windows)]
        {
            fs::write(&context.node_path, "@echo off\r\necho v24.0.0\r\n").unwrap();
        }
    }

    #[test]
    fn renders_platform_wrappers_with_marker_and_quoted_paths() {
        let unix = render_unix_cli_wrapper_content(
            Path::new("/opt/Zy Mail/node"),
            Path::new("/opt/Zy Mail/bin/zy-mail.js"),
        );
        assert!(unix.contains(CLI_WRAPPER_MARKER));
        assert!(unix.contains("ZYMAIL_NODE='/opt/Zy Mail/node'"));
        assert!(unix.contains("ZYMAIL_DESKTOP_BUNDLE_ROOT='/opt/Zy Mail'"));
        assert!(unix.contains(
            "exec \"$ZYMAIL_NODE\" --disable-warning=ExperimentalWarning \"$ZYMAIL_ENTRY\" \"$@\""
        ));
        let windows = render_windows_cli_wrapper_content(
            Path::new("C:\\Zy Mail\\%LOCALAPPDATA%\\node.exe"),
            Path::new("C:\\Zy Mail\\%LOCALAPPDATA%\\bin\\zy-mail.js"),
        );
        assert!(windows.contains("setlocal EnableExtensions DisableDelayedExpansion"));
        assert!(windows.contains("rem Zy-Mail embedded CLI wrapper"));
        assert!(windows.contains("set \"ZYMAIL_NODE=C:\\Zy Mail\\%%LOCALAPPDATA%%\\node.exe\""));
        assert!(windows.contains("set \"ZYMAIL_DESKTOP_BUNDLE_ROOT=C:\\Zy Mail\\%%LOCALAPPDATA%%\""));
        assert!(windows.contains("%*"));
        assert!(windows.contains("\r\n"));
    }

    #[test]
    fn normalizes_windows_path_strings_across_utf8_drive_and_unc_forms() {
        assert_eq!(normalize_windows_path_string(r"C:\小原\bin"), r"C:\小原\bin");
        assert_eq!(normalize_windows_path_string(r"D:\工具\bin\"), r"D:\工具\bin");
        assert_eq!(normalize_windows_path_string(r"C:\"), r"C:\");
        assert_eq!(normalize_windows_path_string(r"C:\Users\A\"), r"C:\Users\A");
        assert_eq!(normalize_windows_path_string("c:/users/a"), r"c:\users\a");
        assert_eq!(
            normalize_windows_path_string(r"\\?\C:\Users\A\"),
            r"C:\Users\A"
        );
        assert_eq!(
            normalize_windows_path_string(r"\\?\UNC\srv\share\dir\"),
            r"\\srv\share\dir"
        );
        // Ensure multi-byte UTF-8 near byte index 8 never panics.
        assert_eq!(normalize_windows_path_string(r"\\?\小原\bin\"), r"小原\bin");
        assert_eq!(
            normalize_windows_path_string(r"\\?\unc\srv\工具\"),
            r"\\srv\工具"
        );
    }

    #[test]
    fn install_is_atomic_idempotent_and_owned() {
        let root = temp_dir("install");
        let context = context_for(root.path());
        write_runtime(&context);
        assert_eq!(
            inspect_cli_wrapper(&context).state,
            CliWrapperState::NotInstalled
        );

        let status = install_cli_wrapper(&context, false).unwrap();
        assert_eq!(status.state, CliWrapperState::Installed);
        assert!(context.wrapper_path.exists());
        assert!(context.metadata_path.exists());
        let content = fs::read_to_string(&context.wrapper_path).unwrap();
        assert!(content.contains(CLI_WRAPPER_MARKER));
        let metadata = read_metadata(&context).unwrap().unwrap();
        assert_eq!(metadata.app_version, "2.0.0");
        assert_eq!(
            metadata.wrapper_path,
            context.wrapper_path.to_string_lossy()
        );
        let original_metadata = fs::read(&context.metadata_path).unwrap();

        let second = install_cli_wrapper(&context, false).unwrap();
        assert_eq!(second.state, CliWrapperState::Installed);
        assert_eq!(fs::read(&context.metadata_path).unwrap(), original_metadata);
    }

    #[test]
    fn conflict_is_protected_until_explicit_force() {
        let root = temp_dir("conflict");
        let context = context_for(root.path());
        write_runtime(&context);
        fs::create_dir_all(context.wrapper_path.parent().unwrap()).unwrap();
        fs::write(
            &context.wrapper_path,
            "#!/bin/sh\necho independent npm cli\n",
        )
        .unwrap();

        let status = inspect_cli_wrapper(&context);
        assert_eq!(status.state, CliWrapperState::Conflict);
        let error = install_cli_wrapper(&context, false).unwrap_err();
        assert_eq!(error.code, "CLI_WRAPPER_CONFLICT");
        assert_eq!(
            fs::read_to_string(&context.wrapper_path).unwrap(),
            "#!/bin/sh\necho independent npm cli\n"
        );

        let status = install_cli_wrapper(&context, true).unwrap();
        assert_eq!(status.state, CliWrapperState::Installed);
        let backup = backup_path_for(&context.wrapper_path);
        assert_eq!(
            fs::read_to_string(&backup).unwrap(),
            "#!/bin/sh\necho independent npm cli\n"
        );
    }

    #[test]
    fn renewal_tracks_app_version_and_path_changes() {
        let root = temp_dir("renew");
        let context = context_for(root.path());
        write_runtime(&context);
        install_cli_wrapper(&context, false).unwrap();

        let mut next = context.clone();
        next.app_version = "2.1.0".into();
        assert_eq!(
            inspect_cli_wrapper(&next).state,
            CliWrapperState::NeedsRenewal
        );
        let renewed = renew_cli_wrapper(&next).unwrap();
        assert_eq!(renewed.state, CliWrapperState::Installed);
        assert_eq!(read_metadata(&next).unwrap().unwrap().app_version, "2.1.0");

        let mut moved = next.clone();
        moved.node_path = root.path().join("moved").join("node");
        write_runtime(&moved);
        assert_eq!(
            inspect_cli_wrapper(&moved).state,
            CliWrapperState::NeedsRenewal
        );
        let renewed = renew_cli_wrapper(&moved).unwrap();
        assert_eq!(renewed.state, CliWrapperState::Installed);
        assert!(fs::read_to_string(&moved.wrapper_path)
            .unwrap()
            .contains(&moved.node_path.to_string_lossy().to_string()));
    }

    #[test]
    fn uninstall_cleans_owned_wrapper_and_refuses_foreign_files() {
        let root = temp_dir("uninstall");
        let context = context_for(root.path());
        write_runtime(&context);
        install_cli_wrapper(&context, false).unwrap();
        let after = uninstall_cli_wrapper(&context).unwrap();
        assert_eq!(after.state, CliWrapperState::NotInstalled);
        assert!(!context.wrapper_path.exists());
        assert!(!context.metadata_path.exists());
        assert_eq!(
            uninstall_cli_wrapper(&context).unwrap().state,
            CliWrapperState::NotInstalled
        );

        fs::write(&context.wrapper_path, "foreign zy-mail\n").unwrap();
        assert_eq!(
            inspect_cli_wrapper(&context).state,
            CliWrapperState::Conflict
        );
        let error = uninstall_cli_wrapper(&context).unwrap_err();
        assert_eq!(error.code, "CLI_WRAPPER_CONFLICT");
        assert!(context.wrapper_path.exists());
    }

    #[cfg(unix)]
    #[test]
    fn startup_sync_installs_missing_and_adopts_only_the_known_standalone_wrapper() {
        let root = temp_dir("startup-sync");
        let context = context_for(root.path());
        write_runtime(&context);

        let installed = sync_cli_wrapper(&context).unwrap();
        assert_eq!(installed.state, CliWrapperState::Installed);
        assert!(context.metadata_path.exists());

        let legacy_context = {
            let mut value = context.clone();
            value.wrapper_path = root.path().join("legacy-bin").join("zy-mail");
            value.metadata_path = root
                .path()
                .join("legacy-data")
                .join(CLI_WRAPPER_METADATA_FILE);
            value.entry_path = root
                .path()
                .join("app")
                .join("current")
                .join("node_modules")
                .join("zymail")
                .join("bin")
                .join("zy-mail.js");
            value
        };
        fs::create_dir_all(legacy_context.entry_path.parent().unwrap()).unwrap();
        fs::write(&legacy_context.entry_path, "// legacy entry\n").unwrap();
        fs::create_dir_all(legacy_context.wrapper_path.parent().unwrap()).unwrap();
        let legacy = format!(
            "#!/bin/sh\nZYMAIL_ENTRY='{}'\nZYMAIL_NODE='{}'\nif [ ! -x \"$ZYMAIL_NODE\" ] || ! \"$ZYMAIL_NODE\" --version >/dev/null 2>&1; then\n  ZYMAIL_NODE=$(command -v node 2>/dev/null || true)\nfi\nexec \"$ZYMAIL_NODE\" --disable-warning=ExperimentalWarning \"$ZYMAIL_ENTRY\" \"$@\"\n",
            legacy_context.entry_path.display(),
            legacy_context.node_path.display(),
        );
        fs::write(&legacy_context.wrapper_path, &legacy).unwrap();

        let adopted = sync_cli_wrapper(&legacy_context).unwrap();
        assert_eq!(adopted.state, CliWrapperState::Installed);
        assert!(fs::read_to_string(&legacy_context.wrapper_path)
            .unwrap()
            .contains(CLI_WRAPPER_MARKER));
        assert_eq!(
            fs::read_to_string(backup_path_for(&legacy_context.wrapper_path)).unwrap(),
            legacy
        );

        let foreign_context = {
            let mut value = context.clone();
            value.wrapper_path = root.path().join("foreign-bin").join("zy-mail");
            value.metadata_path = root
                .path()
                .join("foreign-data")
                .join(CLI_WRAPPER_METADATA_FILE);
            value
        };
        fs::create_dir_all(foreign_context.wrapper_path.parent().unwrap()).unwrap();
        fs::write(
            &foreign_context.wrapper_path,
            "#!/bin/sh\necho independent\n",
        )
        .unwrap();
        let foreign = sync_cli_wrapper(&foreign_context).unwrap();
        assert_eq!(foreign.state, CliWrapperState::Conflict);
        assert_eq!(
            fs::read_to_string(&foreign_context.wrapper_path).unwrap(),
            "#!/bin/sh\necho independent\n"
        );
        assert!(!foreign_context.metadata_path.exists());
    }

    #[test]
    fn metadata_without_the_app_marker_is_not_silently_overwritten() {
        let root = temp_dir("marker-conflict");
        let context = context_for(root.path());
        write_runtime(&context);
        install_cli_wrapper(&context, false).unwrap();
        fs::write(
            &context.wrapper_path,
            "#!/bin/sh\necho replaced by someone else\n",
        )
        .unwrap();

        assert_eq!(
            inspect_cli_wrapper(&context).state,
            CliWrapperState::Conflict
        );
        let status = sync_cli_wrapper(&context).unwrap();
        assert_eq!(status.state, CliWrapperState::Conflict);
        assert_eq!(
            fs::read_to_string(&context.wrapper_path).unwrap(),
            "#!/bin/sh\necho replaced by someone else\n"
        );
    }

    #[cfg(unix)]
    #[test]
    fn unix_profiles_receive_the_path_block_once() {
        let root = temp_dir("profiles");
        let home = root.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let context = context_for(root.path());
        let first = ensure_cli_path(&context, &home, Some("/bin/zsh")).unwrap();
        assert!(first.changed);
        assert_eq!(first.profiles.len(), 2);
        let zshrc = fs::read_to_string(home.join(".zshrc")).unwrap();
        assert!(zshrc.contains(CLI_WRAPPER_PROFILE_START));
        assert!(zshrc.contains("export PATH="));
        let second = ensure_cli_path(&context, &home, Some("/bin/zsh")).unwrap();
        assert!(!second.changed);
        assert_eq!(fs::read_to_string(home.join(".zshrc")).unwrap(), zshrc);
    }

    #[cfg(unix)]
    #[test]
    fn fish_receives_a_fish_native_path_block_once() {
        let root = temp_dir("fish-profile");
        let home = root.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let context = context_for(root.path());
        let first = ensure_cli_path(&context, &home, Some("/opt/homebrew/bin/fish")).unwrap();
        assert!(first.changed);
        assert_eq!(
            first.profiles,
            vec![home
                .join(".config")
                .join("fish")
                .join("config.fish")
                .to_string_lossy()
                .to_string()]
        );
        let config_path = home.join(".config").join("fish").join("config.fish");
        let config = fs::read_to_string(&config_path).unwrap();
        assert!(config.contains("fish_add_path --global --prepend"));
        assert!(config.contains("set -gx PATH"));
        assert!(!home.join(".zprofile").exists());
        let second = ensure_cli_path(&context, &home, Some("/opt/homebrew/bin/fish")).unwrap();
        assert!(!second.changed);
        assert_eq!(fs::read_to_string(config_path).unwrap(), config);
    }

    #[cfg(unix)]
    #[test]
    fn installed_wrapper_runs_version_and_query_help_without_path_node() {
        let root = temp_dir("execute");
        let context = context_for(root.path());
        write_runtime(&context);
        install_cli_wrapper(&context, false).unwrap();

        let output = std::process::Command::new(&context.wrapper_path)
            .arg("--version")
            .env_clear()
            .env("PATH", "")
            .output()
            .expect("wrapper should execute");
        assert!(
            output.status.success(),
            "stderr: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "v24.0.0");

        let output = std::process::Command::new(&context.wrapper_path)
            .args(["query", "--help"])
            .env_clear()
            .env("PATH", "")
            .output()
            .expect("wrapper should execute");
        assert!(
            output.status.success(),
            "stderr: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(stdout.contains("query"));
        assert!(stdout.contains("--help"));
    }

    #[test]
    fn missing_wrapper_returns_not_installed_even_when_metadata_is_corrupt() {
        let root = temp_dir("missing-wrapper-corrupt-meta");
        let context = context_for(root.path());
        write_runtime(&context);
        fs::create_dir_all(context.metadata_path.parent().unwrap()).unwrap();
        fs::write(&context.metadata_path, "{not-valid-json").unwrap();

        let status = inspect_cli_wrapper(&context);
        assert_eq!(status.state, CliWrapperState::NotInstalled);
        assert!(status.metadata.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn dangling_symlink_at_wrapper_path_returns_conflict() {
        use std::os::unix::fs::symlink;

        let root = temp_dir("dangling-symlink");
        let context = context_for(root.path());
        write_runtime(&context);
        fs::create_dir_all(context.wrapper_path.parent().unwrap()).unwrap();
        let nonexistent_target = root.path().join("deleted-external-zy-mail");
        symlink(&nonexistent_target, &context.wrapper_path).unwrap();

        let status = inspect_cli_wrapper(&context);
        assert_eq!(status.state, CliWrapperState::Conflict);

        // Even with corrupt metadata present, symlink_metadata short-circuits to Conflict.
        fs::create_dir_all(context.metadata_path.parent().unwrap()).unwrap();
        fs::write(&context.metadata_path, "{corrupt").unwrap();
        assert_eq!(
            inspect_cli_wrapper(&context).state,
            CliWrapperState::Conflict
        );
    }

    #[cfg(unix)]
    #[test]
    fn external_symlink_at_wrapper_path_returns_conflict() {
        use std::os::unix::fs::symlink;

        let root = temp_dir("external-symlink");
        let context = context_for(root.path());
        write_runtime(&context);
        fs::create_dir_all(context.wrapper_path.parent().unwrap()).unwrap();
        let external_target = root.path().join("external-zy-mail");
        // Even if the symlink target contains the marker, a symlink itself is never app-owned.
        fs::write(&external_target, render_cli_wrapper_content(&context)).unwrap();
        symlink(&external_target, &context.wrapper_path).unwrap();

        let status = inspect_cli_wrapper(&context);
        assert_eq!(status.state, CliWrapperState::Conflict);
    }

    #[test]
    fn marker_wrapper_without_metadata_returns_needs_renewal_and_sync_auto_heals() {
        let root = temp_dir("missing-meta-auto-heal");
        let context = context_for(root.path());
        write_runtime(&context);
        install_cli_wrapper(&context, false).unwrap();
        fs::remove_file(&context.metadata_path).unwrap();

        let status = inspect_cli_wrapper(&context);
        assert_eq!(status.state, CliWrapperState::NeedsRenewal);
        assert!(status.metadata.is_none());

        let healed = sync_cli_wrapper(&context).unwrap();
        assert_eq!(healed.state, CliWrapperState::Installed);
        assert!(context.metadata_path.exists());
        assert_eq!(
            read_metadata(&context).unwrap().unwrap().app_version,
            context.app_version
        );
    }

    #[test]
    fn marker_wrapper_with_corrupt_metadata_returns_corrupt_and_rebuilds_only_with_force() {
        let root = temp_dir("corrupt-meta-rebuild");
        let context = context_for(root.path());
        write_runtime(&context);
        install_cli_wrapper(&context, false).unwrap();
        let original_wrapper = fs::read_to_string(&context.wrapper_path).unwrap();

        // Invalid JSON -> Corrupt
        fs::write(&context.metadata_path, "{invalid json").unwrap();
        assert_eq!(inspect_cli_wrapper(&context).state, CliWrapperState::Corrupt);

        // Unsupported schemaVersion -> Corrupt
        fs::write(
            &context.metadata_path,
            r#"{"schemaVersion":99,"appVersion":"2.0.0","wrapperPath":"/a","nodePath":"/b","entryPath":"/c","installedAtEpochSeconds":1}"#,
        )
        .unwrap();
        assert_eq!(inspect_cli_wrapper(&context).state, CliWrapperState::Corrupt);

        // Empty required field -> Corrupt
        fs::write(
            &context.metadata_path,
            r#"{"schemaVersion":1,"appVersion":"","wrapperPath":"/a","nodePath":"/b","entryPath":"/c","installedAtEpochSeconds":1}"#,
        )
        .unwrap();
        assert_eq!(inspect_cli_wrapper(&context).state, CliWrapperState::Corrupt);

        // Startup sync and non-forced install both refuse Corrupt
        assert_eq!(
            sync_cli_wrapper(&context).unwrap_err().code,
            "CLI_WRAPPER_CORRUPT"
        );
        assert_eq!(
            install_cli_wrapper(&context, false).unwrap_err().code,
            "CLI_WRAPPER_CORRUPT"
        );

        // Forced install backs up the managed wrapper to .zymail-backup and rebuilds cleanly
        let rebuilt = install_cli_wrapper(&context, true).unwrap();
        assert_eq!(rebuilt.state, CliWrapperState::Installed);
        let backup = backup_path_for(&context.wrapper_path);
        assert_eq!(fs::read_to_string(&backup).unwrap(), original_wrapper);
        let metadata = read_metadata(&context).unwrap().unwrap();
        assert_eq!(metadata.schema_version, CLI_WRAPPER_SCHEMA_VERSION);
        assert_eq!(metadata.app_version, context.app_version);
        assert_eq!(
            metadata.wrapper_path,
            context.wrapper_path.to_string_lossy()
        );
    }

    #[cfg(unix)]
    #[test]
    fn force_install_replaces_dangling_symlink_and_preserves_it_in_backup() {
        use std::os::unix::fs::symlink;

        let root = temp_dir("force-dangling-symlink");
        let context = context_for(root.path());
        write_runtime(&context);
        fs::create_dir_all(context.wrapper_path.parent().unwrap()).unwrap();
        let nonexistent_target = root.path().join("deleted-external-zy-mail");
        symlink(&nonexistent_target, &context.wrapper_path).unwrap();

        assert_eq!(
            inspect_cli_wrapper(&context).state,
            CliWrapperState::Conflict
        );
        let status = install_cli_wrapper(&context, true).unwrap();
        assert_eq!(status.state, CliWrapperState::Installed);

        let wrapper_meta = fs::symlink_metadata(&context.wrapper_path).unwrap();
        assert!(wrapper_meta.file_type().is_file());
        assert!(fs::read_to_string(&context.wrapper_path)
            .unwrap()
            .contains(CLI_WRAPPER_MARKER));

        let backup = backup_path_for(&context.wrapper_path);
        let backup_meta = fs::symlink_metadata(&backup).unwrap();
        assert!(backup_meta.file_type().is_symlink());
        assert_eq!(fs::read_link(&backup).unwrap(), nonexistent_target);
    }

    #[cfg(unix)]
    #[test]
    fn force_install_replaces_external_valid_symlink_without_mutating_target() {
        use std::os::unix::fs::symlink;

        let root = temp_dir("force-valid-symlink");
        let context = context_for(root.path());
        write_runtime(&context);
        fs::create_dir_all(context.wrapper_path.parent().unwrap()).unwrap();
        let external_target = root.path().join("external-zy-mail");
        let external_body = "#!/bin/sh\necho external target\n";
        fs::write(&external_target, external_body).unwrap();
        symlink(&external_target, &context.wrapper_path).unwrap();

        // Also place a stale directory at the backup path to verify backup cleanup.
        let backup = backup_path_for(&context.wrapper_path);
        fs::create_dir_all(backup.join("nested")).unwrap();

        assert_eq!(
            inspect_cli_wrapper(&context).state,
            CliWrapperState::Conflict
        );
        let status = install_cli_wrapper(&context, true).unwrap();
        assert_eq!(status.state, CliWrapperState::Installed);

        let wrapper_meta = fs::symlink_metadata(&context.wrapper_path).unwrap();
        assert!(wrapper_meta.file_type().is_file());
        assert!(fs::read_to_string(&context.wrapper_path)
            .unwrap()
            .contains(CLI_WRAPPER_MARKER));

        let backup_meta = fs::symlink_metadata(&backup).unwrap();
        assert!(backup_meta.file_type().is_symlink());
        assert_eq!(fs::read_link(&backup).unwrap(), external_target);
        assert_eq!(fs::read_to_string(&external_target).unwrap(), external_body);
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_metadata_file_is_rejected_as_corrupt() {
        use std::os::unix::fs::symlink;

        let root = temp_dir("symlink-metadata");
        let context = context_for(root.path());
        write_runtime(&context);
        install_cli_wrapper(&context, false).unwrap();

        let external_meta = root.path().join("external-meta.json");
        fs::copy(&context.metadata_path, &external_meta).unwrap();
        fs::remove_file(&context.metadata_path).unwrap();
        symlink(&external_meta, &context.metadata_path).unwrap();

        assert_eq!(
            inspect_cli_wrapper(&context).state,
            CliWrapperState::Corrupt
        );
        assert_eq!(
            read_metadata(&context).unwrap_err().code,
            "CLI_WRAPPER_CORRUPT"
        );
    }

    #[cfg(unix)]
    #[test]
    fn force_install_over_symlinked_metadata_replaces_symlink_without_mutating_target() {
        use std::os::unix::fs::symlink;

        let root = temp_dir("force-symlink-metadata");
        let context = context_for(root.path());
        write_runtime(&context);
        install_cli_wrapper(&context, false).unwrap();

        let external_meta = root.path().join("external-meta-target.json");
        let external_body = "{\"sentinel\":\"do-not-mutate\"}\n";
        fs::write(&external_meta, external_body).unwrap();
        fs::remove_file(&context.metadata_path).unwrap();
        symlink(&external_meta, &context.metadata_path).unwrap();

        assert_eq!(
            inspect_cli_wrapper(&context).state,
            CliWrapperState::Corrupt
        );
        let status = install_cli_wrapper(&context, true).unwrap();
        assert_eq!(status.state, CliWrapperState::Installed);

        let meta_info = fs::symlink_metadata(&context.metadata_path).unwrap();
        assert!(meta_info.file_type().is_file());
        assert!(!meta_info.file_type().is_symlink());
        assert_eq!(fs::read_to_string(&external_meta).unwrap(), external_body);
        assert_eq!(
            read_metadata(&context).unwrap().unwrap().app_version,
            context.app_version
        );
    }

    #[test]
    fn missing_runtime_target_reports_needs_renewal_and_canonical_paths_match() {
        let root = temp_dir("missing-target-and-canonical");
        let context = context_for(root.path());
        write_runtime(&context);
        install_cli_wrapper(&context, false).unwrap();
        assert_eq!(
            inspect_cli_wrapper(&context).state,
            CliWrapperState::Installed
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let alias_root = temp_dir("canonical-alias");
            let alias_link = alias_root.path().join("linked-root");
            symlink(root.path(), &alias_link).unwrap();
            let aliased_context = CliInstallContext {
                app_version: context.app_version.clone(),
                wrapper_path: alias_link.join("bin").join("zy-mail"),
                metadata_path: context.metadata_path.clone(),
                node_path: alias_link.join("app").join("node"),
                entry_path: alias_link.join("app").join("bin").join("zy-mail.js"),
                app_executable_path: context.app_executable_path.clone(),
            };
            assert_eq!(
                inspect_cli_wrapper(&aliased_context).state,
                CliWrapperState::Installed
            );
        }

        // Removing the bundled entry target must flip Installed -> NeedsRenewal.
        fs::remove_file(&context.entry_path).unwrap();
        assert_eq!(
            inspect_cli_wrapper(&context).state,
            CliWrapperState::NeedsRenewal
        );
    }

    #[test]
    fn force_install_handles_directory_metadata_path_safely() {
        let root = temp_dir("dir-metadata");
        let context = context_for(root.path());
        write_runtime(&context);
        install_cli_wrapper(&context, false).unwrap();

        fs::remove_file(&context.metadata_path).unwrap();
        fs::create_dir_all(context.metadata_path.join("nested")).unwrap();
        fs::write(context.metadata_path.join("nested").join("junk.txt"), "x").unwrap();

        assert_eq!(
            inspect_cli_wrapper(&context).state,
            CliWrapperState::Corrupt
        );
        let status = install_cli_wrapper(&context, true).unwrap();
        assert_eq!(status.state, CliWrapperState::Installed);
        assert!(fs::symlink_metadata(&context.metadata_path)
            .unwrap()
            .file_type()
            .is_file());
    }

    #[cfg(unix)]
    #[test]
    fn force_install_restores_moved_wrapper_when_metadata_write_fails() {
        use std::os::unix::fs::symlink;

        let root = temp_dir("rollback-metadata-fail");
        let mut context = context_for(root.path());
        write_runtime(&context);
        fs::create_dir_all(context.wrapper_path.parent().unwrap()).unwrap();
        let external_target = root.path().join("external-cli");
        fs::write(&external_target, "#!/bin/sh\necho external\n").unwrap();
        symlink(&external_target, &context.wrapper_path).unwrap();

        // Point metadata_path inside a non-directory file parent so write_atomic fails reliably
        // even when running as root.
        let blocking_file = root.path().join("not-a-dir");
        fs::write(&blocking_file, "blocker").unwrap();
        context.metadata_path = blocking_file.join(CLI_WRAPPER_METADATA_FILE);

        let err = install_cli_wrapper(&context, true).unwrap_err();
        assert_eq!(err.code, "CLI_WRAPPER_WRITE_FAILED");

        // The original symlink wrapper must be restored back to wrapper_path.
        let restored_meta = fs::symlink_metadata(&context.wrapper_path).unwrap();
        assert!(restored_meta.file_type().is_symlink());
        assert_eq!(fs::read_link(&context.wrapper_path).unwrap(), external_target);
        assert!(fs::symlink_metadata(backup_path_for(&context.wrapper_path)).is_err());
    }

    #[test]
    fn force_install_restores_ordinary_file_wrapper_when_metadata_write_fails() {
        let root = temp_dir("rollback-ordinary-file");
        let mut context = context_for(root.path());
        write_runtime(&context);
        fs::create_dir_all(context.wrapper_path.parent().unwrap()).unwrap();
        let original = "#!/bin/sh\necho original independent cli\n";
        fs::write(&context.wrapper_path, original).unwrap();

        let blocking_file = root.path().join("not-a-dir");
        fs::write(&blocking_file, "blocker").unwrap();
        context.metadata_path = blocking_file.join(CLI_WRAPPER_METADATA_FILE);

        let err = install_cli_wrapper(&context, true).unwrap_err();
        assert_eq!(err.code, "CLI_WRAPPER_WRITE_FAILED");
        assert_eq!(fs::read_to_string(&context.wrapper_path).unwrap(), original);
        assert!(fs::symlink_metadata(backup_path_for(&context.wrapper_path)).is_err());
    }

    #[test]
    fn install_removes_new_wrapper_when_metadata_write_fails() {
        let root = temp_dir("rollback-not-installed");
        let mut context = context_for(root.path());
        write_runtime(&context);

        let blocking_file = root.path().join("not-a-dir");
        fs::write(&blocking_file, "blocker").unwrap();
        context.metadata_path = blocking_file.join(CLI_WRAPPER_METADATA_FILE);

        assert_eq!(
            inspect_cli_wrapper(&context).state,
            CliWrapperState::NotInstalled
        );
        let err = install_cli_wrapper(&context, false).unwrap_err();
        assert_eq!(err.code, "CLI_WRAPPER_WRITE_FAILED");
        assert!(!context.wrapper_path.exists());
    }
}
