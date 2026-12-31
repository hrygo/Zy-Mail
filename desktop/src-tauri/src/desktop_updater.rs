//! Native staged silent updater for the standalone desktop shell.
//!
//! Reuses the existing v2.x GitHub Release 8-asset layout (`latest.json` with
//! schema `zymail-release-latest-v1` + `SHA256SUMS` + native installers):
//!
//! 1. Silently checks `latest.json` and tag-pinned `SHA256SUMS` over HTTPS
//!    (loopback HTTP overrides are restricted to `debug_assertions` / `test`).
//! 2. Cross-verifies schema, version, byte sizes, and SHA-256 manifests.
//! 3. Streams the platform installer into `<local_dir>/updates/downloads/` and
//!    stages an extracted `.app` (macOS) or verified `.exe` (Windows) into
//!    `<local_dir>/updates/staged/<version>/` without touching the running app.
//! 4. Applies the staged update only after Sidecar shutdown — either on the
//!    user clicking "Restart to Update" (relaunch=true) or on `RunEvent::Exit`
//!    (relaunch=false).

use crate::desktop_preferences::DesktopPreferencesState;
use crate::ipc_server::now_epoch_ms;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File};
#[cfg(target_os = "windows")]
use std::io::Read;
use std::io::Write;
#[cfg(any(target_os = "macos", test))]
use std::path::Component;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, Runtime};
#[cfg(any(debug_assertions, test))]
use url::Url;

pub const DESKTOP_UPDATE_EVENT: &str = "desktop-update-state";
pub const UPDATE_SCHEMA_VERSION: u32 = 1;
pub const LATEST_SCHEMA: &str = "zymail-release-latest-v1";
pub const CHECKSUM_MANIFEST_NAME: &str = "SHA256SUMS";
pub const LATEST_METADATA_NAME: &str = "latest.json";
pub const UPDATER_STATE_FILE: &str = "updater-state.json";
pub const UPDATER_LOCK_FILE: &str = "updater.lock";
pub const DEFAULT_GITHUB_REPOSITORY: &str = "hrygo/Zy-Mail";
pub const EXPECTED_BUNDLE_IDENTIFIER: &str = "com.zymail.desktop";

pub const MAX_AUTO_APPLY_ATTEMPTS: u32 = 2;
pub const MAX_METADATA_BYTES: usize = 64 * 1024;
pub const MAX_INSTALLER_DOWNLOAD_BYTES: u64 = 256 * 1024 * 1024;
#[cfg(any(target_os = "macos", target_os = "windows"))]
const MAX_APPLY_LOG_BYTES: u64 = 256 * 1024;

const INITIAL_CHECK_DELAY: Duration = Duration::from_secs(20);
const PERIODIC_CHECK_INTERVAL: Duration = Duration::from_secs(4 * 60 * 60);
const FOCUS_CHECK_THROTTLE: Duration = Duration::from_secs(60 * 60);
const METADATA_TIMEOUT: Duration = Duration::from_secs(15);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(10 * 60);

const NATIVE_ASSET_NAMES: &[&str] = &[
    "Zy-Mail-aarch64.dmg",
    "Zy-Mail-x64-offline-setup.exe",
    "Zy-Mail-x64-setup.exe",
    "Zy-Mail-x64.dmg",
];

#[cfg(target_os = "macos")]
const MACOS_APPLY_SCRIPT: &str = r#"set -u
PID="$1"
TARGET="$2"
STAGED="$3"
BACKUP="$4"
RELAUNCH="$5"
MAX_WAIT="${6:-75}"

# Wait for the exiting desktop process to release handles (default max 15s).
i=0
while [ "$i" -lt "$MAX_WAIT" ]; do
  if ! kill -0 "$PID" 2>/dev/null; then
    break
  fi
  sleep 0.2
  i=$((i + 1))
done

if kill -0 "$PID" 2>/dev/null; then
  echo "updater: parent PID $PID still alive after wait timeout; aborting" >&2
  exit 13
fi

rm -rf "$BACKUP"
if [ -e "$TARGET" ]; then
  if ! mv "$TARGET" "$BACKUP"; then
    echo "updater: failed to move current app to backup" >&2
    exit 10
  fi
fi

if ! mv "$STAGED" "$TARGET"; then
  rm -rf "$TARGET"
  if ! ditto --noqtn "$STAGED" "$TARGET"; then
    echo "updater: failed to copy staged app into target" >&2
    rm -rf "$TARGET"
    if [ -e "$BACKUP" ]; then
      mv "$BACKUP" "$TARGET" || true
    fi
    exit 11
  fi
fi

if [ ! -e "$TARGET/Contents/Info.plist" ]; then
  echo "updater: swapped app missing Contents/Info.plist; rolling back" >&2
  rm -rf "$TARGET"
  if [ -e "$BACKUP" ]; then
    mv "$BACKUP" "$TARGET" || true
  fi
  exit 12
fi

rm -rf "$BACKUP" "$STAGED"
if [ "$RELAUNCH" = "1" ]; then
  open -n "$TARGET" || open "$TARGET" || true
fi
exit 0
"#;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum DesktopUpdatePhase {
    #[default]
    Idle,
    Checking,
    UpToDate,
    Available,
    Downloading,
    Staging,
    ReadyToRestart,
    Applying,
    Unsupported,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopUpdateSnapshot {
    pub schema_version: u32,
    pub phase: DesktopUpdatePhase,
    pub auto_update_enabled: bool,
    pub current_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub staged_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_checked_at_ms: Option<u64>,
    pub download_received_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download_total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unsupported_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    pub ready_to_restart: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedUpdateRecord {
    pub target_version: String,
    pub tag: String,
    pub asset_name: String,
    pub asset_sha256: String,
    pub asset_bytes: u64,
    pub release_url: String,
    pub staged_path: String,
    pub staged_at_ms: u64,
    #[serde(default)]
    pub apply_attempts: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PersistedUpdaterState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub staged: Option<StagedUpdateRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_attempt_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_attempt_sha256: Option<String>,
    #[serde(default)]
    pub failed_attempts: u32,
}

#[derive(Debug, Clone)]
pub struct ValidatedAsset {
    pub version: String,
    pub tag: String,
    pub name: String,
    pub bytes: u64,
    pub sha256: String,
    pub release_url: String,
    pub download_url: String,
}

struct UpdaterInner {
    snapshot: DesktopUpdateSnapshot,
    staged: Option<StagedUpdateRecord>,
    blocked_version: Option<String>,
    blocked_sha256: Option<String>,
    last_attempt_version: Option<String>,
    last_attempt_sha256: Option<String>,
    failed_attempts: u32,
}

pub struct DesktopUpdaterState {
    local_dir: PathBuf,
    current_version: String,
    started_at: Instant,
    inner: Mutex<UpdaterInner>,
    op_lock: Arc<tokio::sync::Mutex<()>>,
    init_lock: Mutex<bool>,
    initialized_done: AtomicBool,
    relaunch_on_exit: AtomicBool,
    apply_dispatched: AtomicBool,
    last_background_check: Mutex<Option<Instant>>,
    last_tray_ready: Mutex<Option<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
struct AssetDigest {
    name: String,
    bytes: u64,
    sha256: String,
}

#[derive(Debug, Deserialize)]
struct RawLatestDocument {
    schema: String,
    version: String,
    tag: String,
    source_revision: String,
    checksum_manifest: AssetDigest,
    assets: Vec<AssetDigest>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlatformKind {
    MacosArm64,
    MacosX64,
    WindowsX64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InstallTargetCheck {
    Writable(PathBuf),
    Unsupported(&'static str),
}

fn to_hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    to_hex_lower(&hasher.finalize())
}

#[cfg(target_os = "windows")]
fn sha256_file_hex(path: &Path) -> Result<(u64, String), String> {
    let mut file = File::open(path).map_err(|e| format!("无法读取文件：{e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("读取文件失败：{e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total = total.saturating_add(n as u64);
    }
    Ok((total, to_hex_lower(&hasher.finalize())))
}

fn is_lower_hex_of_len(value: &str, expected_len: usize) -> bool {
    value.len() == expected_len && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn parse_stable_num(part: &str) -> Result<u64, String> {
    if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("invalid semver component: {part}"));
    }
    if part.len() > 1 && part.starts_with('0') {
        return Err(format!("leading zero in semver component: {part}"));
    }
    part.parse::<u64>()
        .map_err(|_| format!("semver component overflow: {part}"))
}

pub fn parse_stable_semver(version: &str) -> Result<(u64, u64, u64), String> {
    let parts: Vec<&str> = version.split('.').collect();
    if parts.len() != 3 {
        return Err(format!("invalid stable version: {version}"));
    }
    Ok((
        parse_stable_num(parts[0])?,
        parse_stable_num(parts[1])?,
        parse_stable_num(parts[2])?,
    ))
}

pub fn compare_stable_semver(left: &str, right: &str) -> Result<std::cmp::Ordering, String> {
    Ok(parse_stable_semver(left)?.cmp(&parse_stable_semver(right)?))
}

pub fn parse_checksum_manifest(text: &str) -> Result<HashMap<String, String>, String> {
    if text.trim().is_empty() {
        return Err("SHA256SUMS is empty".to_string());
    }
    let mut map = HashMap::new();
    for raw_line in text.replace("\r\n", "\n").split('\n') {
        if raw_line.is_empty() {
            continue;
        }
        let Some((digest, name)) = raw_line.split_once("  ") else {
            return Err("malformed SHA256SUMS line".to_string());
        };
        if !is_lower_hex_of_len(digest, 64) {
            return Err("invalid sha256 digest in SHA256SUMS".to_string());
        }
        if name.is_empty()
            || name.contains('/')
            || name.contains('\\')
            || name.bytes().any(|b| b.is_ascii_whitespace())
        {
            return Err("invalid filename in SHA256SUMS".to_string());
        }
        if map.insert(name.to_string(), digest.to_string()).is_some() {
            return Err(format!("duplicate SHA256SUMS entry: {name}"));
        }
    }
    if map.is_empty() {
        return Err("SHA256SUMS contains no entries".to_string());
    }
    Ok(map)
}

fn expected_payload_names(version: &str) -> Vec<String> {
    let mut names: Vec<String> = NATIVE_ASSET_NAMES.iter().map(|s| (*s).to_string()).collect();
    names.push(format!("zymail-{version}.tgz"));
    names.push(format!("dsh-coremail-{version}.tgz"));
    names.sort();
    names
}

pub fn asset_name_for_platform(platform: PlatformKind) -> &'static str {
    match platform {
        PlatformKind::MacosArm64 => "Zy-Mail-aarch64.dmg",
        PlatformKind::MacosX64 => "Zy-Mail-x64.dmg",
        PlatformKind::WindowsX64 => "Zy-Mail-x64-setup.exe",
    }
}

pub fn current_platform_kind() -> Option<PlatformKind> {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        Some(PlatformKind::MacosArm64)
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        Some(PlatformKind::MacosX64)
    }
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        Some(PlatformKind::WindowsX64)
    }
    #[cfg(not(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64"),
        all(target_os = "windows", target_arch = "x86_64"),
    )))]
    {
        None
    }
}

fn is_loopback_host(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "localhost" | "[::1]" | "::1")
}

#[cfg(any(debug_assertions, test))]
fn validate_update_base_url(raw: &str, allow_loopback_http: bool) -> Result<String, String> {
    let parsed = Url::parse(raw).map_err(|_| "invalid update base URL".to_string())?;
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err("update base URL must not contain credentials, query, or fragment".to_string());
    }
    let normalized = parsed.as_str().trim_end_matches('/').to_string();
    if parsed.scheme() == "https" && parsed.host_str().is_some() {
        return Ok(normalized);
    }
    if allow_loopback_http
        && parsed.scheme() == "http"
        && parsed.host_str().is_some_and(is_loopback_host)
    {
        return Ok(normalized);
    }
    Err("update base URL must use https".to_string())
}

fn resolve_endpoints() -> Result<(String, Option<String>), String> {
    #[cfg(any(debug_assertions, test))]
    {
        if let Ok(custom) = std::env::var("ZYMAIL_DESKTOP_UPDATE_BASE_URL") {
            let trimmed = custom.trim();
            if !trimmed.is_empty() {
                let base = validate_update_base_url(trimmed, true)?;
                return Ok((base.clone(), Some(base)));
            }
        }
    }
    let latest = format!("https://github.com/{DEFAULT_GITHUB_REPOSITORY}/releases/latest/download");
    Ok((latest, None))
}

fn extract_latest_tag(latest_raw: &str) -> Result<String, String> {
    let raw: RawLatestDocument =
        serde_json::from_str(latest_raw).map_err(|_| "latest.json is not valid JSON".to_string())?;
    if raw.schema != LATEST_SCHEMA {
        return Err(format!("unexpected latest.json schema: {}", raw.schema));
    }
    let (major, _, _) = parse_stable_semver(&raw.version)?;
    if major < 2 {
        return Err("release version must be >= 2.0.0".to_string());
    }
    let expected_tag = format!("v{}", raw.version);
    if raw.tag != expected_tag {
        return Err(format!("tag mismatch: expected {expected_tag}"));
    }
    Ok(raw.tag)
}

