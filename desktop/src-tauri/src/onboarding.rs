//! Public-default first-install product-profile onboarding.
//!
//! A fresh desktop install has no `policies/product-profile.json` (that file is
//! private organization data). Without it the WebUI's Coremail session import
//! fails with `PROFILE_UNAVAILABLE`. The native welcome flow collects the
//! Webmail URL and account email, validates them, and atomically writes a
//! public-default profile before opening the login window.

use serde::Serialize;
use serde_json::{json, Value};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const PRODUCT_PROFILE_KIND: &str = "zymail-product-profile";
pub const PRODUCT_PROFILE_SCHEMA_VERSION: u64 = 1;
pub const PUBLIC_ONBOARDING_PROFILE_ID: &str = "public-onboarding";
pub const PUBLIC_CREDENTIAL_SERVICE: &str = "zymail-public";
pub const PUBLIC_SERVICE_NAME: &str = "com.zymail.webui";
pub const PRODUCT_PROFILE_FILE: &str = "product-profile.json";
pub const RECIPIENT_POLICY_KIND: &str = "zymail-recipient-policy";
pub const RECIPIENT_POLICY_SCHEMA_VERSION: u64 = 1;
pub const RECIPIENT_POLICY_DEFAULT_VERSION: &str = "1.0.0";
pub const RECIPIENT_POLICY_MATCH_MODE: &str = "exact_email";
pub const RECIPIENT_POLICY_FILE: &str = "recipient-policy.json";

