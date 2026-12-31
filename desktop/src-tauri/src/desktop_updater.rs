//! Native staged silent updater for the standalone desktop shell.
//!
//! Reuses the existing v2.x GitHub Release 8-asset layout (`latest.json` with
//! schema `zymail-release-latest-v1` + `SHA256SUMS` + native installers):
//!
//! 1. Silently checks `latest.json` and `SHA256SUMS` over HTTPS (or loopback
//!    HTTP when `ZYMAIL_DESKTOP_UPDATE_BASE_URL` is explicitly set for tests).
//! 2. Cross-verifies schema, version, byte sizes, and SHA-256 manifests.
//! 3. Streams the platform installer into `<local_dir>/updates/downloads/` and
//!    stages an extracted `.app` (macOS) or verified `.exe` (Windows) into
//!    `<local_dir>/updates/staged/<version>/` without touching the running app.
//! 4. Applies the staged update only after Sidecar shutdown — either on the
//!    user clicking "Restart to Update" (relaunch=true) or on `RunEvent::Exit`
//!    (relaunch=false).

use crate::desktop_events::DesktopEventSubscriptionState;
use crate::desktop_preferences::DesktopPreferencesState;
use crate::ipc_server::now_epoch_ms;
use crate::state_machine::DesktopRuntimeManager;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File};
#[cfg(target_os = "windows")]
use std::io::Read;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use url::Url;

pub const DESKTOP_UPDATE_EVENT: &str = "desktop-update-state";
pub const UPDATE_SCHEMA_VERSION: u32 = 1;
pub const LATEST_SCHEMA: &str = "zymail-release-latest-v1";
pub const CHECKSUM_MANIFEST_NAME: &str = "SHA256SUMS";
pub const LATEST_METADATA_NAME: &str = "latest.json";
pub const UPDATER_STATE_FILE: &str = "updater-state.json";
pub const DEFAULT_GITHUB_REPOSITORY: &str = "hrygo/Zy-Mail";

pub const MAX_AUTO_APPLY_ATTEMPTS: u32 = 2;
pub const MAX_METADATA_BYTES: usize = 64 * 1024;
pub const MAX_INSTALLER_DOWNLOAD_BYTES: u64 = 256 * 1024 * 1024;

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

#[cfg(any(target_os = "macos", test))]
const MACOS_APPLY_SCRIPT: &str = r#"set -u
PID="$1"
TARGET="$2"
STAGED="$3"
BACKUP="$4"
RELAUNCH="$5"

# Wait for the exiting desktop process to release handles (max 15s).
i=0
while [ "$i" -lt 75 ]; do
  if ! kill -0 "$PID" 2>/dev/null; then
    break
  fi
  sleep 0.2
  i=$((i + 1))
done

rm -rf "$BACKUP"
if [ -e "$TARGET" ]; then
  if ! mv "$TARGET" "$BACKUP"; then
    exit 10
  fi
fi

if ! mv "$STAGED" "$TARGET"; then
  if ! ditto --noqtn "$STAGED" "$TARGET"; then
    rm -rf "$TARGET"
    if [ -e "$BACKUP" ]; then
      mv "$BACKUP" "$TARGET" || true
    fi
    exit 11
  fi
fi

if [ ! -e "$TARGET/Contents/Info.plist" ]; then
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
}