pub fn validate_latest_and_select_asset(
    latest_raw: &str,
    checksum_raw: &str,
    platform: PlatformKind,
    override_download_base: Option<&str>,
) -> Result<ValidatedAsset, String> {
    let raw: RawLatestDocument =
        serde_json::from_str(latest_raw).map_err(|_| "latest.json is not valid JSON".to_string())?;
    if raw.schema != LATEST_SCHEMA {
        return Err(format!("unexpected latest.json schema: {}", raw.schema));
    }
    let (major, _, _) = parse_stable_semver(&raw.version)?;
    if major < 2 {
        return Err("release version must be >= 2.0.0".to_string());
    }
    let expected_tag = format!("v{}", raw.version);
    if raw.tag != expected_tag {
        return Err(format!("tag mismatch: expected {expected_tag}"));
    }
    if !is_lower_hex_of_len(&raw.source_revision, 40) {
        return Err("invalid source_revision".to_string());
    }
    if raw.checksum_manifest.name != CHECKSUM_MANIFEST_NAME
        || raw.checksum_manifest.bytes == 0
        || !is_lower_hex_of_len(&raw.checksum_manifest.sha256, 64)
    {
        return Err("invalid checksum_manifest metadata".to_string());
    }
    let checksum_bytes = checksum_raw.len() as u64;
    let checksum_sha = sha256_hex(checksum_raw.as_bytes());
    if checksum_bytes != raw.checksum_manifest.bytes || checksum_sha != raw.checksum_manifest.sha256
    {
        return Err("SHA256SUMS digest or size does not match latest.json".to_string());
    }

    let checksum_map = parse_checksum_manifest(checksum_raw)?;
    let expected_names = expected_payload_names(&raw.version);
    if raw.assets.len() != expected_names.len() || checksum_map.len() != expected_names.len() {
        return Err("assets list does not match the six-payload three-set release".to_string());
    }

    let mut by_name: HashMap<String, AssetDigest> = HashMap::new();
    for asset in raw.assets {
        if asset.name.is_empty()
            || asset.bytes == 0
            || !is_lower_hex_of_len(&asset.sha256, 64)
        {
            return Err("invalid asset entry in latest.json".to_string());
        }
        if by_name.contains_key(&asset.name) {
            return Err(format!("duplicate asset entry: {}", asset.name));
        }
        if checksum_map.get(&asset.name).map(String::as_str) != Some(asset.sha256.as_str()) {
            return Err(format!(
                "asset digest mismatch between latest.json and SHA256SUMS: {}",
                asset.name
            ));
        }
        by_name.insert(asset.name.clone(), asset);
    }

    for required in &expected_names {
        if !by_name.contains_key(required) || !checksum_map.contains_key(required) {
            return Err(format!("missing required payload asset: {required}"));
        }
    }

    let target_name = asset_name_for_platform(platform);
    let selected = by_name
        .remove(target_name)
        .ok_or_else(|| format!("missing platform asset: {target_name}"))?;

    let release_url = format!(
        "https://github.com/{DEFAULT_GITHUB_REPOSITORY}/releases/tag/{}",
        raw.tag
    );
    let download_base = match override_download_base {
        Some(base) => base.trim_end_matches('/').to_string(),
        None => format!(
            "https://github.com/{DEFAULT_GITHUB_REPOSITORY}/releases/download/{}",
            raw.tag
        ),
    };
    Ok(ValidatedAsset {
        version: raw.version,
        tag: raw.tag,
        name: selected.name,
        bytes: selected.bytes,
        sha256: selected.sha256,
        release_url,
        download_url: format!("{download_base}/{target_name}"),
    })
}

fn dir_is_writable(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    let mut nonce = [0u8; 8];
    let _ = getrandom::getrandom(&mut nonce);
    let probe = dir.join(format!(".zymail-update-probe-{}", to_hex_lower(&nonce)));
    match File::options()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

#[cfg(any(target_os = "macos", test))]
pub fn find_outermost_app_bundle(exe_path: &Path) -> Option<PathBuf> {
    let mut found = None;
    for ancestor in exe_path.ancestors() {
        if ancestor.extension().and_then(|e| e.to_str()) == Some("app") {
            found = Some(ancestor.to_path_buf());
        }
    }
    found
}

#[cfg(any(target_os = "macos", test))]
pub fn classify_macos_bundle_path(exe_path: &Path) -> InstallTargetCheck {
    let Some(app_bundle) = find_outermost_app_bundle(exe_path) else {
        return InstallTargetCheck::Unsupported("dev_build");
    };
    let normalized = app_bundle.to_string_lossy();
    if normalized.starts_with("/Volumes/") {
        return InstallTargetCheck::Unsupported("read_only_volume");
    }
    if normalized.contains("/AppTranslocation/") || normalized.starts_with("/private/var/folders/") {
        return InstallTargetCheck::Unsupported("app_translocated");
    }
    let Some(parent) = app_bundle.parent() else {
        return InstallTargetCheck::Unsupported("bundle_not_writable");
    };
    if !dir_is_writable(parent) {
        return InstallTargetCheck::Unsupported("bundle_not_writable");
    }
    let contents = app_bundle.join("Contents");
    if contents.is_dir() && !dir_is_writable(&contents) {
        return InstallTargetCheck::Unsupported("bundle_not_writable");
    }
    InstallTargetCheck::Writable(app_bundle)
}

#[cfg(any(target_os = "windows", test))]
pub fn classify_windows_install_path(exe_path: &Path) -> InstallTargetCheck {
    let lower = exe_path.to_string_lossy().to_ascii_lowercase();
    let segments: Vec<&str> = lower
        .split(['\\', '/'])
        .filter(|segment| !segment.is_empty())
        .collect();
    let is_dev_build = segments.windows(2).any(|w| {
        w[0] == "target" && matches!(w[1], "debug" | "release")
    }) || segments.windows(3).any(|w| {
        w[0] == "target" && matches!(w[2], "debug" | "release")
    });
    if is_dev_build {
        return InstallTargetCheck::Unsupported("dev_build");
    }
    let Some(parent) = exe_path.parent() else {
        return InstallTargetCheck::Unsupported("install_dir_not_writable");
    };
    if !dir_is_writable(parent) {
        return InstallTargetCheck::Unsupported("install_dir_not_writable");
    }
    InstallTargetCheck::Writable(parent.to_path_buf())
}

fn check_current_install_target() -> InstallTargetCheck {
    let Ok(exe) = std::env::current_exe() else {
        return InstallTargetCheck::Unsupported("exe_unavailable");
    };
    #[cfg(target_os = "macos")]
    {
        classify_macos_bundle_path(&exe)
    }
    #[cfg(target_os = "windows")]
    {
        classify_windows_install_path(&exe)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = exe;
        InstallTargetCheck::Unsupported("platform_unsupported")
    }
}

fn unsupported_reason_message(reason: &str) -> &'static str {
    match reason {
        "read_only_volume" => "当前从 DMG 只读卷运行，请先拖入「应用程序」后再开启自动静默升级。",
        "app_translocated" => "当前处于 macOS 隔离临时路径，请移入「应用程序」后重新打开。",
        "bundle_not_writable" | "install_dir_not_writable" => {
            "当前安装目录无写入权限，请从 GitHub Releases 手动下载替换。"
        }
        "dev_build" => "当前为开发构建，不执行原地自动升级。",
        _ => "当前运行环境不支持原地自动升级，请前往 GitHub Releases 手动更新。",
    }
}

fn updates_root_dir(local_dir: &Path) -> PathBuf {
    local_dir.join("updates")
}

fn state_file_path(local_dir: &Path) -> PathBuf {
    updates_root_dir(local_dir).join(UPDATER_STATE_FILE)
}

fn acquire_updater_file_lock(local_dir: &Path) -> Option<File> {
    let root = updates_root_dir(local_dir);
    fs::create_dir_all(&root).ok()?;
    let lock_path = root.join(UPDATER_LOCK_FILE);
    let file = File::options()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)
        .ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&lock_path, fs::Permissions::from_mode(0o600));
    }
    file.lock_exclusive().ok()?;
    Some(file)
}

fn write_atomic_private(path: &Path, content: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建更新目录：{e}"))?;
    }
    let tmp = path.with_extension("json.tmp");
    let mut file = File::create(&tmp).map_err(|e| format!("写入更新状态失败：{e}"))?;
    file.write_all(content)
        .map_err(|e| format!("写入更新状态失败：{e}"))?;
    file.sync_all()
        .map_err(|e| format!("刷新更新状态失败：{e}"))?;
    drop(file);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, path).map_err(|e| format!("提交更新状态失败：{e}"))?;
    Ok(())
}

fn read_persisted_state(local_dir: &Path) -> PersistedUpdaterState {
    let Ok(raw) = fs::read_to_string(state_file_path(local_dir)) else {
        return PersistedUpdaterState::default();
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return PersistedUpdaterState::default();
    };
    // Backward compatibility: older bare StagedUpdateRecord files carry `targetVersion` at root.
    if value.get("targetVersion").is_some() && value.get("staged").is_none() {
        let staged = serde_json::from_value::<StagedUpdateRecord>(value).ok();
        return PersistedUpdaterState {
            staged,
            ..PersistedUpdaterState::default()
        };
    }
    serde_json::from_value::<PersistedUpdaterState>(value).unwrap_or_default()
}

fn save_persisted_state(local_dir: &Path, state: &PersistedUpdaterState) -> Result<(), String> {
    let json = serde_json::to_vec_pretty(state).map_err(|e| format!("序列化更新状态失败：{e}"))?;
    write_atomic_private(&state_file_path(local_dir), &json)
}

fn remove_staged_and_downloads(local_dir: &Path) {
    let root = updates_root_dir(local_dir);
    let _ = fs::remove_dir_all(root.join("staged"));
    let _ = fs::remove_dir_all(root.join("downloads"));
}

#[cfg(target_os = "macos")]
fn cleanup_orphan_mounts(local_dir: &Path) {
    let root = updates_root_dir(local_dir);
    let Ok(entries) = fs::read_dir(&root) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        if !name.to_string_lossy().starts_with("mnt-") {
            continue;
        }
        let path = entry.path();
        if !fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir()) {
            continue;
        }
        let _ = Command::new("hdiutil")
            .args(["detach"])
            .arg(&path)
            .args(["-force", "-quiet"])
            .status();
        let _ = fs::remove_dir(&path);
    }
}

fn clear_updater_artifacts(local_dir: &Path) {
    #[cfg(target_os = "macos")]
    cleanup_orphan_mounts(local_dir);
    let root = updates_root_dir(local_dir);
    let _ = fs::remove_file(root.join(UPDATER_STATE_FILE));
    remove_staged_and_downloads(local_dir);
}