const PRODUCT_PROFILE_ALLOWED_KEYS: [&str; 8] = [
    "kind",
    "schema_version",
    "profile_id",
    "webmail_url",
    "coremail_api_base",
    "credential_service",
    "service_name",
    "automation",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicProfileOnboardingResult {
    pub status: String,
    pub profile_path: String,
    pub webmail_url: String,
    pub coremail_api_base: String,
    pub profile_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecipientPolicyInitResult {
    pub status: String,
    pub policy_path: String,
    pub policy_version: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ExistingProfile {
    profile_id: String,
    webmail_url: String,
    coremail_api_base: String,
}

pub fn product_profile_path(data_dir: &Path) -> PathBuf {
    data_dir.join("policies").join(PRODUCT_PROFILE_FILE)
}

fn invalid_onboarding(message: &str) -> String {
    format!("PROFILE_ONBOARDING_INVALID: {message}")
}

fn invalid_existing(reason: &str) -> String {
    format!("PROFILE_INVALID: 现有产品配置无效（{reason}），已拒绝覆盖")
}

fn is_valid_profile_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() < 2 || bytes.len() > 64 {
        return false;
    }
    let first = bytes[0] as char;
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    bytes[1..].iter().all(|byte| {
        let character = *byte as char;
        character.is_ascii_lowercase()
            || character.is_ascii_digit()
            || matches!(character, '.' | '_' | '-')
    })
}

fn is_valid_domain(domain: &str) -> bool {
    if domain.is_empty() || domain.len() > 253 || !domain.contains('.') {
        return false;
    }
    let labels: Vec<&str> = domain.split('.').collect();
    if labels.len() < 2 {
        return false;
    }
    for label in &labels {
        if label.is_empty() || label.len() > 63 {
            return false;
        }
        if label.starts_with('-') || label.ends_with('-') {
            return false;
        }
        if !label
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-')
        {
            return false;
        }
    }
    let tld = labels[labels.len() - 1];
    tld.len() >= 2 && tld.chars().all(|character| character.is_ascii_alphabetic())
}

/// Validate and canonicalize the account email collected by the native welcome
/// form. The email is not stored in product-profile.json (account identity is
/// recorded later by the desktop shell); validating it here keeps a typo from
/// reaching the login and harvest flow.
pub fn normalize_onboarding_email(email: &str) -> Result<String, String> {
    let trimmed = email.trim();
    if trimmed.is_empty() {
        return Err(invalid_onboarding("请填写完整邮箱账号"));
    }
    if trimmed.len() > 254
        || trimmed
            .chars()
            .any(|character| character.is_whitespace() || character.is_control())
    {
        return Err(invalid_onboarding("邮箱账号格式不正确"));
    }
    let mut parts = trimmed.split('@');
    let local = parts.next().unwrap_or_default();
    let domain = parts.next().unwrap_or_default();
    if parts.next().is_some() || local.is_empty() || domain.is_empty() {
        return Err(invalid_onboarding("邮箱账号格式不正确"));
    }
    if local.len() > 64 || local.starts_with('.') || local.ends_with('.') || local.contains("..") {
        return Err(invalid_onboarding("邮箱账号格式不正确"));
    }
    let local_allowed = ".!#$%&'*+-/=?^_\x60{|}~";
    if !local
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || local_allowed.contains(character))
    {
        return Err(invalid_onboarding("邮箱账号格式不正确"));
    }
    if !is_valid_domain(domain) {
        return Err(invalid_onboarding("邮箱账号格式不正确"));
    }
    Ok(trimmed.to_ascii_lowercase())
}

fn parse_simple_https_url(value: &str) -> Result<url::Url, String> {
    let parsed =
        url::Url::parse(value).map_err(|_| "必须是以 https:// 开头的有效地址".to_string())?;
    if parsed.scheme() != "https" {
        return Err("必须使用 https:// 地址".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("地址不能包含用户名或密码".to_string());
    }
    if parsed.host_str().is_none() {
        return Err("地址缺少主机名".to_string());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("地址不能包含查询参数或锚点".to_string());
    }
    Ok(parsed)
}

/// Validate the Webmail URL collected by the welcome form and derive the
/// Coremail API base from its origin.
pub fn normalize_webmail_url(webmail_url: &str) -> Result<(String, String), String> {
    let trimmed = webmail_url.trim();
    if trimmed.is_empty() {
        return Err(invalid_onboarding("请填写 Coremail 登录地址"));
    }
    if trimmed
        .chars()
        .any(|character| character.is_whitespace() || character.is_control())
    {
        return Err(invalid_onboarding("Coremail 登录地址格式不正确"));
    }
    let parsed = parse_simple_https_url(trimmed).map_err(|reason| invalid_onboarding(&reason))?;
    let webmail = parsed.to_string();
    let mut api_base = parsed;
    api_base.set_path("/coremail");
    api_base.set_query(None);
    api_base.set_fragment(None);
    Ok((webmail, api_base.to_string()))
}

/// Build the public-default onboarding profile document. It carries no
/// organization data; optional automation names fall back to the built-in
/// public defaults in src/product-profile.js.
pub fn build_public_onboarding_profile_document(
    webmail_url: &str,
    email: &str,
) -> Result<Value, String> {
    normalize_onboarding_email(email)?;
    let (webmail, coremail_api_base) = normalize_webmail_url(webmail_url)?;
    Ok(json!({
        "kind": PRODUCT_PROFILE_KIND,
        "schema_version": PRODUCT_PROFILE_SCHEMA_VERSION,
        "profile_id": PUBLIC_ONBOARDING_PROFILE_ID,
        "webmail_url": webmail,
        "coremail_api_base": coremail_api_base,
        "credential_service": PUBLIC_CREDENTIAL_SERVICE,
        "service_name": PUBLIC_SERVICE_NAME,
    }))
}

fn validate_existing_profile(document: &Value) -> Result<ExistingProfile, String> {
    let object = document
        .as_object()
        .ok_or_else(|| invalid_existing("不是 JSON 对象"))?;
    if object
        .keys()
        .any(|key| !PRODUCT_PROFILE_ALLOWED_KEYS.contains(&key.as_str()))
    {
        return Err(invalid_existing("包含不支持的字段"));
    }
    if object.get("kind").and_then(Value::as_str) != Some(PRODUCT_PROFILE_KIND) {
        return Err(invalid_existing("kind 不匹配"));
    }
    if object.get("schema_version").and_then(Value::as_u64) != Some(PRODUCT_PROFILE_SCHEMA_VERSION)
    {
        return Err(invalid_existing("schema_version 不受支持"));
    }
    let profile_id = object
        .get("profile_id")
        .and_then(Value::as_str)
        .filter(|value| is_valid_profile_id(value))
        .ok_or_else(|| invalid_existing("profile_id 无效"))?
        .to_string();
    let webmail_url = object
        .get("webmail_url")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_existing("webmail_url 缺失"))?;
    parse_simple_https_url(webmail_url)
        .map_err(|reason| invalid_existing(&format!("webmail_url {reason}")))?;
    let coremail_api_base = object
        .get("coremail_api_base")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid_existing("coremail_api_base 缺失"))?;
    parse_simple_https_url(coremail_api_base)
        .map_err(|reason| invalid_existing(&format!("coremail_api_base {reason}")))?;
    for field in ["credential_service", "service_name"] {
        let valid = object
            .get(field)
            .and_then(Value::as_str)
            .map(|value| {
                !value.trim().is_empty()
                    && value.len() <= 256
                    && value.chars().all(|character| {
                        character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | '_')
                    })
            })
            .unwrap_or(false);
        if !valid {
            return Err(invalid_existing(&format!("{field} 无效")));
        }
    }
    Ok(ExistingProfile {
        profile_id,
        webmail_url: webmail_url.to_string(),
        coremail_api_base: coremail_api_base.to_string(),
    })
}