pub struct DesktopUpdaterState {
    local_dir: PathBuf,
    current_version: String,
    inner: Mutex<UpdaterInner>,
    op_lock: Arc<tokio::sync::Mutex<()>>,
    apply_dispatched: AtomicBool,
    last_background_check: Mutex<Option<Instant>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LatestDocument {
    schema: String,
    version: String,
    tag: String,
    source_revision: String,
    checksum_manifest: AssetDigest,
    assets: Vec<AssetDigest>,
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
    if let Ok(custom) = std::env::var("ZYMAIL_DESKTOP_UPDATE_BASE_URL") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            let base = validate_update_base_url(trimmed, true)?;
            return Ok((base.clone(), Some(base)));
        }
    }
    let latest = format!("https://github.com/{DEFAULT_GITHUB_REPOSITORY}/releases/latest/download");
    Ok((latest, None))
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

    let doc = LatestDocument {
        schema: raw.schema,
        version: raw.version,
        tag: raw.tag,
        source_revision: raw.source_revision,
        checksum_manifest: raw.checksum_manifest,
        assets: by_name.values().cloned().collect(),
    };
    let target_name = asset_name_for_platform(platform);
    let selected = doc
        .assets
        .iter()
        .find(|item| item.name == target_name)
        .ok_or_else(|| format!("missing platform asset: {target_name}"))?;

    let release_url = format!(
        "https://github.com/{DEFAULT_GITHUB_REPOSITORY}/releases/tag/{}",
        doc.tag
    );
    let download_base = match override_download_base {
        Some(base) => base.trim_end_matches('/').to_string(),
        None => format!(
            "https://github.com/{DEFAULT_GITHUB_REPOSITORY}/releases/download/{}",
            doc.tag
        ),
    };
    Ok(ValidatedAsset {
        version: doc.version,
        tag: doc.tag,
        name: selected.name.clone(),
        bytes: selected.bytes,
        sha256: selected.sha256.clone(),
        release_url,
        download_url: format!("{download_base}/{}", selected.name),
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
    if lower.contains("\\target\\debug\\") || lower.contains("\\target\\release\\") {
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

fn read_staged_record(local_dir: &Path) -> Option<StagedUpdateRecord> {
    let raw = fs::read_to_string(state_file_path(local_dir)).ok()?;
    serde_json::from_str::<StagedUpdateRecord>(&raw).ok()
}

fn save_staged_record(local_dir: &Path, record: &StagedUpdateRecord) -> Result<(), String> {
    let json = serde_json::to_vec_pretty(record).map_err(|e| format!("序列化更新状态失败：{e}"))?;
    write_atomic_private(&state_file_path(local_dir), &json)
}

fn clear_updater_artifacts(local_dir: &Path) {
    let root = updates_root_dir(local_dir);
    let _ = fs::remove_file(root.join(UPDATER_STATE_FILE));
    let _ = fs::remove_dir_all(root.join("staged"));
    let _ = fs::remove_dir_all(root.join("downloads"));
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

#[cfg(any(target_os = "macos", test))]
fn validate_staged_app_bundle(app_path: &Path) -> Result<(), String> {
    let canonical_root =
        fs::canonicalize(app_path).map_err(|e| format!("无法解析暂存应用包：{e}"))?;
    if !canonical_root.join("Contents/Info.plist").is_file()
        || !canonical_root.join("Contents/MacOS").is_dir()
    {
        return Err("暂存的应用包结构不完整".to_string());
    }
    let mut stack = vec![canonical_root.clone()];
    while let Some(dir) = stack.pop() {
        let entries = fs::read_dir(&dir).map_err(|e| format!("扫描暂存应用包失败：{e}"))?;
        for entry in entries.flatten() {
            let path = entry.path();
            let meta = fs::symlink_metadata(&path)
                .map_err(|e| format!("读取暂存应用包条目失败：{e}"))?;
            if meta.file_type().is_symlink() {
                let link_target = fs::read_link(&path)
                    .map_err(|e| format!("读取暂存应用包符号链接失败：{e}"))?;
                if link_target.is_absolute() {
                    if !link_target.starts_with(&canonical_root) {
                        return Err("暂存应用包包含越界绝对符号链接".to_string());
                    }
                } else {
                    let parent = path.parent().unwrap_or(&canonical_root);
                    let mut depth: i64 = parent
                        .strip_prefix(&canonical_root)
                        .map(|rel| rel.components().count() as i64)
                        .unwrap_or(0);
                    for component in link_target.components() {
                        match component {
                            Component::ParentDir => {
                                depth -= 1;
                                if depth < 0 {
                                    return Err("暂存应用包包含越界相对符号链接".to_string());
                                }
                            }
                            Component::Normal(_) => depth += 1,
                            _ => {}
                        }
                    }
                }
            } else if meta.is_dir() {
                stack.push(path);
            }
        }
    }
    Ok(())
}

fn verify_staged_artifact_on_disk(record: &StagedUpdateRecord) -> bool {
    let staged_path = Path::new(&record.staged_path);
    #[cfg(target_os = "macos")]
    {
        staged_path.is_dir() && validate_staged_app_bundle(staged_path).is_ok()
    }
    #[cfg(target_os = "windows")]
    {
        if !staged_path.is_file() {
            return false;
        }
        matches!(
            sha256_file_hex(staged_path),
            Ok((bytes, digest)) if bytes == record.asset_bytes && digest == record.asset_sha256
        )
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        staged_path.exists()
    }
}

fn build_http_client(timeout: Duration) -> Result<reqwest::Client, String> {
    let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 10 {
            return attempt.error("too many redirects");
        }
        let target = attempt.url();
        let prev_was_https = attempt
            .previous()
            .last()
            .is_some_and(|u| u.scheme() == "https");
        let is_safe_http = target.scheme() == "http"
            && target.host_str().is_some_and(is_loopback_host);
        if prev_was_https && target.scheme() != "https" && !is_safe_http {
            return attempt.error("refusing HTTPS downgrade redirect");
        }
        if target.scheme() != "https" && !is_safe_http {
            return attempt.error("disallowed redirect scheme");
        }
        attempt.follow()
    });
    reqwest::Client::builder()
        .timeout(timeout)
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

    let apps: Vec<PathBuf> = fs::read_dir(&mount_point)
        .map_err(|e| format!("读取 DMG 内容失败：{e}"))?
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir() && path.extension().and_then(|e| e.to_str()) == Some("app"))
        .collect();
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

    if let Err(err) = validate_staged_app_bundle(&staging_app) {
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
pub fn windows_nsis_args(relaunch: bool) -> Vec<&'static str> {
    if relaunch {
        vec!["/S", "/UPDATE", "/NORESTART", "/RELAUNCH"]
    } else {
        vec!["/S", "/UPDATE", "/NORESTART"]
    }
}

#[cfg(target_os = "macos")]
fn spawn_platform_applier(
    pid: u32,
    target_path: &Path,
    staged_path: &Path,
    relaunch: bool,
) -> Result<(), String> {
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
        .stderr(std::process::Stdio::null());
    cmd.spawn()
        .map(|_| ())
        .map_err(|e| format!("启动更新替换进程失败：{e}"))
}

#[cfg(target_os = "windows")]
fn spawn_platform_applier(
    _pid: u32,
    _target_path: &Path,
    staged_path: &Path,
    relaunch: bool,
) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    let mut cmd = Command::new(staged_path);
    cmd.args(windows_nsis_args(relaunch))
        .creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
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
) -> Result<(), String> {
    Err("当前平台不支持原生静默升级".to_string())
}

impl DesktopUpdaterState {
    pub fn new(local_dir: PathBuf, current_version: String) -> Self {
        let mut staged = read_staged_record(&local_dir);
        let mut initial_phase = DesktopUpdatePhase::Idle;
        let mut target_version = None;
        let mut release_url = None;
        let mut staged_at_ms = None;

        if let Some(record) = staged.take() {
            let is_newer = compare_stable_semver(&record.target_version, &current_version)
                .is_ok_and(|ord| ord == std::cmp::Ordering::Greater);
            if !is_newer || record.apply_attempts >= MAX_AUTO_APPLY_ATTEMPTS {
                clear_updater_artifacts(&local_dir);
            } else if verify_staged_artifact_on_disk(&record) {
                initial_phase = DesktopUpdatePhase::ReadyToRestart;
                target_version = Some(record.target_version.clone());
                release_url = Some(record.release_url.clone());
                staged_at_ms = Some(record.staged_at_ms);
                staged = Some(record);
            } else {
                clear_updater_artifacts(&local_dir);
            }
        }

        let ready_to_restart = initial_phase == DesktopUpdatePhase::ReadyToRestart;
        Self {
            local_dir,
            current_version: current_version.clone(),
            inner: Mutex::new(UpdaterInner {
                snapshot: DesktopUpdateSnapshot {
                    schema_version: UPDATE_SCHEMA_VERSION,
                    phase: initial_phase,
                    auto_update_enabled: true,
                    current_version,
                    target_version,
                    release_url,
                    staged_at_ms,
                    last_checked_at_ms: None,
                    download_received_bytes: 0,
                    download_total_bytes: None,
                    unsupported_reason: None,
                    error_message: None,
                    ready_to_restart,
                },
                staged,
            }),
            op_lock: Arc::new(tokio::sync::Mutex::new(())),
            apply_dispatched: AtomicBool::new(false),
            last_background_check: Mutex::new(None),
        }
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
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let record = guard.staged.as_mut()?;
        if record.apply_attempts >= MAX_AUTO_APPLY_ATTEMPTS {
            return None;
        }
        record.apply_attempts = record.apply_attempts.saturating_add(1);
        let updated = record.clone();
        guard.snapshot.phase = DesktopUpdatePhase::Applying;
        guard.snapshot.ready_to_restart = false;
        drop(guard);
        let _ = save_staged_record(&self.local_dir, &updated);
        Some(updated)
    }
}

fn emit_update_state<R: Runtime>(app: &AppHandle<R>, snapshot: &DesktopUpdateSnapshot) {
    let _ = app.emit_to("main", DESKTOP_UPDATE_EVENT, snapshot.clone());
    crate::tray::refresh_system_tray(app);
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
        let auto_enabled = prefs.is_auto_update_enabled();
        let should_download = auto_download_override.unwrap_or(auto_enabled);
        let local_dir = updater.local_dir.clone();
        let current_version = updater.current_version.clone();
        let op_lock = updater.op_lock.clone();

        let Ok(_permit) = op_lock.try_lock() else {
            return updater.snapshot(auto_enabled);
        };

        // Keep an already-staged newer version intact without re-downloading.
        if let Some(staged) = updater.staged_record() {
            let is_newer = compare_stable_semver(&staged.target_version, &current_version)
                .is_ok_and(|o| o == std::cmp::Ordering::Greater);
            if is_newer
                && staged.apply_attempts < MAX_AUTO_APPLY_ATTEMPTS
                && verify_staged_artifact_on_disk(&staged)
                && !manual
            {
                return updater.snapshot(auto_enabled);
            }
        }

        let Some(platform) = current_platform_kind() else {
            let snap = updater.set_phase_snapshot(|inner| {
                inner.snapshot.phase = DesktopUpdatePhase::Unsupported;
                inner.snapshot.auto_update_enabled = auto_enabled;
                inner.snapshot.unsupported_reason = Some(unsupported_reason_message("other").to_string());
                inner.snapshot.last_checked_at_ms = Some(now_epoch_ms());
            });
            if manual {
                emit_update_state(&app_handle, &snap);
            }
            return snap;
        };

        let target_check = check_current_install_target();
        let endpoints = match resolve_endpoints() {
            Ok(ep) => ep,
            Err(err) => {
                let snap = updater.set_phase_snapshot(|inner| {
                    inner.snapshot.auto_update_enabled = auto_enabled;
                    inner.snapshot.last_checked_at_ms = Some(now_epoch_ms());
                    if manual {
                        inner.snapshot.phase = DesktopUpdatePhase::Error;
                        inner.snapshot.error_message = Some(err);
                    }
                });
                if manual {
                    emit_update_state(&app_handle, &snap);
                }
                return snap;
            }
        };

        if manual {
            let snap = updater.set_phase_snapshot(|inner| {
                inner.snapshot.phase = DesktopUpdatePhase::Checking;
                inner.snapshot.auto_update_enabled = auto_enabled;
                inner.snapshot.error_message = None;
                inner.snapshot.unsupported_reason = None;
            });
            emit_update_state(&app_handle, &snap);
        }

        let meta_client = match build_http_client(METADATA_TIMEOUT) {
            Ok(c) => c,
            Err(err) => {
                tracing::warn!(error = %err, "Failed to build update metadata HTTP client");
                let snap = updater.set_phase_snapshot(|inner| {
                    inner.snapshot.auto_update_enabled = auto_enabled;
                    if manual {
                        inner.snapshot.phase = DesktopUpdatePhase::Error;
                        inner.snapshot.error_message = Some(err);
                    } else if inner.staged.is_none() {
                        inner.snapshot.phase = DesktopUpdatePhase::Idle;
                    }
                });
                if manual {
                    emit_update_state(&app_handle, &snap);
                }
                return snap;
            }
        };

        let latest_url = format!("{}/{LATEST_METADATA_NAME}", endpoints.0);
        let sums_url = format!("{}/{CHECKSUM_MANIFEST_NAME}", endpoints.0);
        let (latest_res, sums_res) = tokio::join!(
            fetch_bounded_text(&meta_client, &latest_url),
            fetch_bounded_text(&meta_client, &sums_url),
        );
        let (latest_raw, checksum_raw) = match (latest_res, sums_res) {
            (Ok(l), Ok(s)) => (l, s),
            (l, s) => {
                let msg = l.err().or_else(|| s.err()).unwrap_or_else(|| "网络错误".to_string());
                tracing::info!(error = %msg, manual, "Desktop update check failed");
                let snap = updater.set_phase_snapshot(|inner| {
                    inner.snapshot.auto_update_enabled = auto_enabled;
                    inner.snapshot.last_checked_at_ms = Some(now_epoch_ms());
                    if manual {
                        inner.snapshot.phase = DesktopUpdatePhase::Error;
                        inner.snapshot.error_message = Some(msg);
                    } else if inner.staged.is_none() {
                        inner.snapshot.phase = DesktopUpdatePhase::Idle;
                    }
                });
                if manual {
                    emit_update_state(&app_handle, &snap);
                }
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
                    inner.snapshot.auto_update_enabled = auto_enabled;
                    inner.snapshot.last_checked_at_ms = Some(now_epoch_ms());
                    if manual {
                        inner.snapshot.phase = DesktopUpdatePhase::Error;
                        inner.snapshot.error_message = Some(msg);
                    } else if inner.staged.is_none() {
                        inner.snapshot.phase = DesktopUpdatePhase::Idle;
                    }
                });
                if manual {
                    emit_update_state(&app_handle, &snap);
                }
                return snap;
            }
        };

        let is_newer = compare_stable_semver(&asset.version, &current_version)
            .is_ok_and(|o| o == std::cmp::Ordering::Greater);
        if !is_newer {
            let snap = updater.set_phase_snapshot(|inner| {
                inner.snapshot.auto_update_enabled = auto_enabled;
                inner.snapshot.last_checked_at_ms = Some(now_epoch_ms());
                inner.snapshot.error_message = None;
                inner.snapshot.unsupported_reason = None;
                if inner.staged.is_none() {
                    inner.snapshot.phase = DesktopUpdatePhase::UpToDate;
                    inner.snapshot.target_version = None;
                    inner.snapshot.release_url = None;
                }
            });
            if manual {
                emit_update_state(&app_handle, &snap);
            }
            return snap;
        }

        if let Some(staged) = updater.staged_record() {
            if staged.target_version == asset.version
                && staged.asset_sha256 == asset.sha256
                && verify_staged_artifact_on_disk(&staged)
                && staged.apply_attempts < MAX_AUTO_APPLY_ATTEMPTS
            {
                let snap = updater.set_phase_snapshot(|inner| {
                    inner.snapshot.phase = DesktopUpdatePhase::ReadyToRestart;
                    inner.snapshot.auto_update_enabled = auto_enabled;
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

        if let InstallTargetCheck::Unsupported(reason) = target_check {
            let snap = updater.set_phase_snapshot(|inner| {
                inner.snapshot.phase = DesktopUpdatePhase::Unsupported;
                inner.snapshot.auto_update_enabled = auto_enabled;
                inner.snapshot.last_checked_at_ms = Some(now_epoch_ms());
                inner.snapshot.target_version = Some(asset.version.clone());
                inner.snapshot.release_url = Some(asset.release_url.clone());
                inner.snapshot.unsupported_reason = Some(unsupported_reason_message(reason).to_string());
                inner.snapshot.error_message = None;
            });
            if manual {
                emit_update_state(&app_handle, &snap);
            }
            return snap;
        }

        if !should_download {
            let snap = updater.set_phase_snapshot(|inner| {
                inner.snapshot.phase = DesktopUpdatePhase::Available;
                inner.snapshot.auto_update_enabled = auto_enabled;
                inner.snapshot.last_checked_at_ms = Some(now_epoch_ms());
                inner.snapshot.target_version = Some(asset.version.clone());
                inner.snapshot.release_url = Some(asset.release_url.clone());
                inner.snapshot.download_received_bytes = 0;
                inner.snapshot.download_total_bytes = Some(asset.bytes);
                inner.snapshot.error_message = None;
            });
            if manual {
                emit_update_state(&app_handle, &snap);
            }
            return snap;
        }

        let dl_client = match build_http_client(DOWNLOAD_TIMEOUT) {
            Ok(c) => c,
            Err(err) => {
                let snap = updater.set_phase_snapshot(|inner| {
                    inner.snapshot.auto_update_enabled = auto_enabled;
                    if manual {
                        inner.snapshot.phase = DesktopUpdatePhase::Error;
                        inner.snapshot.error_message = Some(err);
                    }
                });
                if manual {
                    emit_update_state(&app_handle, &snap);
                }
                return snap;
            }
        };

        let start_snap = updater.set_phase_snapshot(|inner| {
            inner.snapshot.phase = DesktopUpdatePhase::Downloading;
            inner.snapshot.auto_update_enabled = auto_enabled;
            inner.snapshot.target_version = Some(asset.version.clone());
            inner.snapshot.release_url = Some(asset.release_url.clone());
            inner.snapshot.download_received_bytes = 0;
            inner.snapshot.download_total_bytes = Some(asset.bytes);
            inner.snapshot.error_message = None;
        });
        if manual {
            emit_update_state(&app_handle, &start_snap);
        }

        let part_path = updates_root_dir(&local_dir)
            .join("downloads")
            .join(format!("{}-{}.part", asset.version, asset.name));
        let last_emit = Arc::new(Mutex::new(Instant::now()));
        let app_progress = app_handle.clone();
        let dl_res = download_and_verify_stream(&dl_client, &asset, &part_path, |recv, total| {
            let mut guard = updater.inner.lock().unwrap_or_else(|p| p.into_inner());
            guard.snapshot.download_received_bytes = recv;
            guard.snapshot.download_total_bytes = Some(total);
            let should_emit = if manual {
                let mut t = last_emit.lock().unwrap_or_else(|p| p.into_inner());
                if recv == total || t.elapsed() >= Duration::from_millis(500) {
                    *t = Instant::now();
                    true
                } else {
                    false
                }
            } else {
                false
            };
            let snap_clone = if should_emit {
                Some(guard.snapshot.clone())
            } else {
                None
            };
            drop(guard);
            if let Some(s) = snap_clone {
                let _ = app_progress.emit_to("main", DESKTOP_UPDATE_EVENT, s);
            }
        })
        .await;

        if let Err(msg) = dl_res {
            tracing::warn!(error = %msg, version = %asset.version, "Silent desktop update download failed");
            let snap = updater.set_phase_snapshot(|inner| {
                inner.snapshot.auto_update_enabled = auto_enabled;
                inner.snapshot.download_received_bytes = 0;
                inner.snapshot.download_total_bytes = None;
                if manual {
                    inner.snapshot.phase = DesktopUpdatePhase::Error;
                    inner.snapshot.error_message = Some(msg);
                } else if inner.staged.is_none() {
                    inner.snapshot.phase = DesktopUpdatePhase::Idle;
                }
            });
            if manual {
                emit_update_state(&app_handle, &snap);
            }
            return snap;
        }

        let staging_snap = updater.set_phase_snapshot(|inner| {
            inner.snapshot.phase = DesktopUpdatePhase::Staging;
            inner.snapshot.download_received_bytes = asset.bytes;
            inner.snapshot.download_total_bytes = Some(asset.bytes);
        });
        if manual {
            emit_update_state(&app_handle, &staging_snap);
        }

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
                let _ = fs::remove_file(&part_path);
                tracing::warn!(error = %msg, version = %asset.version, "Failed to stage desktop update");
                let snap = updater.set_phase_snapshot(|inner| {
                    inner.snapshot.auto_update_enabled = auto_enabled;
                    if manual {
                        inner.snapshot.phase = DesktopUpdatePhase::Error;
                        inner.snapshot.error_message = Some(msg);
                    } else if inner.staged.is_none() {
                        inner.snapshot.phase = DesktopUpdatePhase::Idle;
                    }
                });
                if manual {
                    emit_update_state(&app_handle, &snap);
                }
                return snap;
            }
        };

        let now = now_epoch_ms();
        let record = StagedUpdateRecord {
            target_version: asset.version.clone(),
            tag: asset.tag.clone(),
            asset_name: asset.name.clone(),
            asset_sha256: asset.sha256.clone(),
            asset_bytes: asset.bytes,
            release_url: asset.release_url.clone(),
            staged_path: staged_path.to_string_lossy().into_owned(),
            staged_at_ms: now,
            apply_attempts: 0,
        };
        if let Err(msg) = save_staged_record(&local_dir, &record) {
            tracing::warn!(error = %msg, "Failed to persist staged update record");
            let snap = updater.set_phase_snapshot(|inner| {
                inner.snapshot.auto_update_enabled = auto_enabled;
                if manual {
                    inner.snapshot.phase = DesktopUpdatePhase::Error;
                    inner.snapshot.error_message = Some(msg);
                }
            });
            if manual {
                emit_update_state(&app_handle, &snap);
            }
            return snap;
        }
        cleanup_stale_dirs(&local_dir, &asset.version);

        let ready_snap = updater.set_phase_snapshot(|inner| {
            inner.staged = Some(record);
            inner.snapshot.phase = DesktopUpdatePhase::ReadyToRestart;
            inner.snapshot.auto_update_enabled = auto_enabled;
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
        ready_snap
    }
}

pub fn trigger_restart_to_apply<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let updater = app.state::<DesktopUpdaterState>();
    let Some(record) = updater.staged_record() else {
        return Err("没有已就绪的待安装更新".to_string());
    };
    if !verify_staged_artifact_on_disk(&record) {
        clear_updater_artifacts(&updater.local_dir);
        let snap = updater.set_phase_snapshot(|inner| {
            inner.staged = None;
            inner.snapshot.phase = DesktopUpdatePhase::Error;
            inner.snapshot.target_version = None;
            inner.snapshot.staged_at_ms = None;
            inner.snapshot.error_message = Some("暂存的更新包已失效，请重新检查更新".to_string());
        });
        emit_update_state(app, &snap);
        return Err("暂存的更新包已失效".to_string());
    }
    let target_path = match check_current_install_target() {
        InstallTargetCheck::Writable(path) => path,
        InstallTargetCheck::Unsupported(reason) => {
            return Err(unsupported_reason_message(reason).to_string());
        }
    };
    if updater
        .apply_dispatched
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Ok(());
    }
    let Some(updated_record) = updater.mark_apply_attempt() else {
        updater.apply_dispatched.store(false, Ordering::SeqCst);
        return Err("该版本已达到自动升级重试上限，请手动下载替换".to_string());
    };

    let applying_snap = updater.snapshot(app.state::<DesktopPreferencesState>().is_auto_update_enabled());
    emit_update_state(app, &applying_snap);

    app.state::<DesktopEventSubscriptionState>().stop();
    app.state::<DesktopRuntimeManager>().shutdown_sync();

    let staged_path = PathBuf::from(&updated_record.staged_path);
    if let Err(err) = spawn_platform_applier(std::process::id(), &target_path, &staged_path, true) {
        updater.apply_dispatched.store(false, Ordering::SeqCst);
        return Err(err);
    }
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
    if updater.ready_version().is_none() {
        return;
    }
    if !verify_staged_artifact_on_disk(&record) {
        clear_updater_artifacts(&updater.local_dir);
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
    if let Err(err) = spawn_platform_applier(std::process::id(), &target_path, &staged_path, false) {
        tracing::warn!(error = %err, "Failed to launch silent update applier on exit");
        updater.apply_dispatched.store(false, Ordering::SeqCst);
    } else {
        tracing::info!(
            target_version = %updated_record.target_version,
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
        tokio::time::sleep(INITIAL_CHECK_DELAY).await;
        loop {
            if app_handle
                .state::<DesktopPreferencesState>()
                .is_auto_update_enabled()
            {
                if let Ok(mut guard) = app_handle
                    .state::<DesktopUpdaterState>()
                    .last_background_check
                    .lock()
                {
                    *guard = Some(Instant::now());
                }
                let _ = run_check_and_stage(&app_handle, false, None).await;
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

    #[test]
    fn validates_semver_and_checksum_manifest() {
        assert_eq!(compare_stable_semver("2.4.3", "2.4.2").unwrap(), std::cmp::Ordering::Greater);
        assert_eq!(compare_stable_semver("2.10.0", "2.9.9").unwrap(), std::cmp::Ordering::Greater);
        assert_eq!(compare_stable_semver("2.4.2", "2.4.2").unwrap(), std::cmp::Ordering::Equal);
        assert!(parse_stable_semver("2.04.1").is_err());
        assert!(parse_stable_semver("2.4.1-beta.1").is_err());

        let (latest, sums, sha) = sample_manifest("2.5.0", "Zy-Mail-aarch64.dmg", b"hello-dmg");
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
        assert!(validate_update_base_url("https://user:pass@github.com/x", false).is_err());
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
    }

    #[test]
    fn windows_nsis_args_toggle_relaunch_flag() {
        assert_eq!(windows_nsis_args(false), vec!["/S", "/UPDATE", "/NORESTART"]);
        assert_eq!(
            windows_nsis_args(true),
            vec!["/S", "/UPDATE", "/NORESTART", "/RELAUNCH"]
        );
    }

    #[test]
    fn state_recovers_ready_cleans_older_and_caps_apply_attempts() {
        let tmp = tempfile::tempdir().unwrap();
        let staged_app = tmp.path().join("updates/staged/2.5.0/Test.app");
        fs::create_dir_all(staged_app.join("Contents/MacOS")).unwrap();
        fs::write(staged_app.join("Contents/Info.plist"), b"plist").unwrap();

        let rec = StagedUpdateRecord {
            target_version: "2.5.0".to_string(),
            tag: "v2.5.0".to_string(),
            asset_name: "Zy-Mail-aarch64.dmg".to_string(),
            asset_sha256: "a".repeat(64),
            asset_bytes: 100,
            release_url: "https://github.com/hrygo/Zy-Mail/releases/tag/v2.5.0".to_string(),
            staged_path: staged_app.to_string_lossy().into_owned(),
            staged_at_ms: 12345,
            apply_attempts: 0,
        };
        save_staged_record(tmp.path(), &rec).unwrap();

        let state = DesktopUpdaterState::new(tmp.path().to_path_buf(), "2.4.2".to_string());
        let snap = state.snapshot(true);
        assert_eq!(snap.phase, DesktopUpdatePhase::ReadyToRestart);
        assert!(snap.ready_to_restart);
        assert_eq!(snap.target_version.as_deref(), Some("2.5.0"));

        assert!(state.mark_apply_attempt().is_some());
        assert!(state.mark_apply_attempt().is_some());
        assert!(state.mark_apply_attempt().is_none());

        // Reloading after reaching MAX_AUTO_APPLY_ATTEMPTS must clear artifacts.
        let reloaded = DesktopUpdaterState::new(tmp.path().to_path_buf(), "2.4.2".to_string());
        assert_eq!(reloaded.snapshot(true).phase, DesktopUpdatePhase::Idle);
        assert!(!state_file_path(tmp.path()).exists());

        // Reloading after upgrading to >= target version must also clean up.
        fs::create_dir_all(staged_app.join("Contents/MacOS")).unwrap();
        fs::write(staged_app.join("Contents/Info.plist"), b"plist").unwrap();
        save_staged_record(tmp.path(), &rec).unwrap();
        let upgraded = DesktopUpdaterState::new(tmp.path().to_path_buf(), "2.5.0".to_string());
        assert_eq!(upgraded.snapshot(true).phase, DesktopUpdatePhase::Idle);
        assert!(!staged_app.exists());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_apply_script_replaces_atomically_and_rolls_back_on_failure() {
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("App.app");
        let staged = tmp.path().join("Staged.app");
        let backup = tmp.path().join(".App.app.prev");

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

        // Now force rollback by supplying a non-existent staged app.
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
    }

    #[tokio::test]
    async fn streams_verifies_and_rejects_tampered_payload_from_loopback_server() {
        let payload = b"authentic-installer-bytes-0123456789";
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_payload = payload.to_vec();

        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut req_buf = [0u8; 1024];
                let n = socket.read(&mut req_buf).await.unwrap();
                let req = String::from_utf8_lossy(&req_buf[..n]);
                let body = if req.contains("/bad.bin") {
                    b"tampered!-installer-bytes-0123456789".to_vec()
                } else {
                    server_payload.clone()
                };
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                socket.write_all(header.as_bytes()).await.unwrap();
                socket.write_all(&body).await.unwrap();
            }
        });

        let client = build_http_client(Duration::from_secs(5)).unwrap();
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

        let bad_part = tmp.path().join("bad.part");
        let bad_asset = ValidatedAsset {
            download_url: format!("http://{addr}/bad.bin"),
            ..good_asset
        };
        assert!(
            download_and_verify_stream(&client, &bad_asset, &bad_part, |_, _| {})
                .await
                .is_err()
        );
        assert!(!bad_part.exists());

        server.await.unwrap();
    }
}