fn cleanup_stale_dirs(local_dir: &Path, keep_version: &str) {
    let staged_root = updates_root_dir(local_dir).join("staged");
    if let Ok(entries) = fs::read_dir(&staged_root) {
        for entry in entries.flatten() {
            if entry.file_name().to_string_lossy() != keep_version {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
    }
    let downloads_root = updates_root_dir(local_dir).join("downloads");
    let _ = fs::remove_dir_all(&downloads_root);
}

#[cfg(test)]
fn strip_xml_comments(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("<!--") {
        out.push_str(&rest[..start]);
        let after_start = &rest[start + 4..];
        if let Some(end) = after_start.find("-->") {
            rest = &after_start[end + 3..];
        } else {
            return out;
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
fn decode_xml_entities(input: &str) -> String {
    input
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

#[cfg(test)]
fn extract_plist_xml_string(plist_xml: &str, key: &str) -> Option<String> {
    let cleaned = strip_xml_comments(plist_xml);
    let needle = format!("<key>{key}</key>");
    let start = cleaned.find(&needle)?;
    let after_key = cleaned[start + needle.len()..].trim_start();
    let rest = after_key.strip_prefix("<string>")?;
    let end = rest.find("</string>")?;
    Some(decode_xml_entities(rest[..end].trim()))
}

#[cfg(target_os = "macos")]
fn read_info_plist_fields(plist_path: &Path) -> Result<(String, String, String), String> {
    let output = Command::new("plutil")
        .args(["-convert", "json", "-o", "-"])
        .arg(plist_path)
        .output()
        .map_err(|e| format!("解析 Info.plist 失败：{e}"))?;
    if !output.status.success() {
        return Err("plutil 解析 Info.plist 失败".to_string());
    }
    let value: serde_json::Value =
        serde_json::from_slice(&output.stdout).map_err(|_| "Info.plist JSON 解析失败".to_string())?;
    let obj = value
        .as_object()
        .ok_or_else(|| "Info.plist 顶层结构非字典".to_string())?;
    let bundle_id = obj
        .get("CFBundleIdentifier")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .ok_or_else(|| "暂存应用包缺少 CFBundleIdentifier".to_string())?;
    let bundle_ver = obj
        .get("CFBundleShortVersionString")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .ok_or_else(|| "暂存应用包缺少 CFBundleShortVersionString".to_string())?;
    let exec_name = obj
        .get("CFBundleExecutable")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .ok_or_else(|| "暂存应用包缺少 CFBundleExecutable".to_string())?;
    Ok((bundle_id, bundle_ver, exec_name))
}

#[cfg(all(not(target_os = "macos"), test))]
fn read_info_plist_fields(plist_path: &Path) -> Result<(String, String, String), String> {
    let bytes = fs::read(plist_path).map_err(|e| format!("读取 Info.plist 失败：{e}"))?;
    if bytes.starts_with(b"bplist") {
        return Err("当前平台无法解析二进制 Info.plist".to_string());
    }
    let xml = String::from_utf8(bytes).map_err(|_| "Info.plist 编码无效".to_string())?;
    let bundle_id = extract_plist_xml_string(&xml, "CFBundleIdentifier")
        .ok_or_else(|| "暂存应用包缺少 CFBundleIdentifier".to_string())?;
    let bundle_ver = extract_plist_xml_string(&xml, "CFBundleShortVersionString")
        .ok_or_else(|| "暂存应用包缺少 CFBundleShortVersionString".to_string())?;
    let exec_name = extract_plist_xml_string(&xml, "CFBundleExecutable")
        .ok_or_else(|| "暂存应用包缺少 CFBundleExecutable".to_string())?;
    Ok((bundle_id, bundle_ver, exec_name))
}

#[cfg(any(target_os = "macos", test))]
fn resolve_relative_symlink_within_root(
    canonical_root: &Path,
    start_dir: &Path,
    target: &Path,
    depth_remaining: u8,
) -> Result<PathBuf, String> {
    if depth_remaining == 0 {
        return Err("暂存应用包符号链接层级过深或存在循环".to_string());
    }
    if target.is_absolute() {
        return Err("暂存应用包包含不允许的绝对符号链接".to_string());
    }
    let mut current = start_dir.to_path_buf();
    for component in target.components() {
        match component {
            Component::CurDir => {}
            Component::RootDir | Component::Prefix(_) => {
                return Err("暂存应用包包含越界符号链接".to_string());
            }
            Component::ParentDir => {
                if current == canonical_root || !current.pop() || !current.starts_with(canonical_root)
                {
                    return Err("暂存应用包包含越界相对符号链接".to_string());
                }
            }
            Component::Normal(seg) => {
                current.push(seg);
                if let Ok(meta) = fs::symlink_metadata(&current) {
                    if meta.file_type().is_symlink() {
                        let mid_target = fs::read_link(&current)
                            .map_err(|e| format!("读取暂存应用包中间符号链接失败：{e}"))?;
                        current.pop();
                        current = resolve_relative_symlink_within_root(
                            canonical_root,
                            &current,
                            &mid_target,
                            depth_remaining - 1,
                        )?;
                    }
                }
            }
        }
    }
    if !current.starts_with(canonical_root) {
        return Err("暂存应用包包含链式越界符号链接".to_string());
    }
    Ok(current)
}

#[cfg(any(target_os = "macos", test))]
fn validate_staged_app_bundle(app_path: &Path, expected_version: &str) -> Result<(), String> {
    let canonical_root =
        fs::canonicalize(app_path).map_err(|e| format!("无法解析暂存应用包：{e}"))?;
    let contents_dir = canonical_root.join("Contents");
    let contents_meta =
        fs::symlink_metadata(&contents_dir).map_err(|_| "暂存的应用包缺少 Contents".to_string())?;
    if !contents_meta.is_dir() || contents_meta.file_type().is_symlink() {
        return Err("暂存的应用包 Contents 非常规目录".to_string());
    }
    let plist_path = contents_dir.join("Info.plist");
    let plist_meta =
        fs::symlink_metadata(&plist_path).map_err(|_| "暂存的应用包缺少 Contents/Info.plist".to_string())?;
    if !plist_meta.is_file() || plist_meta.file_type().is_symlink() {
        return Err("暂存的应用包 Info.plist 非常规文件".to_string());
    }
    let macos_dir = contents_dir.join("MacOS");
    let macos_meta =
        fs::symlink_metadata(&macos_dir).map_err(|_| "暂存的应用包缺少 Contents/MacOS".to_string())?;
    if !macos_meta.is_dir() || macos_meta.file_type().is_symlink() {
        return Err("暂存的应用包 Contents/MacOS 非目录".to_string());
    }

    let (bundle_id, bundle_ver, exec_name) = read_info_plist_fields(&plist_path)?;
    if bundle_id != EXPECTED_BUNDLE_IDENTIFIER {
        return Err(format!("暂存应用包标识不匹配：{bundle_id}"));
    }
    if bundle_ver != expected_version {
        return Err(format!(
            "暂存应用包版本不匹配：expected {expected_version}, got {bundle_ver}"
        ));
    }
    if exec_name.is_empty()
        || exec_name.contains('/')
        || exec_name.contains('\\')
        || exec_name.contains("..")
    {
        return Err("暂存应用包可执行文件名无效".to_string());
    }
    let exec_path = macos_dir.join(&exec_name);
    let exec_meta = fs::symlink_metadata(&exec_path)
        .map_err(|_| "暂存应用包缺少声明的可执行文件".to_string())?;
    if !exec_meta.is_file() || exec_meta.file_type().is_symlink() {
        return Err("暂存应用包主可执行文件非常规文件".to_string());
    }

    let mut stack = vec![canonical_root.clone()];
    while let Some(dir) = stack.pop() {
        let entries = fs::read_dir(&dir).map_err(|e| format!("扫描暂存应用包失败：{e}"))?;
        for entry_res in entries {
            let entry = entry_res.map_err(|e| format!("读取暂存应用包目录项失败：{e}"))?;
            let path = entry.path();
            let meta = fs::symlink_metadata(&path)
                .map_err(|e| format!("读取暂存应用包条目失败：{e}"))?;
            if meta.file_type().is_symlink() {
                let link_target = fs::read_link(&path)
                    .map_err(|e| format!("读取暂存应用包符号链接失败：{e}"))?;
                let parent = path.parent().unwrap_or(&canonical_root);
                let _ = resolve_relative_symlink_within_root(&canonical_root, parent, &link_target, 16)?;
            } else if meta.is_dir() {
                stack.push(path);
            }
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
#[derive(Debug, Clone, PartialEq, Eq)]
enum CodesignIdentity {
    Team(String),
    AdHoc,
}

#[cfg(target_os = "macos")]
fn inspect_codesign_identity(app_path: &Path) -> Result<CodesignIdentity, String> {
    let output = Command::new("codesign")
        .args(["-dvv"])
        .arg(app_path)
        .output()
        .map_err(|e| format!("执行 codesign 失败：{e}"))?;
    if !output.status.success() {
        return Err("读取应用代码签名信息失败".to_string());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let mut saw_adhoc = false;
    for line in stderr.lines() {
        if let Some(rest) = line.strip_prefix("TeamIdentifier=") {
            let trimmed = rest.trim();
            if trimmed == "not set" {
                return Ok(CodesignIdentity::AdHoc);
            }
            if !trimmed.is_empty() {
                return Ok(CodesignIdentity::Team(trimmed.to_string()));
            }
        }
        if line.contains("Signature=adhoc") {
            saw_adhoc = true;
        }
    }
    if saw_adhoc {
        Ok(CodesignIdentity::AdHoc)
    } else {
        Err("未能识别应用代码签名身份".to_string())
    }
}

#[cfg(target_os = "macos")]
fn verify_macos_codesign_continuity(staged_app: &Path) -> Result<(), String> {
    let Ok(exe) = std::env::current_exe() else {
        return Ok(());
    };
    let InstallTargetCheck::Writable(current_app) = classify_macos_bundle_path(&exe) else {
        return Ok(());
    };
    let expected_identity = inspect_codesign_identity(&current_app)?;
    let CodesignIdentity::Team(expected_team) = expected_identity else {
        // Explicitly verified ad-hoc signed local build: allow ad-hoc staged updates.
        return Ok(());
    };
    let verify = Command::new("codesign")
        .args(["--verify", "--deep", "--strict"])
        .arg(staged_app)
        .status()
        .map_err(|e| format!("校验新版应用签名失败：{e}"))?;
    if !verify.success() {
        return Err("暂存应用包代码签名校验未通过".to_string());
    }
    match inspect_codesign_identity(staged_app)? {
        CodesignIdentity::Team(staged_team) if staged_team == expected_team => Ok(()),
        CodesignIdentity::Team(_) => Err("暂存应用包签名团队与当前应用不一致".to_string()),
        CodesignIdentity::AdHoc => Err("暂存应用包缺少正式 TeamIdentifier".to_string()),
    }
}

fn verify_staged_artifact_on_disk(local_dir: &Path, record: &StagedUpdateRecord) -> bool {
    if parse_stable_semver(&record.target_version).is_err() {
        return false;
    }
    let staged_path = Path::new(&record.staged_path);
    let Ok(meta) = fs::symlink_metadata(staged_path) else {
        return false;
    };
    if meta.file_type().is_symlink() {
        return false;
    }
    let expected_dir = updates_root_dir(local_dir)
        .join("staged")
        .join(&record.target_version);
    let (Ok(canon_expected), Ok(canon_staged)) =
        (fs::canonicalize(&expected_dir), fs::canonicalize(staged_path))
    else {
        return false;
    };
    if canon_staged.parent() != Some(canon_expected.as_path()) {
        return false;
    }
    #[cfg(target_os = "macos")]
    {
        canon_staged.is_dir()
            && validate_staged_app_bundle(&canon_staged, &record.target_version).is_ok()
            && verify_macos_codesign_continuity(&canon_staged).is_ok()
    }
    #[cfg(target_os = "windows")]
    {
        if !canon_staged.is_file() {
            return false;
        }
        matches!(
            sha256_file_hex(&canon_staged),
            Ok((bytes, digest)) if bytes == record.asset_bytes && digest == record.asset_sha256
        )
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        canon_staged.exists()
    }
}

fn build_http_client(timeout: Duration, allow_loopback_http: bool) -> Result<reqwest::Client, String> {
    let redirect_policy = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= 10 {
            return attempt.error("too many redirects");
        }
        let target = attempt.url();
        let prev_was_https = attempt
            .previous()
            .last()
            .is_some_and(|u| u.scheme() == "https");
        if prev_was_https && target.scheme() != "https" {
            return attempt.error("refusing HTTPS downgrade redirect");
        }
        let is_allowed_http = allow_loopback_http
            && target.scheme() == "http"
            && target.host_str().is_some_and(is_loopback_host);
        if target.scheme() != "https" && !is_allowed_http {
            return attempt.error("disallowed redirect scheme");
        }
        attempt.follow()
    });
    reqwest::Client::builder()
        .timeout(timeout)
        .https_only(!allow_loopback_http)
        .redirect(redirect_policy)
        .user_agent(format!(
            "zy-mail-desktop/{}",
            env!("CARGO_PKG_VERSION")
        ))
        .build()
        .map_err(|e| format!("初始化更新网络客户端失败：{e}"))
}

async fn fetch_bounded_text(client: &reqwest::Client, url: &str) -> Result<String, String> {
    let mut response = client
        .get(url)
        .header(reqwest::header::CACHE_CONTROL, "no-cache")
        .send()
        .await
        .map_err(|e| format!("请求更新元数据失败：{e}"))?;
    if !response.status().is_success() {
        return Err(format!("更新元数据返回 HTTP {}", response.status().as_u16()));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("读取更新元数据失败：{e}"))?
    {
        if body.len().saturating_add(chunk.len()) > MAX_METADATA_BYTES {
            return Err("更新元数据超过大小上限".to_string());
        }
        body.extend_from_slice(&chunk);
    }
    if body.is_empty() {
        return Err("更新元数据为空".to_string());
    }
    String::from_utf8(body).map_err(|_| "更新元数据编码无效".to_string())
}

async fn download_and_verify_stream<F>(
    client: &reqwest::Client,
    asset: &ValidatedAsset,
    part_path: &Path,
    mut on_progress: F,
) -> Result<(), String>
where
    F: FnMut(u64, u64),
{
    if asset.bytes == 0 || asset.bytes > MAX_INSTALLER_DOWNLOAD_BYTES {
        return Err("更新包大小超出允许范围".to_string());
    }
    if let Some(parent) = part_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建下载目录失败：{e}"))?;
    }
    let _ = fs::remove_file(part_path);

    let mut response = client
        .get(&asset.download_url)
        .send()
        .await
        .map_err(|e| format!("下载更新包失败：{e}"))?;
    if !response.status().is_success() {
        return Err(format!("下载更新包返回 HTTP {}", response.status().as_u16()));
    }

    let mut file = File::create(part_path).map_err(|e| format!("创建临时下载文件失败：{e}"))?;
    let mut hasher = Sha256::new();
    let mut received: u64 = 0;

    let result: Result<(), String> = async {
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| format!("下载更新流中断：{e}"))?
        {
            received = received.saturating_add(chunk.len() as u64);
            if received > asset.bytes || received > MAX_INSTALLER_DOWNLOAD_BYTES {
                return Err("下载文件大小超过清单声明".to_string());
            }
            file.write_all(&chunk)
                .map_err(|e| format!("写入下载文件失败：{e}"))?;
            hasher.update(&chunk);
            on_progress(received, asset.bytes);
        }
        file.flush().map_err(|e| format!("刷新下载文件失败：{e}"))?;
        Ok(())
    }
    .await;
    drop(file);

    if let Err(err) = result {
        let _ = fs::remove_file(part_path);
        return Err(err);
    }

    let actual_sha = to_hex_lower(&hasher.finalize());
    if received != asset.bytes {
        let _ = fs::remove_file(part_path);
        return Err("下载文件字节数与清单不符".to_string());
    }
    if actual_sha != asset.sha256 {
        let _ = fs::remove_file(part_path);
        return Err("下载文件 SHA-256 校验失败".to_string());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
struct MountGuard {
    mount_point: PathBuf,
    active: bool,
}

#[cfg(target_os = "macos")]
impl Drop for MountGuard {
    fn drop(&mut self) {
        if self.active {
            let status = Command::new("hdiutil")
                .args(["detach"])
                .arg(&self.mount_point)
                .arg("-quiet")
                .status();
            if !status.is_ok_and(|s| s.success()) {
                let _ = Command::new("hdiutil")
                    .args(["detach"])
                    .arg(&self.mount_point)
                    .args(["-force", "-quiet"])
                    .status();
            }
        }
        let _ = fs::remove_dir(&self.mount_point);
    }
}

#[cfg(target_os = "macos")]
fn stage_macos_dmg(local_dir: &Path, dmg_path: &Path, version: &str) -> Result<PathBuf, String> {
    let mut nonce = [0u8; 8];
    let _ = getrandom::getrandom(&mut nonce);
    let mount_point = updates_root_dir(local_dir).join(format!("mnt-{}", to_hex_lower(&nonce)));
    fs::create_dir_all(&mount_point).map_err(|e| format!("创建临时挂载点失败：{e}"))?;

    let attach = Command::new("hdiutil")
        .args(["attach", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint"])
        .arg(&mount_point)
        .arg(dmg_path)
        .output()
        .map_err(|e| format!("执行 hdiutil 失败：{e}"))?;
    if !attach.status.success() {
        let _ = fs::remove_dir(&mount_point);
        return Err("挂载更新 DMG 失败".to_string());
    }
    let _guard = MountGuard {
        mount_point: mount_point.clone(),
        active: true,
    };

    let mut apps = Vec::new();
    for entry_res in fs::read_dir(&mount_point).map_err(|e| format!("读取 DMG 内容失败：{e}"))?
    {
        let entry = entry_res.map_err(|e| format!("读取 DMG 目录项失败：{e}"))?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)
            .map_err(|e| format!("读取 DMG 条目元信息失败：{e}"))?;
        if meta.is_dir()
            && !meta.file_type().is_symlink()
            && path.extension().and_then(|e| e.to_str()) == Some("app")
        {
            apps.push(path);
        }
    }
    if apps.len() != 1 {
        return Err(format!("DMG 内应用包数量异常：{}", apps.len()));
    }
    let source_app = &apps[0];
    let app_name = source_app
        .file_name()
        .ok_or_else(|| "无法读取应用包名称".to_string())?;

    let staged_version_dir = updates_root_dir(local_dir).join("staged").join(version);
    let _ = fs::remove_dir_all(&staged_version_dir);
    fs::create_dir_all(&staged_version_dir).map_err(|e| format!("创建暂存目录失败：{e}"))?;
    let staging_app = staged_version_dir.join(format!("{}.staging", app_name.to_string_lossy()));
    let final_app = staged_version_dir.join(app_name);

    let ditto = Command::new("ditto")
        .arg("--noqtn")
        .arg(source_app)
        .arg(&staging_app)
        .status()
        .map_err(|e| format!("解压更新包失败：{e}"))?;
    if !ditto.success() {
        let _ = fs::remove_dir_all(&staging_app);
        return Err("复制新版应用包到暂存区失败".to_string());
    }

    if let Err(err) = validate_staged_app_bundle(&staging_app, version)
        .and_then(|()| verify_macos_codesign_continuity(&staging_app))
    {
        let _ = fs::remove_dir_all(&staging_app);
        return Err(err);
    }

    fs::rename(&staging_app, &final_app).map_err(|e| {
        let _ = fs::remove_dir_all(&staging_app);
        format!("提交暂存应用包失败：{e}")
    })?;
    Ok(final_app)
}

#[cfg(target_os = "windows")]
fn stage_windows_installer(
    local_dir: &Path,
    part_path: &Path,
    version: &str,
    asset_name: &str,
) -> Result<PathBuf, String> {
    let staged_version_dir = updates_root_dir(local_dir).join("staged").join(version);
    let _ = fs::remove_dir_all(&staged_version_dir);
    fs::create_dir_all(&staged_version_dir).map_err(|e| format!("创建暂存目录失败：{e}"))?;
    let final_exe = staged_version_dir.join(asset_name);
    fs::rename(part_path, &final_exe).map_err(|e| format!("提交暂存安装包失败：{e}"))?;
    Ok(final_exe)
}

#[cfg(any(target_os = "windows", test))]
pub fn windows_nsis_args(relaunch: bool, target_dir: Option<&Path>) -> Vec<String> {
    let mut args = vec!["/S".to_string(), "/UPDATE".to_string()];
    if relaunch {
        args.push("/R".to_string());
    }
    if let Some(dir) = target_dir {
        let text = dir.to_string_lossy();
        if !text.is_empty()
            && !text.contains('"')
            && !text.contains('\r')
            && !text.contains('\n')
            && !text.contains('\0')
        {
            args.push(format!("/D={text}"));
        }
    }
    args
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn open_apply_log(local_dir: &Path) -> Option<File> {
    let logs_dir = local_dir.join("logs");
    fs::create_dir_all(&logs_dir).ok()?;
    let log_path = logs_dir.join("desktop-updater-apply.log");
    let truncate = fs::metadata(&log_path)
        .map(|m| m.len() > MAX_APPLY_LOG_BYTES)
        .unwrap_or(false);
    let file = File::options()
        .create(true)
        .write(true)
        .append(!truncate)
        .truncate(truncate)
        .open(&log_path)
        .ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&log_path, fs::Permissions::from_mode(0o600));
    }
    Some(file)
}

#[cfg(target_os = "macos")]
fn spawn_platform_applier(
    pid: u32,
    target_path: &Path,
    staged_path: &Path,
    relaunch: bool,
    local_dir: &Path,
) -> Result<(), String> {
    use std::os::unix::process::CommandExt;
    let parent = target_path
        .parent()
        .ok_or_else(|| "应用父目录不可用".to_string())?;
    let backup_path = parent.join(format!(
        ".{}.prev-{pid}",
        target_path
            .file_name()
            .map(|v| v.to_string_lossy().into_owned())
            .unwrap_or_else(|| "app".to_string())
    ));
    let stderr_stdio = open_apply_log(local_dir)
        .map(std::process::Stdio::from)
        .unwrap_or_else(std::process::Stdio::null);
    let mut cmd = Command::new("/bin/sh");
    cmd.arg("-c")
        .arg(MACOS_APPLY_SCRIPT)
        .arg("_")
        .arg(pid.to_string())
        .arg(target_path)
        .arg(staged_path)
        .arg(&backup_path)
        .arg(if relaunch { "1" } else { "0" })
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(stderr_stdio);
    // Detach into its own session so signals sent to the exiting parent process group
    // cannot interrupt the swap halfway between moving the old bundle and installing the new one.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    cmd.spawn()
        .map(|_| ())
        .map_err(|e| format!("启动更新替换进程失败：{e}"))
}

#[cfg(target_os = "windows")]
fn spawn_platform_applier(
    pid: u32,
    target_path: &Path,
    staged_path: &Path,
    relaunch: bool,
    local_dir: &Path,
) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let powershell = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .map(|root| root.join(r"System32\WindowsPowerShell\v1.0\powershell.exe"))
        .filter(|path| path.is_file())
        .unwrap_or_else(|| PathBuf::from("powershell.exe"));
    let stderr_stdio = open_apply_log(local_dir)
        .map(std::process::Stdio::from)
        .unwrap_or_else(std::process::Stdio::null);
    let nsis_args = windows_nsis_args(relaunch, Some(target_path)).join(" ");
    let wait_script = "\
$p = [int]$env:ZYMAIL_UPDATER_PID; \
$deadline = [DateTime]::UtcNow.AddSeconds(15); \
while ([DateTime]::UtcNow -lt $deadline) { \
  if (-not (Get-Process -Id $p -ErrorAction SilentlyContinue)) { break } \
  Start-Sleep -Milliseconds 200 \
}; \
if (Get-Process -Id $p -ErrorAction SilentlyContinue) { \
  [Console]::Error.WriteLine(\"updater: parent PID $p still alive after wait timeout; aborting\"); \
  exit 13 \
}; \
try { \
  $proc = Start-Process -FilePath $env:ZYMAIL_UPDATER_EXE -ArgumentList $env:ZYMAIL_UPDATER_ARGS -WindowStyle Hidden -Wait -PassThru; \
  if ($proc.ExitCode -ne 0) { \
    [Console]::Error.WriteLine(\"updater: NSIS exited with code $($proc.ExitCode)\"); \
    exit $proc.ExitCode \
  } \
} catch { \
  [Console]::Error.WriteLine(\"updater: $_\"); \
  exit 14 \
}";
    let mut cmd = Command::new(powershell);
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-Command",
        wait_script,
    ])
    .env("ZYMAIL_UPDATER_PID", pid.to_string())
    .env("ZYMAIL_UPDATER_EXE", staged_path)
    .env("ZYMAIL_UPDATER_ARGS", nsis_args)
    .creation_flags(CREATE_NO_WINDOW)
    .stdin(std::process::Stdio::null())
    .stdout(std::process::Stdio::null())
    .stderr(stderr_stdio);
    cmd.spawn()
        .map(|_| ())
        .map_err(|e| format!("启动静默安装包失败：{e}"))
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn spawn_platform_applier(
    _pid: u32,
    _target_path: &Path,
    _staged_path: &Path,
    _relaunch: bool,
    _local_dir: &Path,
) -> Result<(), String> {
    Err("当前平台不支持原生静默升级".to_string())
}

impl DesktopUpdaterState {
    /// Purely in-memory construction so secondary single-instance launches never
    /// touch or delete `updates/` before `tauri-plugin-single-instance` exits.
    pub fn new(local_dir: PathBuf, current_version: String) -> Self {
        Self {
            local_dir,
            current_version: current_version.clone(),
            started_at: Instant::now(),
            inner: Mutex::new(UpdaterInner {
                snapshot: DesktopUpdateSnapshot {
                    schema_version: UPDATE_SCHEMA_VERSION,
                    phase: DesktopUpdatePhase::Idle,
                    auto_update_enabled: true,
                    current_version,
                    target_version: None,
                    release_url: None,
                    staged_at_ms: None,
                    last_checked_at_ms: None,
                    download_received_bytes: 0,
                    download_total_bytes: None,
                    unsupported_reason: None,
                    error_message: None,
                    ready_to_restart: false,
                },
                staged: None,
                blocked_version: None,
                blocked_sha256: None,
                last_attempt_version: None,
                last_attempt_sha256: None,
                failed_attempts: 0,
            }),
            op_lock: Arc::new(tokio::sync::Mutex::new(())),
            init_lock: Mutex::new(false),
            initialized_done: AtomicBool::new(false),
            relaunch_on_exit: AtomicBool::new(false),
            apply_dispatched: AtomicBool::new(false),
            last_background_check: Mutex::new(None),
            last_tray_ready: Mutex::new(None),
        }
    }

    pub fn initialize_from_disk(&self) -> DesktopUpdateSnapshot {
        if self.initialized_done.load(Ordering::Acquire) {
            return self
                .inner
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .snapshot
                .clone();
        }
        // Hold init_lock across disk verification and inner state writeback so concurrent
        // callers wait for the fully initialized snapshot instead of observing premature Idle.
        let mut done = self.init_lock.lock().unwrap_or_else(|p| p.into_inner());
        if *done {
            return self
                .inner
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .snapshot
                .clone();
        }

        let _file_lock = acquire_updater_file_lock(&self.local_dir);
        #[cfg(target_os = "macos")]
        cleanup_orphan_mounts(&self.local_dir);

        let persisted = read_persisted_state(&self.local_dir);
        let mut next_staged = None;
        let mut next_blocked_version = persisted.blocked_version.clone();
        let mut next_blocked_sha256 = persisted.blocked_sha256.clone();
        let mut next_last_attempt_version = persisted.last_attempt_version.clone();
        let mut next_last_attempt_sha256 = persisted.last_attempt_sha256.clone();
        let mut next_failed_attempts = persisted.failed_attempts;
        let mut initial_phase = DesktopUpdatePhase::Idle;
        let mut target_version = None;
        let mut release_url = None;
        let mut staged_at_ms = None;

        if let Some(mut record) = persisted.staged {
            let is_newer = compare_stable_semver(&record.target_version, &self.current_version)
                .is_ok_and(|ord| ord == std::cmp::Ordering::Greater);
            if !is_newer {
                clear_updater_artifacts(&self.local_dir);
                next_blocked_version = None;
                next_blocked_sha256 = None;
                next_last_attempt_version = None;
                next_last_attempt_sha256 = None;
                next_failed_attempts = 0;
            } else {
                let history_matches = next_last_attempt_version.as_deref()
                    == Some(record.target_version.as_str())
                    && next_last_attempt_sha256.as_deref() == Some(record.asset_sha256.as_str());
                let effective_attempts = record
                    .apply_attempts
                    .max(if history_matches { next_failed_attempts } else { 0 });
                record.apply_attempts = effective_attempts;

                if effective_attempts >= MAX_AUTO_APPLY_ATTEMPTS {
                    remove_staged_and_downloads(&self.local_dir);
                    next_blocked_version = Some(record.target_version.clone());
                    next_blocked_sha256 = Some(record.asset_sha256.clone());
                    next_last_attempt_version = None;
                    next_last_attempt_sha256 = None;
                    next_failed_attempts = 0;
                    let _ = save_persisted_state(
                        &self.local_dir,
                        &PersistedUpdaterState {
                            staged: None,
                            blocked_version: next_blocked_version.clone(),
                            blocked_sha256: next_blocked_sha256.clone(),
                            last_attempt_version: None,
                            last_attempt_sha256: None,
                            failed_attempts: 0,
                        },
                    );
                } else if verify_staged_artifact_on_disk(&self.local_dir, &record) {
                    initial_phase = DesktopUpdatePhase::ReadyToRestart;
                    target_version = Some(record.target_version.clone());
                    release_url = Some(record.release_url.clone());
                    staged_at_ms = Some(record.staged_at_ms);
                    next_staged = Some(record);
                } else {
                    // Artifact missing/corrupted (e.g. macOS rollback moved/deleted $STAGED):
                    // preserve attempt count so repeated rollbacks hit MAX_AUTO_APPLY_ATTEMPTS.
                    remove_staged_and_downloads(&self.local_dir);
                    if effective_attempts > 0 {
                        next_last_attempt_version = Some(record.target_version.clone());
                        next_last_attempt_sha256 = Some(record.asset_sha256.clone());
                        next_failed_attempts = effective_attempts;
                    }
                    let _ = save_persisted_state(
                        &self.local_dir,
                        &PersistedUpdaterState {
                            staged: None,
                            blocked_version: next_blocked_version.clone(),
                            blocked_sha256: next_blocked_sha256.clone(),
                            last_attempt_version: next_last_attempt_version.clone(),
                            last_attempt_sha256: next_last_attempt_sha256.clone(),
                            failed_attempts: next_failed_attempts,
                        },
                    );
                }
            }
        } else {
            let mut dirty = false;
            if let Some(bv) = next_blocked_version.clone() {
                let is_newer = compare_stable_semver(&bv, &self.current_version)
                    .is_ok_and(|ord| ord == std::cmp::Ordering::Greater);
                if !is_newer {
                    next_blocked_version = None;
                    next_blocked_sha256 = None;
                    dirty = true;
                }
            }
            if let Some(av) = next_last_attempt_version.clone() {
                let is_newer = compare_stable_semver(&av, &self.current_version)
                    .is_ok_and(|ord| ord == std::cmp::Ordering::Greater);
                if !is_newer {
                    next_last_attempt_version = None;
                    next_last_attempt_sha256 = None;
                    next_failed_attempts = 0;
                    dirty = true;
                } else if next_failed_attempts >= MAX_AUTO_APPLY_ATTEMPTS {
                    if let Some(asha) = next_last_attempt_sha256.clone() {
                        next_blocked_version = Some(av);
                        next_blocked_sha256 = Some(asha);
                        next_last_attempt_version = None;
                        next_last_attempt_sha256 = None;
                        next_failed_attempts = 0;
                        dirty = true;
                    }
                }
            }
            if dirty {
                if next_blocked_version.is_none() && next_last_attempt_version.is_none() {
                    clear_updater_artifacts(&self.local_dir);
                } else {
                    let _ = save_persisted_state(
                        &self.local_dir,
                        &PersistedUpdaterState {
                            staged: None,
                            blocked_version: next_blocked_version.clone(),
                            blocked_sha256: next_blocked_sha256.clone(),
                            last_attempt_version: next_last_attempt_version.clone(),
                            last_attempt_sha256: next_last_attempt_sha256.clone(),
                            failed_attempts: next_failed_attempts,
                        },
                    );
                }
            }
        }

        let snap = {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            guard.staged = next_staged;
            guard.blocked_version = next_blocked_version;
            guard.blocked_sha256 = next_blocked_sha256;
            guard.last_attempt_version = next_last_attempt_version;
            guard.last_attempt_sha256 = next_last_attempt_sha256;
            guard.failed_attempts = next_failed_attempts;
            guard.snapshot.phase = initial_phase;
            guard.snapshot.target_version = target_version;
            guard.snapshot.release_url = release_url;
            guard.snapshot.staged_at_ms = staged_at_ms;
            guard.snapshot.ready_to_restart = initial_phase == DesktopUpdatePhase::ReadyToRestart;
            guard.snapshot.clone()
        };
        *done = true;
        self.initialized_done.store(true, Ordering::Release);
        snap
    }

    fn current_phase(&self) -> DesktopUpdatePhase {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .snapshot
            .phase
    }

    pub fn snapshot(&self, auto_update_enabled: bool) -> DesktopUpdateSnapshot {
        let mut snap = self
            .inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .snapshot
            .clone();
        snap.auto_update_enabled = auto_update_enabled;
        snap.ready_to_restart = snap.phase == DesktopUpdatePhase::ReadyToRestart;
        snap
    }

    pub fn ready_version(&self) -> Option<String> {
        let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if guard.snapshot.phase == DesktopUpdatePhase::ReadyToRestart {
            guard.staged.as_ref().map(|r| r.target_version.clone())
        } else {
            None
        }
    }

    pub fn update_auto_flag(&self, enabled: bool) -> DesktopUpdateSnapshot {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.snapshot.auto_update_enabled = enabled;
        guard.snapshot.ready_to_restart =
            guard.snapshot.phase == DesktopUpdatePhase::ReadyToRestart;
        guard.snapshot.clone()
    }

    fn set_phase_snapshot<F>(&self, mutate: F) -> DesktopUpdateSnapshot
    where
        F: FnOnce(&mut UpdaterInner),
    {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        mutate(&mut guard);
        guard.snapshot.ready_to_restart =
            guard.snapshot.phase == DesktopUpdatePhase::ReadyToRestart;
        guard.snapshot.clone()
    }

    fn staged_record(&self) -> Option<StagedUpdateRecord> {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .staged
            .clone()
    }

    fn mark_apply_attempt(&self) -> Option<StagedUpdateRecord> {
        let _file_lock = acquire_updater_file_lock(&self.local_dir);
        let (updated, persisted) = {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            let record = guard.staged.as_mut()?;
            if record.apply_attempts >= MAX_AUTO_APPLY_ATTEMPTS {
                return None;
            }
            record.apply_attempts = record.apply_attempts.saturating_add(1);
            let updated = record.clone();
            guard.last_attempt_version = Some(updated.target_version.clone());
            guard.last_attempt_sha256 = Some(updated.asset_sha256.clone());
            guard.failed_attempts = updated.apply_attempts;
            guard.snapshot.phase = DesktopUpdatePhase::Applying;
            guard.snapshot.ready_to_restart = false;
            (
                updated.clone(),
                PersistedUpdaterState {
                    staged: Some(updated),
                    blocked_version: guard.blocked_version.clone(),
                    blocked_sha256: guard.blocked_sha256.clone(),
                    last_attempt_version: guard.last_attempt_version.clone(),
                    last_attempt_sha256: guard.last_attempt_sha256.clone(),
                    failed_attempts: guard.failed_attempts,
                },
            )
        };
        let _ = save_persisted_state(&self.local_dir, &persisted);
        Some(updated)
    }

    fn is_blocked(&self, version: &str, sha256: &str) -> bool {
        let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.blocked_version.as_deref() == Some(version)
            && guard.blocked_sha256.as_deref() == Some(sha256)
    }

    fn failed_attempts_for(&self, version: &str, sha256: &str) -> u32 {
        let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if guard.last_attempt_version.as_deref() == Some(version)
            && guard.last_attempt_sha256.as_deref() == Some(sha256)
        {
            guard.failed_attempts
        } else {
            0
        }
    }

    fn clear_blocked(&self, clear_attempts: bool) {
        let _file_lock = acquire_updater_file_lock(&self.local_dir);
        let persisted = {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            let has_block = guard.blocked_version.is_some() || guard.blocked_sha256.is_some();
            let has_attempts = clear_attempts
                && (guard.last_attempt_version.is_some()
                    || guard.last_attempt_sha256.is_some()
                    || guard.failed_attempts > 0);
            if !has_block && !has_attempts {
                return;
            }
            guard.blocked_version = None;
            guard.blocked_sha256 = None;
            if clear_attempts {
                guard.last_attempt_version = None;
                guard.last_attempt_sha256 = None;
                guard.failed_attempts = 0;
            }
            PersistedUpdaterState {
                staged: guard.staged.clone(),
                blocked_version: None,
                blocked_sha256: None,
                last_attempt_version: guard.last_attempt_version.clone(),
                last_attempt_sha256: guard.last_attempt_sha256.clone(),
                failed_attempts: guard.failed_attempts,
            }
        };
        let _ = save_persisted_state(&self.local_dir, &persisted);
    }

    fn clear_invalid_staged(&self, error_message: Option<String>) -> Option<DesktopUpdateSnapshot> {
        let _file_lock = acquire_updater_file_lock(&self.local_dir);
        let (invalid_version, snap, persisted) = {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            let removed = guard.staged.take()?;
            if removed.apply_attempts > 0 {
                guard.last_attempt_version = Some(removed.target_version.clone());
                guard.last_attempt_sha256 = Some(removed.asset_sha256.clone());
                guard.failed_attempts = guard.failed_attempts.max(removed.apply_attempts);
            }
            guard.snapshot.ready_to_restart = false;
            guard.snapshot.target_version = None;
            guard.snapshot.release_url = None;
            guard.snapshot.staged_at_ms = None;
            guard.snapshot.download_received_bytes = 0;
            guard.snapshot.download_total_bytes = None;
            guard.snapshot.unsupported_reason = None;
            if let Some(msg) = error_message {
                guard.snapshot.phase = DesktopUpdatePhase::Error;
                guard.snapshot.error_message = Some(msg);
            } else {
                guard.snapshot.phase = DesktopUpdatePhase::Idle;
                guard.snapshot.error_message = None;
            }
            let persisted = PersistedUpdaterState {
                staged: None,
                blocked_version: guard.blocked_version.clone(),
                blocked_sha256: guard.blocked_sha256.clone(),
                last_attempt_version: guard.last_attempt_version.clone(),
                last_attempt_sha256: guard.last_attempt_sha256.clone(),
                failed_attempts: guard.failed_attempts,
            };
            (removed.target_version, guard.snapshot.clone(), persisted)
        };
        // Remove only the invalidated version directory so a concurrently staged newer version survives.
        if parse_stable_semver(&invalid_version).is_ok() {
            let _ = fs::remove_dir_all(
                updates_root_dir(&self.local_dir)
                    .join("staged")
                    .join(&invalid_version),
            );
        }
        let _ = fs::remove_dir_all(updates_root_dir(&self.local_dir).join("downloads"));
        let _ = save_persisted_state(&self.local_dir, &persisted);
        Some(snap)
    }
}

fn restore_fallback_phase(inner: &mut UpdaterInner, manual: bool, err: Option<String>) {
    inner.snapshot.download_received_bytes = 0;
    inner.snapshot.download_total_bytes = None;
    if let Some(staged) = inner.staged.clone() {
        inner.snapshot.phase = DesktopUpdatePhase::ReadyToRestart;
        inner.snapshot.target_version = Some(staged.target_version);
        inner.snapshot.release_url = Some(staged.release_url);
        inner.snapshot.staged_at_ms = Some(staged.staged_at_ms);
        inner.snapshot.error_message = if manual { err } else { None };
    } else if manual {
        if let Some(msg) = err {
            inner.snapshot.phase = DesktopUpdatePhase::Error;
            inner.snapshot.error_message = Some(msg);
        } else {
            inner.snapshot.phase = DesktopUpdatePhase::Idle;
            inner.snapshot.error_message = None;
        }
    } else {
        inner.snapshot.phase = DesktopUpdatePhase::Idle;
        inner.snapshot.error_message = None;
    }
}

fn emit_update_state<R: Runtime>(app: &AppHandle<R>, snapshot: &DesktopUpdateSnapshot) {
    let _ = app.emit_to("main", DESKTOP_UPDATE_EVENT, snapshot.clone());
    let next_ready = if snapshot.ready_to_restart {
        snapshot.target_version.clone()
    } else {
        None
    };
    let should_refresh_tray = {
        let updater = app.state::<DesktopUpdaterState>();
        let mut last = updater
            .last_tray_ready
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if *last != next_ready {
            *last = next_ready;
            true
        } else {
            false
        }
    };
    if should_refresh_tray {
        crate::tray::refresh_system_tray(app);
    }
}

pub fn run_check_and_stage<R: Runtime>(
    app: &AppHandle<R>,
    manual: bool,
    auto_download_override: Option<bool>,
) -> impl std::future::Future<Output = DesktopUpdateSnapshot> + Send + 'static {
    let app_handle = app.clone();
    async move {
        let updater = app_handle.state::<DesktopUpdaterState>();
        let prefs = app_handle.state::<DesktopPreferencesState>();
        let current_auto = || prefs.is_auto_update_enabled();
        let local_dir = updater.local_dir.clone();
        let current_version = updater.current_version.clone();
        let op_lock = updater.op_lock.clone();

        if !updater.initialized_done.load(Ordering::Acquire) {
            let init_app = app_handle.clone();
            let _ = tokio::task::spawn_blocking(move || {
                init_app.state::<DesktopUpdaterState>().initialize_from_disk()
            })
            .await;
        }

        // Manual checks/downloads queue behind any silent background metadata check so user
        // clicks are never silently swallowed; background checks and active downloads stay non-blocking.
        let busy_transfer = matches!(
            updater.current_phase(),
            DesktopUpdatePhase::Downloading | DesktopUpdatePhase::Staging
        );
        let _permit = if manual && !busy_transfer {
            op_lock.lock().await
        } else {
            match op_lock.try_lock() {
                Ok(guard) => guard,
                Err(_) => return updater.snapshot(current_auto()),
            }
        };

        let should_download = auto_download_override.unwrap_or_else(current_auto);

        // Re-verify an already-staged record; drop immediately if removed/corrupted on disk.
        if let Some(staged) = updater.staged_record() {
            let is_newer = compare_stable_semver(&staged.target_version, &current_version)
                .is_ok_and(|o| o == std::cmp::Ordering::Greater);
            let verify_dir = local_dir.clone();
            let verify_rec = staged.clone();
            let still_valid = tokio::task::spawn_blocking(move || {
                verify_staged_artifact_on_disk(&verify_dir, &verify_rec)
            })
            .await
            .unwrap_or(false);
            if !is_newer || staged.apply_attempts >= MAX_AUTO_APPLY_ATTEMPTS || !still_valid {
                let clear_app = app_handle.clone();
                if let Ok(Some(cleared)) = tokio::task::spawn_blocking(move || {
                    clear_app
                        .state::<DesktopUpdaterState>()
                        .clear_invalid_staged(None)
                })
                .await
                {
                    emit_update_state(&app_handle, &cleared);
                }
            } else if !manual {
                return updater.snapshot(current_auto());
            }
        }

        let Some(platform) = current_platform_kind() else {
            let snap = updater.set_phase_snapshot(|inner| {
                inner.snapshot.phase = DesktopUpdatePhase::Unsupported;
                inner.snapshot.auto_update_enabled = current_auto();
                inner.snapshot.unsupported_reason = Some(unsupported_reason_message("other").to_string());
                inner.snapshot.last_checked_at_ms = Some(now_epoch_ms());
            });
            emit_update_state(&app_handle, &snap);
            return snap;
        };

        let target_check = tokio::task::spawn_blocking(check_current_install_target)
            .await
            .unwrap_or(InstallTargetCheck::Unsupported("other"));
        let endpoints = match resolve_endpoints() {
            Ok(ep) => ep,
            Err(err) => {
                let snap = updater.set_phase_snapshot(|inner| {
                    inner.snapshot.auto_update_enabled = current_auto();
                    inner.snapshot.last_checked_at_ms = Some(now_epoch_ms());
                    restore_fallback_phase(inner, manual, Some(err));
                });
                emit_update_state(&app_handle, &snap);
                return snap;
            }
        };
        let allow_loopback_http = endpoints.1.is_some();

        if manual {
            let snap = updater.set_phase_snapshot(|inner| {
                inner.snapshot.phase = DesktopUpdatePhase::Checking;
                inner.snapshot.auto_update_enabled = current_auto();
                inner.snapshot.error_message = None;
                inner.snapshot.unsupported_reason = None;
            });
            emit_update_state(&app_handle, &snap);
        }

        let meta_client = match build_http_client(METADATA_TIMEOUT, allow_loopback_http) {
            Ok(c) => c,
            Err(err) => {
                tracing::warn!(error = %err, "Failed to build update metadata HTTP client");
                let snap = updater.set_phase_snapshot(|inner| {
                    inner.snapshot.auto_update_enabled = current_auto();
                    restore_fallback_phase(inner, manual, Some(err));
                });
                emit_update_state(&app_handle, &snap);
                return snap;
            }
        };

        // Fetch latest.json first and pin SHA256SUMS to its release tag to avoid TOCTOU
        // mismatches when GitHub's floating `/releases/latest/download` alias flips.
        let latest_url = format!("{}/{LATEST_METADATA_NAME}", endpoints.0);
        let latest_raw = match fetch_bounded_text(&meta_client, &latest_url).await {
            Ok(raw) => raw,
            Err(msg) => {
                tracing::info!(error = %msg, manual, "Desktop update check failed");
                let snap = updater.set_phase_snapshot(|inner| {
                    inner.snapshot.auto_update_enabled = current_auto();
                    inner.snapshot.last_checked_at_ms = Some(now_epoch_ms());
                    restore_fallback_phase(inner, manual, Some(msg));
                });
                emit_update_state(&app_handle, &snap);
                return snap;
            }
        };
        let release_tag = match extract_latest_tag(&latest_raw) {
            Ok(tag) => tag,
            Err(msg) => {
                tracing::warn!(error = %msg, "Desktop update latest.json tag rejected");
                let snap = updater.set_phase_snapshot(|inner| {
                    inner.snapshot.auto_update_enabled = current_auto();
                    inner.snapshot.last_checked_at_ms = Some(now_epoch_ms());
                    restore_fallback_phase(inner, manual, Some(msg));
                });
                emit_update_state(&app_handle, &snap);
                return snap;
            }
        };
        let sums_url = if endpoints.1.is_some() {
            format!("{}/{CHECKSUM_MANIFEST_NAME}", endpoints.0)
        } else {
            format!(
                "https://github.com/{DEFAULT_GITHUB_REPOSITORY}/releases/download/{release_tag}/{CHECKSUM_MANIFEST_NAME}"
            )
        };
        let checksum_raw = match fetch_bounded_text(&meta_client, &sums_url).await {
            Ok(raw) => raw,
            Err(msg) => {
                tracing::info!(error = %msg, manual, "Desktop update checksum manifest fetch failed");
                let snap = updater.set_phase_snapshot(|inner| {
                    inner.snapshot.auto_update_enabled = current_auto();
                    inner.snapshot.last_checked_at_ms = Some(now_epoch_ms());
                    restore_fallback_phase(inner, manual, Some(msg));
                });
                emit_update_state(&app_handle, &snap);
                return snap;
            }
        };

        let asset = match validate_latest_and_select_asset(
            &latest_raw,
            &checksum_raw,
            platform,
            endpoints.1.as_deref(),
        ) {
            Ok(a) => a,
            Err(msg) => {
                tracing::warn!(error = %msg, "Desktop update manifest verification rejected");
                let snap = updater.set_phase_snapshot(|inner| {
                    inner.snapshot.auto_update_enabled = current_auto();
                    inner.snapshot.last_checked_at_ms = Some(now_epoch_ms());
                    restore_fallback_phase(inner, manual, Some(msg));
                });
                emit_update_state(&app_handle, &snap);
                return snap;
            }
        };

        let is_newer = compare_stable_semver(&asset.version, &current_version)
            .is_ok_and(|o| o == std::cmp::Ordering::Greater);
        if !is_newer {
            let snap = updater.set_phase_snapshot(|inner| {
                inner.snapshot.auto_update_enabled = current_auto();
                inner.snapshot.last_checked_at_ms = Some(now_epoch_ms());
                inner.snapshot.error_message = None;
                inner.snapshot.unsupported_reason = None;
                if inner.staged.is_none() {
                    inner.snapshot.phase = DesktopUpdatePhase::UpToDate;
                    inner.snapshot.target_version = None;
                    inner.snapshot.release_url = None;
                } else {
                    restore_fallback_phase(inner, manual, None);
                }
            });
            emit_update_state(&app_handle, &snap);
            return snap;
        }

        if let Some(staged) = updater.staged_record() {
            if staged.target_version == asset.version
                && staged.asset_sha256 == asset.sha256
                && staged.apply_attempts < MAX_AUTO_APPLY_ATTEMPTS
            {
                let snap = updater.set_phase_snapshot(|inner| {
                    inner.snapshot.phase = DesktopUpdatePhase::ReadyToRestart;
                    inner.snapshot.auto_update_enabled = current_auto();
                    inner.snapshot.last_checked_at_ms = Some(now_epoch_ms());
                    inner.snapshot.target_version = Some(staged.target_version.clone());
                    inner.snapshot.release_url = Some(staged.release_url.clone());
                    inner.snapshot.staged_at_ms = Some(staged.staged_at_ms);
                    inner.snapshot.error_message = None;
                });
                emit_update_state(&app_handle, &snap);
                return snap;
            }
        }

        if updater.is_blocked(&asset.version, &asset.sha256) {
            if auto_download_override == Some(true) {
                let clear_app = app_handle.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    clear_app
                        .state::<DesktopUpdaterState>()
                        .clear_blocked(true);
                })
                .await;
            } else if !manual {
                return updater.snapshot(current_auto());
            } else {
                let snap = updater.set_phase_snapshot(|inner| {
                    inner.snapshot.auto_update_enabled = current_auto();
                    inner.snapshot.last_checked_at_ms = Some(now_epoch_ms());
                    if inner.staged.is_some() {
                        restore_fallback_phase(
                            inner,
                            true,
                            Some("该版本此前自动升级失败已暂停自动重试，点击后台下载可重新尝试".to_string()),
                        );
                    } else {
                        inner.snapshot.phase = DesktopUpdatePhase::Available;
                        inner.snapshot.target_version = Some(asset.version.clone());
                        inner.snapshot.release_url = Some(asset.release_url.clone());
                        inner.snapshot.download_received_bytes = 0;
                        inner.snapshot.download_total_bytes = Some(asset.bytes);
                        inner.snapshot.error_message = Some(
                            "该版本此前自动升级失败已暂停自动重试，点击后台下载可重新尝试".to_string(),
                        );
                    }
                });
                emit_update_state(&app_handle, &snap);
                return snap;
            }
        } else {
            // A newer release supersedes any prior blocked version.
            let clear_app = app_handle.clone();
            let clear_attempts = auto_download_override == Some(true)
                || updater
                    .inner
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .last_attempt_version
                    .as_deref()
                    .is_some_and(|v| v != asset.version.as_str());
            let _ = tokio::task::spawn_blocking(move || {
                clear_app
                    .state::<DesktopUpdaterState>()
                    .clear_blocked(clear_attempts);
            })
            .await;
        }

        if let InstallTargetCheck::Unsupported(reason) = target_check {
            let snap = updater.set_phase_snapshot(|inner| {
                inner.snapshot.phase = DesktopUpdatePhase::Unsupported;
                inner.snapshot.auto_update_enabled = current_auto();
                inner.snapshot.last_checked_at_ms = Some(now_epoch_ms());
                inner.snapshot.target_version = Some(asset.version.clone());
                inner.snapshot.release_url = Some(asset.release_url.clone());
                inner.snapshot.unsupported_reason = Some(unsupported_reason_message(reason).to_string());
                inner.snapshot.error_message = None;
            });
            emit_update_state(&app_handle, &snap);
            return snap;
        }

        if !should_download {
            let snap = updater.set_phase_snapshot(|inner| {
                inner.snapshot.auto_update_enabled = current_auto();
                inner.snapshot.last_checked_at_ms = Some(now_epoch_ms());
                if inner.staged.is_none() {
                    inner.snapshot.phase = DesktopUpdatePhase::Available;
                    inner.snapshot.target_version = Some(asset.version.clone());
                    inner.snapshot.release_url = Some(asset.release_url.clone());
                    inner.snapshot.download_received_bytes = 0;
                    inner.snapshot.download_total_bytes = Some(asset.bytes);
                    inner.snapshot.error_message = None;
                } else {
                    restore_fallback_phase(inner, manual, None);
                }
            });
            emit_update_state(&app_handle, &snap);
            return snap;
        }

        let dl_client = match build_http_client(DOWNLOAD_TIMEOUT, allow_loopback_http) {
            Ok(c) => c,
            Err(err) => {
                let snap = updater.set_phase_snapshot(|inner| {
                    inner.snapshot.auto_update_enabled = current_auto();
                    restore_fallback_phase(inner, manual, Some(err));
                });
                emit_update_state(&app_handle, &snap);
                return snap;
            }
        };

        let start_snap = updater.set_phase_snapshot(|inner| {
            inner.snapshot.phase = DesktopUpdatePhase::Downloading;
            inner.snapshot.auto_update_enabled = current_auto();
            inner.snapshot.target_version = Some(asset.version.clone());
            inner.snapshot.release_url = Some(asset.release_url.clone());
            inner.snapshot.download_received_bytes = 0;
            inner.snapshot.download_total_bytes = Some(asset.bytes);
            inner.snapshot.error_message = None;
        });
        emit_update_state(&app_handle, &start_snap);

        let part_path = updates_root_dir(&local_dir)
            .join("downloads")
            .join(format!("{}-{}.part", asset.version, asset.name));
        let last_emit = Arc::new(Mutex::new(Instant::now()));
        let app_progress = app_handle.clone();
        let dl_res = download_and_verify_stream(&dl_client, &asset, &part_path, |recv, total| {
            let mut guard = updater.inner.lock().unwrap_or_else(|p| p.into_inner());
            guard.snapshot.auto_update_enabled = prefs.is_auto_update_enabled();
            guard.snapshot.download_received_bytes = recv;
            guard.snapshot.download_total_bytes = Some(total);
            let should_emit = {
                let mut t = last_emit.lock().unwrap_or_else(|p| p.into_inner());
                if recv == total || t.elapsed() >= Duration::from_millis(500) {
                    *t = Instant::now();
                    true
                } else {
                    false
                }
            };
            let snap_clone = if should_emit {
                Some(guard.snapshot.clone())
            } else {
                None
            };
            drop(guard);
            if let Some(s) = snap_clone {
                emit_update_state(&app_progress, &s);
            }
        })
        .await;

        if let Err(msg) = dl_res {
            tracing::warn!(error = %msg, version = %asset.version, "Silent desktop update download failed");
            let snap = updater.set_phase_snapshot(|inner| {
                inner.snapshot.auto_update_enabled = current_auto();
                restore_fallback_phase(inner, manual, Some(msg));
            });
            emit_update_state(&app_handle, &snap);
            return snap;
        }

        let staging_snap = updater.set_phase_snapshot(|inner| {
            inner.snapshot.phase = DesktopUpdatePhase::Staging;
            inner.snapshot.auto_update_enabled = current_auto();
            inner.snapshot.download_received_bytes = asset.bytes;
            inner.snapshot.download_total_bytes = Some(asset.bytes);
        });
        emit_update_state(&app_handle, &staging_snap);

        let stage_local_dir = local_dir.clone();
        let stage_part = part_path.clone();
        let stage_version = asset.version.clone();
        let stage_name = asset.name.clone();
        let stage_result = tokio::task::spawn_blocking(move || {
            #[cfg(target_os = "macos")]
            {
                let _ = &stage_name;
                let staged = stage_macos_dmg(&stage_local_dir, &stage_part, &stage_version)?;
                let _ = fs::remove_file(&stage_part);
                Ok::<PathBuf, String>(staged)
            }
            #[cfg(target_os = "windows")]
            {
                stage_windows_installer(&stage_local_dir, &stage_part, &stage_version, &stage_name)
            }
            #[cfg(not(any(target_os = "macos", target_os = "windows")))]
            {
                let _ = (stage_local_dir, stage_part, stage_version, stage_name);
                Err::<PathBuf, String>("当前平台不支持原生暂存升级".to_string())
            }
        })
        .await
        .map_err(|e| format!("暂存任务异常：{e}"))
        .and_then(|r| r);

        let staged_path = match stage_result {
            Ok(path) => path,
            Err(msg) => {
                let rm_part = part_path.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    let _ = fs::remove_file(&rm_part);
                })
                .await;
                tracing::warn!(error = %msg, version = %asset.version, "Failed to stage desktop update");
                let snap = updater.set_phase_snapshot(|inner| {
                    inner.snapshot.auto_update_enabled = current_auto();
                    restore_fallback_phase(inner, manual, Some(msg));
                });
                emit_update_state(&app_handle, &snap);
                return snap;
            }
        };

        let now = now_epoch_ms();
        let inherited_attempts = updater.failed_attempts_for(&asset.version, &asset.sha256);
        let record = StagedUpdateRecord {
            target_version: asset.version.clone(),
            tag: asset.tag.clone(),
            asset_name: asset.name.clone(),
            asset_sha256: asset.sha256.clone(),
            asset_bytes: asset.bytes,
            release_url: asset.release_url.clone(),
            staged_path: staged_path.to_string_lossy().into_owned(),
            staged_at_ms: now,
            apply_attempts: inherited_attempts,
        };
        let save_dir = local_dir.clone();
        let save_rec = record.clone();
        let rm_staged = staged_path.clone();
        let save_res = tokio::task::spawn_blocking(move || {
            let _file_lock = acquire_updater_file_lock(&save_dir);
            let res = save_persisted_state(
                &save_dir,
                &PersistedUpdaterState {
                    staged: Some(save_rec.clone()),
                    blocked_version: None,
                    blocked_sha256: None,
                    last_attempt_version: (save_rec.apply_attempts > 0)
                        .then(|| save_rec.target_version.clone()),
                    last_attempt_sha256: (save_rec.apply_attempts > 0)
                        .then(|| save_rec.asset_sha256.clone()),
                    failed_attempts: save_rec.apply_attempts,
                },
            );
            if res.is_err() {
                let _ = fs::remove_dir_all(&rm_staged);
                let _ = fs::remove_file(&rm_staged);
            }
            res
        })
        .await
        .map_err(|e| format!("持久化更新状态任务异常：{e}"))
        .and_then(|r| r);

        if let Err(msg) = save_res {
            tracing::warn!(error = %msg, "Failed to persist staged update record");
            let snap = updater.set_phase_snapshot(|inner| {
                inner.snapshot.auto_update_enabled = current_auto();
                restore_fallback_phase(inner, manual, Some(msg));
            });
            emit_update_state(&app_handle, &snap);
            return snap;
        }

        // Update in-memory staged record and emit ReadyToRestart BEFORE cleaning older dirs
        // so an exit arriving in between never sees the stale version and wipes the new stage.
        let keep_version = asset.version.clone();
        let ready_snap = updater.set_phase_snapshot(|inner| {
            inner.staged = Some(record);
            inner.blocked_version = None;
            inner.blocked_sha256 = None;
            inner.snapshot.phase = DesktopUpdatePhase::ReadyToRestart;
            inner.snapshot.auto_update_enabled = current_auto();
            inner.snapshot.target_version = Some(asset.version);
            inner.snapshot.release_url = Some(asset.release_url);
            inner.snapshot.staged_at_ms = Some(now);
            inner.snapshot.last_checked_at_ms = Some(now);
            inner.snapshot.error_message = None;
            inner.snapshot.unsupported_reason = None;
        });
        tracing::info!(
            target_version = ?ready_snap.target_version,
            "Desktop update downloaded, verified, and staged; waiting for restart or quit"
        );
        emit_update_state(&app_handle, &ready_snap);
        let clean_dir = local_dir.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let _file_lock = acquire_updater_file_lock(&clean_dir);
            cleanup_stale_dirs(&clean_dir, &keep_version);
        })
        .await;
        ready_snap
    }
}