fn read_existing_profile(target: &Path) -> Result<Option<ExistingProfile>, String> {
    if !target.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(target)
        .map_err(|error| format!("PROFILE_INVALID: 无法读取现有产品配置: {error}"))?;
    let document: Value = serde_json::from_str(&raw)
        .map_err(|error| format!("PROFILE_INVALID: 现有产品配置不是有效 JSON: {error}"))?;
    Ok(Some(validate_existing_profile(&document)?))
}

fn onboarding_result(
    status: &str,
    target: &Path,
    profile: ExistingProfile,
) -> PublicProfileOnboardingResult {
    PublicProfileOnboardingResult {
        status: status.to_string(),
        profile_path: target.to_string_lossy().to_string(),
        webmail_url: profile.webmail_url,
        coremail_api_base: profile.coremail_api_base,
        profile_id: profile.profile_id,
    }
}

pub fn recipient_policy_path(data_dir: &Path) -> PathBuf {
    data_dir.join("policies").join(RECIPIENT_POLICY_FILE)
}

/// Convert a UTC `SystemTime` into an ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SS.000Z`)
/// using Howard Hinnant's civil-from-days algorithm so no external date crate is required.
fn format_utc_iso_timestamp(now: SystemTime) -> String {
    let secs = now
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let days = (secs / 86_400) as i64;
    let time_of_day = secs % 86_400;
    let hour = time_of_day / 3_600;
    let minute = (time_of_day % 3_600) / 60;
    let second = time_of_day % 60;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if month <= 2 { 1 } else { 0 };
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.000Z")
}

fn build_default_recipient_policy_document() -> Value {
    json!({
        "kind": RECIPIENT_POLICY_KIND,
        "schema_version": RECIPIENT_POLICY_SCHEMA_VERSION,
        "policy_version": RECIPIENT_POLICY_DEFAULT_VERSION,
        "match_mode": RECIPIENT_POLICY_MATCH_MODE,
        "issued_at": format_utc_iso_timestamp(SystemTime::now()),
        "protected_recipients": [],
    })
}

fn validate_existing_recipient_policy(document: &Value) -> Result<String, String> {
    let object = document
        .as_object()
        .ok_or_else(|| "POLICY_INVALID: 现有收件人保护策略必须是 JSON 对象".to_string())?;
    if object.get("kind").and_then(Value::as_str) != Some(RECIPIENT_POLICY_KIND) {
        return Err("POLICY_INVALID: 现有收件人保护策略 kind 无效".to_string());
    }
    if object.get("schema_version").and_then(Value::as_u64) != Some(RECIPIENT_POLICY_SCHEMA_VERSION)
    {
        return Err("POLICY_INVALID: 现有收件人保护策略 schema_version 无效".to_string());
    }
    let policy_version = object
        .get("policy_version")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "POLICY_INVALID: 现有收件人保护策略缺少 policy_version".to_string())?
        .to_string();
    if let Some(mode) = object.get("match_mode") {
        if mode.as_str() != Some(RECIPIENT_POLICY_MATCH_MODE) {
            return Err("POLICY_INVALID: 现有收件人保护策略 match_mode 无效".to_string());
        }
    }
    let recipients = object
        .get("protected_recipients")
        .and_then(Value::as_array)
        .ok_or_else(|| "POLICY_INVALID: 现有收件人保护策略缺少 protected_recipients 数组".to_string())?;
    if !recipients.iter().all(|entry| entry.is_string()) {
        return Err("POLICY_INVALID: 现有收件人保护策略包含非字符串收件人".to_string());
    }
    Ok(policy_version)
}