/// Validates the staged update off the main thread, marks `relaunch_on_exit`,
/// emits `Applying`, and calls `app.exit(0)` so `RunEvent::Exit` performs the
/// single unified Sidecar shutdown + detached applier launch.
pub async fn prepare_restart_to_apply<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    let updater = app.state::<DesktopUpdaterState>();
    let Some(record) = updater.staged_record() else {
        return Err("没有已就绪的待安装更新".to_string());
    };
    if record.apply_attempts >= MAX_AUTO_APPLY_ATTEMPTS {
        return Err("该版本已达到自动升级重试上限，请手动下载替换".to_string());
    }
    let local_dir = updater.local_dir.clone();
    let verify_rec = record.clone();
    let (artifact_ok, target_check) = tokio::task::spawn_blocking(move || {
        (
            verify_staged_artifact_on_disk(&local_dir, &verify_rec),
            check_current_install_target(),
        )
    })
    .await
    .map_err(|e| format!("校验更新包失败：{e}"))?;

    if !artifact_ok {
        let clear_app = app.clone();
        if let Ok(Some(snap)) = tokio::task::spawn_blocking(move || {
            clear_app.state::<DesktopUpdaterState>().clear_invalid_staged(Some(
                "暂存的更新包已失效，请重新检查更新".to_string(),
            ))
        })
        .await
        {
            emit_update_state(&app, &snap);
        }
        return Err("暂存的更新包已失效，请重新检查更新".to_string());
    }
    if let InstallTargetCheck::Unsupported(reason) = target_check {
        return Err(unsupported_reason_message(reason).to_string());
    }

    updater.relaunch_on_exit.store(true, Ordering::SeqCst);
    let auto_enabled = app
        .state::<DesktopPreferencesState>()
        .is_auto_update_enabled();
    let applying_snap = updater.set_phase_snapshot(|inner| {
        inner.snapshot.phase = DesktopUpdatePhase::Applying;
        inner.snapshot.auto_update_enabled = auto_enabled;
        inner.snapshot.ready_to_restart = false;
    });
    emit_update_state(&app, &applying_snap);
    app.exit(0);
    Ok(())
}