fn read_existing_recipient_policy(target: &Path) -> Result<Option<String>, String> {
    if !target.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(target)
        .map_err(|error| format!("POLICY_INVALID: 无法读取现有收件人保护策略: {error}"))?;
    let document: Value = serde_json::from_str(&raw)
        .map_err(|error| format!("POLICY_INVALID: 现有收件人保护策略不是有效 JSON: {error}"))?;
    Ok(Some(validate_existing_recipient_policy(&document)?))
}

/// Write bytes to a private temporary sibling and rename it into place. Returns
/// false (without overwriting) when the target appeared concurrently.
fn write_private_atomic_with_prefix(
    target: &Path,
    temp_prefix: &str,
    err_code: &str,
    bytes: &[u8],
) -> Result<bool, String> {
    let parent = target
        .parent()
        .ok_or_else(|| format!("{err_code}: invalid target path"))?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("{err_code}: 无法创建配置目录: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    }
    let mut random = [0u8; 8];
    getrandom::getrandom(&mut random)
        .map_err(|error| format!("{err_code}: 无法生成临时文件名: {error}"))?;
    let token: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
    let staging = parent.join(format!("{temp_prefix}.{}.{}.tmp", std::process::id(), token));

    let created = (|| -> std::io::Result<()> {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&staging)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(error) = created {
        let _ = fs::remove_file(&staging);
        return Err(format!("{err_code}: 无法写入文件: {error}"));
    }
    if target.exists() {
        let _ = fs::remove_file(&staging);
        return Ok(false);
    }
    if let Err(error) = fs::rename(&staging, target) {
        let _ = fs::remove_file(&staging);
        return Err(format!("{err_code}: 无法保存文件: {error}"));
    }
    Ok(true)
}

fn write_private_atomic(target: &Path, bytes: &[u8]) -> Result<bool, String> {
    write_private_atomic_with_prefix(target, ".product-profile", "PROFILE_WRITE_FAILED", bytes)
}

/// Ensure a valid recipient-policy.json exists for this data directory.
///
/// - Missing policy: atomically write a default empty recipient policy
///   (0600 file, 0700 policy directory on Unix) so fresh public installs are
///   editable and able to send.
/// - Existing valid policy: never overwrite (provisioned or user-edited lists win).
/// - Existing invalid policy: fail closed without touching the file.
pub fn ensure_public_recipient_policy(data_dir: &Path) -> Result<RecipientPolicyInitResult, String> {
    let target = recipient_policy_path(data_dir);
    if let Some(version) = read_existing_recipient_policy(&target)? {
        return Ok(RecipientPolicyInitResult {
            status: "existing".to_string(),
            policy_path: target.to_string_lossy().to_string(),
            policy_version: version,
        });
    }

    let document = build_default_recipient_policy_document();
    let serialized = serde_json::to_string_pretty(&document)
        .map_err(|error| format!("POLICY_WRITE_FAILED: 无法序列化默认收件人保护策略: {error}"))?;
    let wrote = match write_private_atomic_with_prefix(
        &target,
        ".recipient-policy",
        "POLICY_WRITE_FAILED",
        format!("{serialized}\n").as_bytes(),
    ) {
        Ok(wrote) => wrote,
        Err(error) => {
            if let Some(version) = read_existing_recipient_policy(&target)? {
                return Ok(RecipientPolicyInitResult {
                    status: "existing".to_string(),
                    policy_path: target.to_string_lossy().to_string(),
                    policy_version: version,
                });
            }
            return Err(error);
        }
    };

    let persisted_version = read_existing_recipient_policy(&target)?
        .ok_or_else(|| "POLICY_WRITE_FAILED: 默认收件人保护策略写入后未能读回".to_string())?;
    Ok(RecipientPolicyInitResult {
        status: if wrote { "created" } else { "existing" }.to_string(),
        policy_path: target.to_string_lossy().to_string(),
        policy_version: persisted_version,
    })
}

/// Ensure the public-default product profile exists for this data directory.
///
/// - Missing profile: validate the input and atomically write the public
///   document (0600 file, 0700 policy directory on Unix).
/// - Existing valid profile: never overwrite (protected/provisioned profiles win).
/// - Existing invalid profile: fail closed without touching the file.
pub fn ensure_public_product_profile(
    data_dir: &Path,
    webmail_url: &str,
    email: &str,
) -> Result<PublicProfileOnboardingResult, String> {
    let document = build_public_onboarding_profile_document(webmail_url, email)?;
    let target = product_profile_path(data_dir);

    if let Some(existing) = read_existing_profile(&target)? {
        ensure_public_recipient_policy(data_dir)?;
        return Ok(onboarding_result("existing", &target, existing));
    }

    let serialized = serde_json::to_string_pretty(&document)
        .map_err(|error| format!("PROFILE_WRITE_FAILED: 无法序列化本机邮箱配置: {error}"))?;
    let wrote = match write_private_atomic(&target, format!("{serialized}\n").as_bytes()) {
        Ok(wrote) => wrote,
        Err(error) => {
            // If a concurrent writer won the race, use its valid profile.
            if let Some(existing) = read_existing_profile(&target)? {
                ensure_public_recipient_policy(data_dir)?;
                return Ok(onboarding_result("existing", &target, existing));
            }
            return Err(error);
        }
    };

    let persisted = read_existing_profile(&target)?
        .ok_or_else(|| "PROFILE_WRITE_FAILED: 本机邮箱配置写入后未能读回".to_string())?;
    if wrote
        && (persisted.webmail_url != document["webmail_url"].as_str().unwrap_or_default()
            || persisted.coremail_api_base
                != document["coremail_api_base"].as_str().unwrap_or_default())
    {
        return Err("PROFILE_WRITE_FAILED: 本机邮箱配置写入后校验不一致".to_string());
    }
    ensure_public_recipient_policy(data_dir)?;
    Ok(onboarding_result(
        if wrote { "created" } else { "existing" },
        &target,
        persisted,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_document(data_dir: &Path) -> Value {
        let raw = fs::read_to_string(product_profile_path(data_dir)).expect("profile file");
        serde_json::from_str(&raw).expect("profile json")
    }

    #[test]
    fn creates_public_profile_atomically_on_first_install() {
        let dir = tempfile::tempdir().expect("tempdir");
        let data_dir = dir.path().join("data");
        let result = ensure_public_product_profile(
            &data_dir,
            "https://mail.acme.example/coremail/",
            " Alice@Example.COM ",
        )
        .expect("onboarding must succeed for a fresh data dir");

        assert_eq!(result.status, "created");
        assert_eq!(result.profile_id, PUBLIC_ONBOARDING_PROFILE_ID);
        assert_eq!(result.webmail_url, "https://mail.acme.example/coremail/");
        assert_eq!(
            result.coremail_api_base,
            "https://mail.acme.example/coremail"
        );
        assert_eq!(
            result.profile_path,
            product_profile_path(&data_dir).to_string_lossy()
        );

        let document = read_document(&data_dir);
        assert_eq!(document["kind"], PRODUCT_PROFILE_KIND);
        assert_eq!(document["schema_version"], 1);
        assert_eq!(document["profile_id"], PUBLIC_ONBOARDING_PROFILE_ID);
        assert_eq!(document["credential_service"], PUBLIC_CREDENTIAL_SERVICE);
        assert_eq!(document["service_name"], PUBLIC_SERVICE_NAME);
        assert_eq!(
            document["webmail_url"],
            "https://mail.acme.example/coremail/"
        );
        assert_eq!(
            document["coremail_api_base"],
            "https://mail.acme.example/coremail"
        );
        let object = document.as_object().unwrap();
        assert_eq!(
            object.len(),
            7,
            "the public onboarding profile has no private extras"
        );

        let mut entries: Vec<String> = fs::read_dir(data_dir.join("policies"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        entries.sort();
        assert_eq!(
            entries,
            vec![
                "product-profile.json".to_string(),
                "recipient-policy.json".to_string(),
            ],
            "no temp files may remain"
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let file_mode = fs::metadata(product_profile_path(&data_dir))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            let policy_mode = fs::metadata(recipient_policy_path(&data_dir))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            let dir_mode = fs::metadata(data_dir.join("policies"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(file_mode, 0o600);
            assert_eq!(policy_mode, 0o600);
            assert_eq!(dir_mode, 0o700);
        }

        let original = fs::read(product_profile_path(&data_dir)).unwrap();
        let second = ensure_public_product_profile(
            &data_dir,
            "https://other.example/",
            "someone@example.com",
        )
        .expect("second onboarding call must reuse the existing profile");
        assert_eq!(second.status, "existing");
        assert_eq!(second.webmail_url, "https://mail.acme.example/coremail/");
        assert_eq!(fs::read(product_profile_path(&data_dir)).unwrap(), original);
    }

    #[test]
    fn normalizes_host_port_and_path_into_coremail_api_base() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let result = ensure_public_product_profile(
            &data_dir,
            "https://Mail.Example.COM:8443/webmail/login",
            "user@example.com",
        )
        .unwrap();
        assert_eq!(
            result.webmail_url,
            "https://mail.example.com:8443/webmail/login"
        );
        assert_eq!(
            result.coremail_api_base,
            "https://mail.example.com:8443/coremail"
        );

        let (webmail, base) = normalize_webmail_url("https://mail.example.com").unwrap();
        assert_eq!(webmail, "https://mail.example.com/");
        assert_eq!(base, "https://mail.example.com/coremail");
    }

    #[test]
    fn rejects_invalid_email_and_url_without_writing_anything() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("fresh");
        let bad_emails = [
            "",
            "not-an-email",
            "a@b",
            "a b@example.com",
            "a@@example.com",
            "a@-sub.example.com",
            "a@example",
        ];
        for email in bad_emails {
            assert!(
                normalize_onboarding_email(email).is_err(),
                "email must be rejected: {email:?}"
            );
        }
        let bad_urls = [
            "",
            "http://mail.example.com/",
            "https://user:pass@mail.example.com/",
            "https://mail.example.com/?query=1",
            "https://mail.example.com/#fragment",
            "ftp://mail.example.com/",
            "mail.example.com",
        ];
        for url in bad_urls {
            assert!(
                normalize_webmail_url(url).is_err(),
                "url must be rejected: {url:?}"
            );
        }
        let error =
            ensure_public_product_profile(&data_dir, "http://mail.example.com/", "a@example.com")
                .expect_err("http url must fail");
        assert!(error.starts_with("PROFILE_ONBOARDING_INVALID:"), "{error}");
        let error = ensure_public_product_profile(&data_dir, "https://mail.example.com/", "nope")
            .expect_err("bad email must fail");
        assert!(error.starts_with("PROFILE_ONBOARDING_INVALID:"), "{error}");
        assert!(
            !data_dir.exists(),
            "validation failures must not create the data dir"
        );
    }

    #[test]
    fn preserves_valid_existing_profile_and_rejects_invalid_one() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let policies = data_dir.join("policies");
        fs::create_dir_all(&policies).unwrap();
        let target = product_profile_path(&data_dir);
        let protected = json!({
            "kind": PRODUCT_PROFILE_KIND,
            "schema_version": 1,
            "profile_id": "org-private",
            "webmail_url": "https://mail.corp.example/",
            "coremail_api_base": "https://mail.corp.example/coremail",
            "credential_service": "org-service",
            "service_name": "com.zymail.webui",
            "automation": {
                "timezone": "Asia/Shanghai",
                "patrol": { "name": "Org Patrol", "cadence": "workdays", "command": "zy-mail patrol" }
            }
        });
        let protected_bytes = serde_json::to_vec_pretty(&protected).unwrap();
        fs::write(&target, &protected_bytes).unwrap();
        let result =
            ensure_public_product_profile(&data_dir, "https://mail.example.com/", "a@example.com")
                .unwrap();
        assert_eq!(result.status, "existing");
        assert_eq!(result.profile_id, "org-private");
        assert_eq!(result.webmail_url, "https://mail.corp.example/");
        assert_eq!(
            fs::read(&target).unwrap(),
            protected_bytes,
            "existing profile bytes must be preserved"
        );

        let invalid_docs = [
            "not json".to_string(),
            json!({ "kind": "other", "schema_version": 1 }).to_string(),
            json!({
                "kind": PRODUCT_PROFILE_KIND,
                "schema_version": 1,
                "profile_id": "org-private",
                "webmail_url": "http://mail.corp.example/",
                "coremail_api_base": "https://mail.corp.example/coremail",
                "credential_service": "org-service",
                "service_name": "com.zymail.webui"
            })
            .to_string(),
            json!({
                "kind": PRODUCT_PROFILE_KIND,
                "schema_version": 1,
                "profile_id": "org-private",
                "webmail_url": "https://mail.corp.example/",
                "coremail_api_base": "https://mail.corp.example/coremail",
                "credential_service": "org-service",
                "service_name": "com.zymail.webui",
                "unexpected": true
            })
            .to_string(),
        ];
        for invalid in invalid_docs {
            fs::write(&target, &invalid).unwrap();
            let error = ensure_public_product_profile(
                &data_dir,
                "https://mail.example.com/",
                "a@example.com",
            )
            .expect_err("invalid existing profile must fail closed");
            assert!(error.starts_with("PROFILE_INVALID:"), "{error}");
            assert_eq!(
                fs::read_to_string(&target).unwrap(),
                invalid,
                "invalid profile must not be overwritten"
            );
        }
    }

    #[test]
    fn creates_default_empty_recipient_policy_on_first_install() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let result = ensure_public_recipient_policy(&data_dir).unwrap();
        assert_eq!(result.status, "created");
        assert_eq!(result.policy_version, RECIPIENT_POLICY_DEFAULT_VERSION);

        let raw = fs::read_to_string(recipient_policy_path(&data_dir)).unwrap();
        let doc: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(doc["kind"], RECIPIENT_POLICY_KIND);
        assert_eq!(doc["schema_version"], RECIPIENT_POLICY_SCHEMA_VERSION);
        assert_eq!(doc["policy_version"], RECIPIENT_POLICY_DEFAULT_VERSION);
        assert_eq!(doc["match_mode"], RECIPIENT_POLICY_MATCH_MODE);
        assert_eq!(doc["protected_recipients"], json!([]));
        assert!(doc["issued_at"].as_str().unwrap().ends_with('Z'));

        let second = ensure_public_recipient_policy(&data_dir).unwrap();
        assert_eq!(second.status, "existing");
    }

    #[test]
    fn preserves_existing_recipient_policy_and_rejects_corrupted_policy() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("data");
        let policies = data_dir.join("policies");
        fs::create_dir_all(&policies).unwrap();
        let target = recipient_policy_path(&data_dir);

        let custom = json!({
            "kind": RECIPIENT_POLICY_KIND,
            "schema_version": 1,
            "policy_version": "2.3.4",
            "match_mode": "exact_email",
            "issued_at": "2026-01-01T00:00:00.000Z",
            "protected_recipients": ["ceo@example.com"]
        })
        .to_string();
        fs::write(&target, &custom).unwrap();
        let reused = ensure_public_recipient_policy(&data_dir).unwrap();
        assert_eq!(reused.status, "existing");
        assert_eq!(reused.policy_version, "2.3.4");
        assert_eq!(fs::read_to_string(&target).unwrap(), custom);

        let corrupted = "{invalid json";
        fs::write(&target, corrupted).unwrap();
        let error = ensure_public_recipient_policy(&data_dir)
            .expect_err("corrupted recipient policy must fail closed");
        assert!(error.starts_with("POLICY_INVALID:"), "{error}");
        assert_eq!(fs::read_to_string(&target).unwrap(), corrupted);
    }
}