/// Called inside `RunEvent::Exit` after Sidecar shutdown completes.
pub fn apply_staged_on_exit_if_ready<R: Runtime>(app: &AppHandle<R>) {
    let updater = app.state::<DesktopUpdaterState>();
    let Some(record) = updater.staged_record() else {
        return;
    };
    if record.apply_attempts >= MAX_AUTO_APPLY_ATTEMPTS {
        return;
    }
    let relaunch = updater.relaunch_on_exit.load(Ordering::SeqCst);
    let phase = updater
        .inner
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .snapshot
        .phase;
    let eligible = phase == DesktopUpdatePhase::ReadyToRestart
        || (relaunch && phase == DesktopUpdatePhase::Applying);
    if !eligible {
        return;
    }
    if !verify_staged_artifact_on_disk(&updater.local_dir, &record) {
        let _ = updater.clear_invalid_staged(None);
        return;
    }
    let InstallTargetCheck::Writable(target_path) = check_current_install_target() else {
        return;
    };
    if updater
        .apply_dispatched
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    let Some(updated_record) = updater.mark_apply_attempt() else {
        updater.apply_dispatched.store(false, Ordering::SeqCst);
        return;
    };
    let staged_path = PathBuf::from(&updated_record.staged_path);
    if let Err(err) = spawn_platform_applier(
        std::process::id(),
        &target_path,
        &staged_path,
        relaunch,
        &updater.local_dir,
    ) {
        tracing::warn!(error = %err, "Failed to launch silent update applier on exit");
        updater.apply_dispatched.store(false, Ordering::SeqCst);
    } else {
        tracing::info!(
            target_version = %updated_record.target_version,
            relaunch,
            "Launched silent update applier on app exit"
        );
    }
}

pub fn spawn_background_check<R: Runtime>(app: &AppHandle<R>) {
    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = run_check_and_stage(&app_handle, false, None).await;
    });
}

pub fn spawn_throttled_focus_check<R: Runtime>(app: &AppHandle<R>) {
    if !app.state::<DesktopPreferencesState>().is_auto_update_enabled() {
        return;
    }
    let should_run = {
        let updater = app.state::<DesktopUpdaterState>();
        if updater.started_at.elapsed() < INITIAL_CHECK_DELAY {
            return;
        }
        let Ok(mut guard) = updater.last_background_check.lock() else {
            return;
        };
        let now = Instant::now();
        if guard.is_some_and(|prev| now.duration_since(prev) < FOCUS_CHECK_THROTTLE) {
            false
        } else {
            *guard = Some(now);
            true
        }
    };
    if should_run {
        spawn_background_check(app);
    }
}

pub fn start_background_updater<R: Runtime>(app: &AppHandle<R>) {
    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let init_handle = app_handle.clone();
        let initial_snap = tokio::task::spawn_blocking(move || {
            init_handle.state::<DesktopUpdaterState>().initialize_from_disk()
        })
        .await
        .ok();
        if let Some(mut snap) = initial_snap {
            snap.auto_update_enabled = app_handle
                .state::<DesktopPreferencesState>()
                .is_auto_update_enabled();
            if snap.ready_to_restart {
                emit_update_state(&app_handle, &snap);
            }
        }

        tokio::time::sleep(INITIAL_CHECK_DELAY).await;
        loop {
            if app_handle
                .state::<DesktopPreferencesState>()
                .is_auto_update_enabled()
            {
                let should_check = app_handle
                    .state::<DesktopUpdaterState>()
                    .last_background_check
                    .lock()
                    .map(|mut guard| {
                        let now = Instant::now();
                        if guard.is_some_and(|prev| now.duration_since(prev) < FOCUS_CHECK_THROTTLE)
                        {
                            false
                        } else {
                            *guard = Some(now);
                            true
                        }
                    })
                    .unwrap_or(false);
                if should_check {
                    let _ = run_check_and_stage(&app_handle, false, None).await;
                }
            }
            tokio::time::sleep(PERIODIC_CHECK_INTERVAL).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn sample_manifest(version: &str, installer_name: &str, payload: &[u8]) -> (String, String, String) {
        let payload_sha = sha256_hex(payload);
        let dummy_sha = "a".repeat(64);
        let names = expected_payload_names(version);
        let mut sums_lines = Vec::new();
        let mut assets_json = Vec::new();
        for name in &names {
            let (bytes, sha) = if name == installer_name {
                (payload.len() as u64, payload_sha.clone())
            } else {
                (1234u64, dummy_sha.clone())
            };
            sums_lines.push(format!("{sha}  {name}"));
            assets_json.push(serde_json::json!({
                "name": name,
                "bytes": bytes,
                "sha256": sha,
            }));
        }
        let checksum_raw = format!("{}\n", sums_lines.join("\n"));
        let checksum_sha = sha256_hex(checksum_raw.as_bytes());
        let latest = serde_json::json!({
            "schema": LATEST_SCHEMA,
            "version": version,
            "tag": format!("v{version}"),
            "source_revision": "1".repeat(40),
            "checksum_manifest": {
                "name": CHECKSUM_MANIFEST_NAME,
                "bytes": checksum_raw.len(),
                "sha256": checksum_sha,
            },
            "assets": assets_json,
        });
        (latest.to_string(), checksum_raw, payload_sha)
    }

    fn make_valid_plist(bundle_id: &str, version: &str, executable: &str) -> String {
        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>{bundle_id}</string>
  <key>CFBundleShortVersionString</key>
  <string>{version}</string>
  <key>CFBundleExecutable</key>
  <string>{executable}</string>
</dict>
</plist>"#
        )
    }

    fn create_valid_app_bundle(app_path: &Path, version: &str) {
        fs::create_dir_all(app_path.join("Contents/MacOS")).unwrap();
        fs::write(
            app_path.join("Contents/Info.plist"),
            make_valid_plist(EXPECTED_BUNDLE_IDENTIFIER, version, "zy-mail-desktop"),
        )
        .unwrap();
        fs::write(app_path.join("Contents/MacOS/zy-mail-desktop"), b"bin").unwrap();
    }

    fn create_matching_platform_artifact(local_dir: &Path, version: &str) -> StagedUpdateRecord {
        #[cfg(target_os = "macos")]
        {
            let staged_app = local_dir
                .join("updates/staged")
                .join(version)
                .join("小原 Mail.app");
            create_valid_app_bundle(&staged_app, version);
            StagedUpdateRecord {
                target_version: version.to_string(),
                tag: format!("v{version}"),
                asset_name: "Zy-Mail-aarch64.dmg".to_string(),
                asset_sha256: "a".repeat(64),
                asset_bytes: 100,
                release_url: format!("https://github.com/hrygo/Zy-Mail/releases/tag/v{version}"),
                staged_path: staged_app.to_string_lossy().into_owned(),
                staged_at_ms: 12345,
                apply_attempts: 0,
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            let dir = local_dir.join("updates/staged").join(version);
            fs::create_dir_all(&dir).unwrap();
            let exe = dir.join("Zy-Mail-x64-setup.exe");
            let payload = b"fake-installer-payload";
            fs::write(&exe, payload).unwrap();
            StagedUpdateRecord {
                target_version: version.to_string(),
                tag: format!("v{version}"),
                asset_name: "Zy-Mail-x64-setup.exe".to_string(),
                asset_sha256: sha256_hex(payload),
                asset_bytes: payload.len() as u64,
                release_url: format!("https://github.com/hrygo/Zy-Mail/releases/tag/v{version}"),
                staged_path: exe.to_string_lossy().into_owned(),
                staged_at_ms: 12345,
                apply_attempts: 0,
            }
        }
    }

    #[test]
    fn validates_semver_tag_and_checksum_manifest() {
        assert_eq!(compare_stable_semver("2.4.3", "2.4.2").unwrap(), std::cmp::Ordering::Greater);
        assert_eq!(compare_stable_semver("2.10.0", "2.9.9").unwrap(), std::cmp::Ordering::Greater);
        assert_eq!(compare_stable_semver("2.4.2", "2.4.2").unwrap(), std::cmp::Ordering::Equal);
        assert!(parse_stable_semver("2.04.1").is_err());
        assert!(parse_stable_semver("2.4.1-beta.1").is_err());

        let (latest, sums, sha) = sample_manifest("2.5.0", "Zy-Mail-aarch64.dmg", b"hello-dmg");
        assert_eq!(extract_latest_tag(&latest).unwrap(), "v2.5.0");
        let asset = validate_latest_and_select_asset(
            &latest,
            &sums,
            PlatformKind::MacosArm64,
            Some("http://127.0.0.1:9999"),
        )
        .unwrap();
        assert_eq!(asset.name, "Zy-Mail-aarch64.dmg");
        assert_eq!(asset.sha256, sha);
        assert_eq!(asset.download_url, "http://127.0.0.1:9999/Zy-Mail-aarch64.dmg");

        let tampered_sums = sums.replace(&sha, &"b".repeat(64));
        assert!(validate_latest_and_select_asset(
            &latest,
            &tampered_sums,
            PlatformKind::MacosArm64,
            None
        )
        .is_err());
    }

    #[test]
    fn rejects_downgrade_or_invalid_update_urls() {
        assert!(validate_update_base_url("https://github.com/hrygo/Zy-Mail/releases/latest/download", false).is_ok());
        assert!(validate_update_base_url("http://example.com/updates", true).is_err());
        assert!(validate_update_base_url("http://127.0.0.1:8080/updates", true).is_ok());
        assert!(validate_update_base_url("http://127.0.0.1:8080/updates", false).is_err());
        assert!(validate_update_base_url("https://user:pass@example.invalid/x", false).is_err());
        assert!(validate_update_base_url("https://github.com/x?token=1", false).is_err());
    }

    #[test]
    fn classifies_macos_and_windows_install_targets() {
        assert_eq!(
            classify_macos_bundle_path(Path::new("/Volumes/Zy-Mail/小原 Mail.app/Contents/MacOS/zy-mail-desktop")),
            InstallTargetCheck::Unsupported("read_only_volume")
        );
        assert_eq!(
            classify_macos_bundle_path(Path::new("/private/var/folders/xx/AppTranslocation/abc/d/小原 Mail.app/Contents/MacOS/zy-mail-desktop")),
            InstallTargetCheck::Unsupported("app_translocated")
        );
        assert_eq!(
            classify_macos_bundle_path(Path::new("/Users/dev/Zy-Mail/target/debug/zy-mail-desktop")),
            InstallTargetCheck::Unsupported("dev_build")
        );
        let tmp = tempfile::tempdir().unwrap();
        let app_dir = tmp.path().join("小原 Mail.app");
        fs::create_dir_all(app_dir.join("Contents/MacOS")).unwrap();
        let exe = app_dir.join("Contents/MacOS/zy-mail-desktop");
        fs::write(&exe, b"bin").unwrap();
        assert_eq!(classify_macos_bundle_path(&exe), InstallTargetCheck::Writable(app_dir));

        assert_eq!(
            classify_windows_install_path(Path::new(r"C:\repo\desktop\src-tauri\target\release\zy-mail-desktop.exe")),
            InstallTargetCheck::Unsupported("dev_build")
        );
        assert_eq!(
            classify_windows_install_path(Path::new(r"C:\repo\desktop\src-tauri\target\x86_64-pc-windows-msvc\release\zy-mail-desktop.exe")),
            InstallTargetCheck::Unsupported("dev_build")
        );
        let win_dir = tmp.path().join("install-dir");
        fs::create_dir_all(&win_dir).unwrap();
        let win_exe = win_dir.join("zy-mail-desktop.exe");
        fs::write(&win_exe, b"exe").unwrap();
        assert_eq!(classify_windows_install_path(&win_exe), InstallTargetCheck::Writable(win_dir));
    }

    #[test]
    fn windows_nsis_args_use_native_relaunch_and_target_dir() {
        assert_eq!(windows_nsis_args(false, None), vec!["/S", "/UPDATE"]);
        assert_eq!(windows_nsis_args(true, None), vec!["/S", "/UPDATE", "/R"]);
        assert_eq!(
            windows_nsis_args(true, Some(Path::new(r"C:\Users\demo\AppData\Local\Zy-Mail"))),
            vec!["/S", "/UPDATE", "/R", r"/D=C:\Users\demo\AppData\Local\Zy-Mail"]
        );
        assert_eq!(
            windows_nsis_args(false, Some(Path::new(r"C:\bad\path"))),
            vec!["/S", "/UPDATE", r"/D=C:\bad\path"]
        );
    }

    #[test]
    fn validates_staged_bundle_identity_and_rejects_symlinks() {
        let tmp = tempfile::tempdir().unwrap();
        let app = tmp.path().join("小原 Mail.app");
        create_valid_app_bundle(&app, "2.5.0");
        assert!(validate_staged_app_bundle(&app, "2.5.0").is_ok());
        assert!(validate_staged_app_bundle(&app, "2.5.1").is_err());

        fs::write(
            app.join("Contents/Info.plist"),
            make_valid_plist("com.evil.other", "2.5.0", "zy-mail-desktop"),
        )
        .unwrap();
        assert!(validate_staged_app_bundle(&app, "2.5.0").is_err());

        fs::write(
            app.join("Contents/Info.plist"),
            make_valid_plist(EXPECTED_BUNDLE_IDENTIFIER, "2.5.0", "missing-bin"),
        )
        .unwrap();
        assert!(validate_staged_app_bundle(&app, "2.5.0").is_err());

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            create_valid_app_bundle(&app, "2.5.0");
            let res = app.join("Contents/Resources");
            fs::create_dir_all(&res).unwrap();

            // Internal relative symlink is allowed.
            let ok_link = res.join("ok-link");
            symlink("../MacOS/zy-mail-desktop", &ok_link).unwrap();
            assert!(validate_staged_app_bundle(&app, "2.5.0").is_ok());
            fs::remove_file(&ok_link).unwrap();

            // Absolute symlink (even starting with canonical_root + "/../..") must be rejected.
            let abs_link = res.join("abs-escape");
            let canon = fs::canonicalize(&app).unwrap();
            symlink(canon.join("../../../../etc/passwd"), &abs_link).unwrap();
            assert!(validate_staged_app_bundle(&app, "2.5.0").is_err());
            fs::remove_file(&abs_link).unwrap();

            // Relative symlink escaping bundle root must be rejected.
            let rel_link = res.join("rel-escape");
            symlink("../../../outside", &rel_link).unwrap();
            assert!(validate_staged_app_bundle(&app, "2.5.0").is_err());
            fs::remove_file(&rel_link).unwrap();

            // Chained dangling symlink (`a -> ../..`, `b -> a/../outside_new_file`) must be rejected.
            let pivot = res.join("a");
            let chained = res.join("b");
            symlink("../..", &pivot).unwrap();
            symlink("a/../outside_new_file", &chained).unwrap();
            assert!(validate_staged_app_bundle(&app, "2.5.0").is_err());
            fs::remove_file(&chained).unwrap();
            fs::remove_file(&pivot).unwrap();

            // Replacing Contents directory with a symlink must be rejected.
            let contents = app.join("Contents");
            let moved_contents = tmp.path().join("RealContents");
            fs::rename(&contents, &moved_contents).unwrap();
            symlink(&moved_contents, &contents).unwrap();
            assert!(validate_staged_app_bundle(&app, "2.5.0").is_err());
            fs::remove_file(&contents).unwrap();
            fs::rename(&moved_contents, &contents).unwrap();
        }
    }

    #[test]
    fn xml_plist_helper_avoids_double_unescape_and_ignores_comments() {
        assert_eq!(decode_xml_entities("&amp;lt;"), "&lt;");
        let xml = r#"<plist><dict>
<!-- <key>CFBundleIdentifier</key><string>com.spoofed.id</string> -->
<key>CFBundleIdentifier</key>
<string>com.zymail.desktop</string>
</dict></plist>"#;
        assert_eq!(
            extract_plist_xml_string(xml, "CFBundleIdentifier").as_deref(),
            Some("com.zymail.desktop")
        );
    }

    #[test]
    fn verify_staged_artifact_enforces_staged_directory_boundary() {
        let tmp = tempfile::tempdir().unwrap();
        let outside_app = tmp.path().join("Outside.app");
        create_valid_app_bundle(&outside_app, "2.5.0");
        let rec = StagedUpdateRecord {
            target_version: "2.5.0".to_string(),
            tag: "v2.5.0".to_string(),
            asset_name: "Zy-Mail-aarch64.dmg".to_string(),
            asset_sha256: "a".repeat(64),
            asset_bytes: 100,
            release_url: "https://github.com/hrygo/Zy-Mail/releases/tag/v2.5.0".to_string(),
            staged_path: outside_app.to_string_lossy().into_owned(),
            staged_at_ms: 12345,
            apply_attempts: 0,
        };
        assert!(!verify_staged_artifact_on_disk(tmp.path(), &rec));
        let good = create_matching_platform_artifact(tmp.path(), "2.5.0");
        assert!(verify_staged_artifact_on_disk(tmp.path(), &good));
    }

    #[test]
    fn state_recovers_ready_persists_block_cleans_upgraded_and_handles_corruption() {
        let tmp = tempfile::tempdir().unwrap();
        let rec = create_matching_platform_artifact(tmp.path(), "2.5.0");
        let staged_path = PathBuf::from(&rec.staged_path);
        save_persisted_state(
            tmp.path(),
            &PersistedUpdaterState {
                staged: Some(rec.clone()),
                ..PersistedUpdaterState::default()
            },
        )
        .unwrap();

        // Constructor must be purely in-memory until initialize_from_disk() runs.
        let state = DesktopUpdaterState::new(tmp.path().to_path_buf(), "2.4.2".to_string());
        assert_eq!(state.snapshot(true).phase, DesktopUpdatePhase::Idle);

        // Concurrent initialize_from_disk callers must both observe ReadyToRestart (never Idle).
        let state_arc = Arc::new(state);
        let s1 = state_arc.clone();
        let s2 = state_arc.clone();
        let t1 = std::thread::spawn(move || s1.initialize_from_disk().phase);
        let t2 = std::thread::spawn(move || s2.initialize_from_disk().phase);
        assert_eq!(t1.join().unwrap(), DesktopUpdatePhase::ReadyToRestart);
        assert_eq!(t2.join().unwrap(), DesktopUpdatePhase::ReadyToRestart);

        assert!(state_arc.mark_apply_attempt().is_some());
        assert!(state_arc.mark_apply_attempt().is_some());
        assert!(state_arc.mark_apply_attempt().is_none());

        // Reaching MAX_AUTO_APPLY_ATTEMPTS must delete staged artifacts while retaining block metadata.
        let reloaded = DesktopUpdaterState::new(tmp.path().to_path_buf(), "2.4.2".to_string());
        assert_eq!(reloaded.initialize_from_disk().phase, DesktopUpdatePhase::Idle);
        assert!(!staged_path.exists());
        assert!(state_file_path(tmp.path()).exists());
        assert!(reloaded.is_blocked("2.5.0", &rec.asset_sha256));

        // Simulating macOS rollback: apply_attempts=1 and staged artifact deleted on disk
        // must preserve failed_attempts=1 across restarts and promote to blocked after 2nd failure.
        let tmp_rb = tempfile::tempdir().unwrap();
        let rb_rec = StagedUpdateRecord {
            target_version: "2.5.1".to_string(),
            tag: "v2.5.1".to_string(),
            asset_name: "Zy-Mail-aarch64.dmg".to_string(),
            asset_sha256: "c".repeat(64),
            asset_bytes: 100,
            release_url: "https://github.com/hrygo/Zy-Mail/releases/tag/v2.5.1".to_string(),
            staged_path: tmp_rb
                .path()
                .join("updates/staged/2.5.1/Missing.app")
                .to_string_lossy()
                .into_owned(),
            staged_at_ms: 12345,
            apply_attempts: 1,
        };
        save_persisted_state(
            tmp_rb.path(),
            &PersistedUpdaterState {
                staged: Some(rb_rec.clone()),
                ..PersistedUpdaterState::default()
            },
        )
        .unwrap();
        let rb_state = DesktopUpdaterState::new(tmp_rb.path().to_path_buf(), "2.4.2".to_string());
        assert_eq!(rb_state.initialize_from_disk().phase, DesktopUpdatePhase::Idle);
        assert_eq!(rb_state.failed_attempts_for("2.5.1", &rb_rec.asset_sha256), 1);
        let rb_rec2 = StagedUpdateRecord {
            apply_attempts: 1,
            ..rb_rec.clone()
        };
        save_persisted_state(
            tmp_rb.path(),
            &PersistedUpdaterState {
                staged: Some(rb_rec2),
                last_attempt_version: Some("2.5.1".to_string()),
                last_attempt_sha256: Some(rb_rec.asset_sha256.clone()),
                failed_attempts: 1,
                ..PersistedUpdaterState::default()
            },
        )
        .unwrap();
        let rb_state2 = DesktopUpdaterState::new(tmp_rb.path().to_path_buf(), "2.4.2".to_string());
        assert_eq!(rb_state2.initialize_from_disk().phase, DesktopUpdatePhase::Idle);
        let rb_state3 = DesktopUpdaterState::new(tmp_rb.path().to_path_buf(), "2.4.2".to_string());
        assert_eq!(rb_state3.initialize_from_disk().phase, DesktopUpdatePhase::Idle);
        assert_eq!(rb_state3.failed_attempts_for("2.5.1", &rb_rec.asset_sha256), 1);

        // Two failed attempts with no staged artifact left on disk must promote to blocked_version.
        save_persisted_state(
            tmp_rb.path(),
            &PersistedUpdaterState {
                staged: None,
                last_attempt_version: Some("2.5.1".to_string()),
                last_attempt_sha256: Some(rb_rec.asset_sha256.clone()),
                failed_attempts: MAX_AUTO_APPLY_ATTEMPTS,
                ..PersistedUpdaterState::default()
            },
        )
        .unwrap();
        let rb_blocked = DesktopUpdaterState::new(tmp_rb.path().to_path_buf(), "2.4.2".to_string());
        assert_eq!(rb_blocked.initialize_from_disk().phase, DesktopUpdatePhase::Idle);
        assert!(rb_blocked.is_blocked("2.5.1", &rb_rec.asset_sha256));

        // clear_invalid_staged must persist Error phase into updater.inner and leave other staged versions intact.
        let newer_rec = create_matching_platform_artifact(tmp.path(), "2.6.0");
        let old_rec = create_matching_platform_artifact(tmp.path(), "2.5.0");
        let inv_state = DesktopUpdaterState::new(tmp.path().to_path_buf(), "2.4.2".to_string());
        inv_state.set_phase_snapshot(|inner| {
            inner.staged = Some(old_rec.clone());
            inner.snapshot.phase = DesktopUpdatePhase::ReadyToRestart;
            inner.snapshot.error_message = None;
        });
        let err_snap = inv_state
            .clear_invalid_staged(Some("暂存的更新包已失效".to_string()))
            .unwrap();
        assert_eq!(err_snap.phase, DesktopUpdatePhase::Error);
        assert_eq!(inv_state.snapshot(true).phase, DesktopUpdatePhase::Error);
        assert_eq!(
            inv_state.snapshot(true).error_message.as_deref(),
            Some("暂存的更新包已失效")
        );
        assert!(!PathBuf::from(&old_rec.staged_path).exists());
        assert!(PathBuf::from(&newer_rec.staged_path).exists());

        // Upgrading to >= target version must clear state file and staged artifacts completely.
        let rec2 = create_matching_platform_artifact(tmp.path(), "2.5.0");
        save_persisted_state(
            tmp.path(),
            &PersistedUpdaterState {
                staged: Some(rec2.clone()),
                blocked_version: Some("2.5.0".to_string()),
                blocked_sha256: Some(rec2.asset_sha256.clone()),
                ..PersistedUpdaterState::default()
            },
        )
        .unwrap();
        let upgraded = DesktopUpdaterState::new(tmp.path().to_path_buf(), "2.5.0".to_string());
        assert_eq!(upgraded.initialize_from_disk().phase, DesktopUpdatePhase::Idle);
        assert!(!PathBuf::from(&rec2.staged_path).exists());
        assert!(!state_file_path(tmp.path()).exists());

        // Corrupted updater-state.json recovers cleanly to Idle.
        fs::create_dir_all(updates_root_dir(tmp.path())).unwrap();
        fs::write(state_file_path(tmp.path()), b"{not-valid-json").unwrap();
        let corrupt = DesktopUpdaterState::new(tmp.path().to_path_buf(), "2.4.2".to_string());
        assert_eq!(corrupt.initialize_from_disk().phase, DesktopUpdatePhase::Idle);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_apply_script_handles_spaces_chinese_rollback_and_live_pid_abort() {
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("小原 Mail.app");
        let staged = tmp.path().join("小原 Mail.app.staged");
        let backup = tmp.path().join(".小原 Mail.app.prev");

        fs::create_dir_all(target.join("Contents/MacOS")).unwrap();
        fs::write(target.join("Contents/Info.plist"), b"old").unwrap();
        fs::create_dir_all(staged.join("Contents/MacOS")).unwrap();
        fs::write(staged.join("Contents/Info.plist"), b"new").unwrap();

        let ok = Command::new("/bin/sh")
            .arg("-c")
            .arg(MACOS_APPLY_SCRIPT)
            .arg("_")
            .arg("999999")
            .arg(&target)
            .arg(&staged)
            .arg(&backup)
            .arg("0")
            .status()
            .unwrap();
        assert!(ok.success());
        assert_eq!(fs::read(target.join("Contents/Info.plist")).unwrap(), b"new");
        assert!(!backup.exists());
        assert!(!staged.exists());

        // Roll back when staged bundle is missing.
        let missing_staged = tmp.path().join("Missing.app");
        let fail = Command::new("/bin/sh")
            .arg("-c")
            .arg(MACOS_APPLY_SCRIPT)
            .arg("_")
            .arg("999999")
            .arg(&target)
            .arg(&missing_staged)
            .arg(&backup)
            .arg("0")
            .status()
            .unwrap();
        assert!(!fail.success());
        assert_eq!(fs::read(target.join("Contents/Info.plist")).unwrap(), b"new");
        assert!(!backup.exists());

        // Abort with exit code 13 if parent PID stays alive past wait timeout.
        let mut child = Command::new("/bin/sleep").arg("5").spawn().unwrap();
        let staged2 = tmp.path().join("小原 Mail.app.staged2");
        fs::create_dir_all(staged2.join("Contents/MacOS")).unwrap();
        fs::write(staged2.join("Contents/Info.plist"), b"never-applied").unwrap();
        let alive_abort = Command::new("/bin/sh")
            .arg("-c")
            .arg(MACOS_APPLY_SCRIPT)
            .arg("_")
            .arg(child.id().to_string())
            .arg(&target)
            .arg(&staged2)
            .arg(&backup)
            .arg("0")
            .arg("2")
            .status()
            .unwrap();
        let _ = child.kill();
        let _ = child.wait();
        assert_eq!(alive_abort.code(), Some(13));
        assert_eq!(fs::read(target.join("Contents/Info.plist")).unwrap(), b"new");
        assert!(staged2.exists());
    }

    #[tokio::test]
    async fn enforces_bounded_text_redirect_limits_and_stream_errors() {
        let payload = b"authentic-installer-bytes-0123456789";
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_payload = payload.to_vec();

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let mut req_buf = [0u8; 1024];
                let Ok(n) = socket.read(&mut req_buf).await else {
                    continue;
                };
                let req = String::from_utf8_lossy(&req_buf[..n]);
                let response = if req.contains("GET /bad.bin ") {
                    let body = b"tampered!-installer-bytes-0123456789".to_vec();
                    let mut out = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    )
                    .into_bytes();
                    out.extend_from_slice(&body);
                    out
                } else if req.contains("GET /good.bin ") {
                    let mut out = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        server_payload.len()
                    )
                    .into_bytes();
                    out.extend_from_slice(&server_payload);
                    out
                } else if req.contains("GET /short.bin ") {
                    b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\n12345".to_vec()
                } else if req.contains("GET /big.bin ") {
                    let body = vec![b'x'; payload.len() + 4];
                    let mut out = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    )
                    .into_bytes();
                    out.extend_from_slice(&body);
                    out
                } else if req.contains("GET /oversize-meta ") {
                    let body = vec![b'a'; MAX_METADATA_BYTES + 1];
                    let mut out = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    )
                    .into_bytes();
                    out.extend_from_slice(&body);
                    out
                } else if req.contains("GET /empty-meta ") {
                    b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec()
                } else if req.contains("GET /forbidden ") {
                    b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec()
                } else if req.contains("GET /loop ") {
                    format!(
                        "HTTP/1.1 302 Found\r\nLocation: http://{addr}/loop\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                    .into_bytes()
                } else {
                    b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec()
                };
                let _ = socket.write_all(&response).await;
            }
        });

        let strict_client = build_http_client(Duration::from_secs(5), false).unwrap();
        let strict_err = fetch_bounded_text(&strict_client, &format!("http://{addr}/good.bin"))
            .await
            .unwrap_err();
        assert!(
            !strict_err.contains("为空"),
            "strict_client must reject http scheme before reading body, got: {strict_err}"
        );

        let client = build_http_client(Duration::from_secs(5), true).unwrap();
        assert!(fetch_bounded_text(&client, &format!("http://{addr}/oversize-meta"))
            .await
            .is_err());
        assert!(fetch_bounded_text(&client, &format!("http://{addr}/empty-meta"))
            .await
            .is_err());
        assert!(fetch_bounded_text(&client, &format!("http://{addr}/forbidden"))
            .await
            .is_err());
        assert!(fetch_bounded_text(&client, &format!("http://{addr}/loop"))
            .await
            .is_err());

        let tmp = tempfile::tempdir().unwrap();
        let good_part = tmp.path().join("good.part");
        let good_asset = ValidatedAsset {
            version: "2.5.0".to_string(),
            tag: "v2.5.0".to_string(),
            name: "Zy-Mail-aarch64.dmg".to_string(),
            bytes: payload.len() as u64,
            sha256: sha256_hex(payload),
            release_url: format!("http://{addr}/release"),
            download_url: format!("http://{addr}/good.bin"),
        };
        let mut seen_bytes = 0u64;
        download_and_verify_stream(&client, &good_asset, &good_part, |r, _| {
            seen_bytes = r;
        })
        .await
        .unwrap();
        assert_eq!(seen_bytes, payload.len() as u64);
        assert_eq!(fs::read(&good_part).unwrap(), payload);

        for bad_url in ["/bad.bin", "/short.bin", "/big.bin"] {
            let bad_part = tmp.path().join("bad.part");
            let bad_asset = ValidatedAsset {
                download_url: format!("http://{addr}{bad_url}"),
                ..good_asset.clone()
            };
            assert!(
                download_and_verify_stream(&client, &bad_asset, &bad_part, |_, _| {})
                    .await
                    .is_err(),
                "expected failure for {bad_url}"
            );
            assert!(!bad_part.exists(), "temp file leaked for {bad_url}");
        }

        server.abort();
    }
}
