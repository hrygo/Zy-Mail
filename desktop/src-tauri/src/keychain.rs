//! 32-byte KEK management backed by OS keychain (macOS Keychain / Windows Credential Manager).
//!
//! Security invariants:
//! - Only stores the 32-byte Key Encryption Key (Base64-encoded, 44 chars) in the OS keychain.
//! - NEVER stores raw Coremail cookies or localStorage payloads in Windows Credential Manager
//!   (which has a 2560-byte blob limit).
//! - Ad-hoc signed macOS builds get a fresh code signature per release, so the OS keychain
//!   namespace does not survive an update. The owner-only (0600) local KEK file beside the
//!   encrypted session is therefore the durable store; a keychain key is adopted and mirrored
//!   into it for signed installs, and the keychain is written best effort. Only if neither the
//!   local file nor the keychain can be written does the shell degrade to `sessionKey = null`.
//! - The local file stores only the 32-byte KEK, never the session cookies themselves.

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use std::path::{Path, PathBuf};
use thiserror::Error;

pub const KEYCHAIN_SERVICE: &str = "com.zymail.desktop.kek";
pub const KEYCHAIN_ACCOUNT: &str = "session-kek-v1";
pub const KEK_BYTE_LEN: usize = 32;
/// Owner-only local KEK fallback, stored beside `api-session.coremail-standalone.json`.
pub const LOCAL_KEK_FILE_NAME: &str = ".session-kek";

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum KeychainError {
    #[error("OS keychain access denied: {0}")]
    AccessDenied(String),
    #[error("Stored KEK is corrupted (expected 32 bytes after base64 decode)")]
    CorruptedKey,
    #[error("OS keychain backend error: {0}")]
    Backend(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KekResolution {
    /// Standard Base64 encoding of 32 random bytes, or `None` when no key could be persisted.
    pub session_key_b64: Option<String>,
    /// True when the OS keychain denied access and the shell fell back to the local KEK file
    /// (or, when that file is also unavailable, to `sessionKey = null`).
    pub degraded_permission_denied: bool,
    /// True when a corrupted key was detected and rotated (caller should prompt re-login).
    pub rotated_after_corruption: bool,
}

pub trait KeyringBackend {
    fn get_password(&self) -> Result<Option<String>, KeychainError>;
    fn set_password(&self, secret: &str) -> Result<(), KeychainError>;
    fn delete_password(&self) -> Result<(), KeychainError>;
}

pub struct OsKeyringBackend {
    service: String,
    account: String,
}

impl Default for OsKeyringBackend {
    fn default() -> Self {
        Self {
            service: KEYCHAIN_SERVICE.to_string(),
            account: KEYCHAIN_ACCOUNT.to_string(),
        }
    }
}

impl KeyringBackend for OsKeyringBackend {
    fn get_password(&self) -> Result<Option<String>, KeychainError> {
        let entry = keyring::Entry::new(&self.service, &self.account)
            .map_err(|e| KeychainError::Backend(e.to_string()))?;
        match entry.get_password() {
            Ok(val) => Ok(Some(val)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(keyring::Error::PlatformFailure(err)) => {
                let msg = err.to_string();
                if msg.to_lowercase().contains("denied")
                    || msg.contains("-25293")
                    || msg.contains("-128")
                {
                    Err(KeychainError::AccessDenied(msg))
                } else {
                    Err(KeychainError::Backend(msg))
                }
            }
            Err(err) => Err(KeychainError::Backend(err.to_string())),
        }
    }

    fn set_password(&self, secret: &str) -> Result<(), KeychainError> {
        let entry = keyring::Entry::new(&self.service, &self.account)
            .map_err(|e| KeychainError::Backend(e.to_string()))?;
        entry.set_password(secret).map_err(|e| {
            let msg = e.to_string();
            if msg.to_lowercase().contains("denied") {
                KeychainError::AccessDenied(msg)
            } else {
                KeychainError::Backend(msg)
            }
        })
    }

    fn delete_password(&self) -> Result<(), KeychainError> {
        let entry = keyring::Entry::new(&self.service, &self.account)
            .map_err(|e| KeychainError::Backend(e.to_string()))?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(KeychainError::Backend(e.to_string())),
        }
    }
}

pub fn generate_kek_b64() -> Result<String, KeychainError> {
    let mut bytes = [0u8; KEK_BYTE_LEN];
    getrandom::getrandom(&mut bytes).map_err(|e| KeychainError::Backend(e.to_string()))?;
    Ok(BASE64.encode(bytes))
}

pub fn validate_kek_b64(encoded: &str) -> Result<[u8; KEK_BYTE_LEN], KeychainError> {
    let decoded = BASE64
        .decode(encoded.trim())
        .map_err(|_| KeychainError::CorruptedKey)?;
    if decoded.len() != KEK_BYTE_LEN {
        return Err(KeychainError::CorruptedKey);
    }
    let mut out = [0u8; KEK_BYTE_LEN];
    out.copy_from_slice(&decoded);
    Ok(out)
}

/// Path of the owner-only local KEK fallback inside the desktop data root.
pub fn local_kek_path(data_dir: &Path) -> PathBuf {
    data_dir.join("data").join(LOCAL_KEK_FILE_NAME)
}

fn read_local_kek(path: &Path) -> Result<Option<String>, KeychainError> {
    match std::fs::read_to_string(path) {
        Ok(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }
            match validate_kek_b64(trimmed) {
                Ok(_) => Ok(Some(trimmed.to_string())),
                Err(_) => {
                    tracing::warn!("Local KEK file is corrupted; rotating the local key");
                    let _ = std::fs::remove_file(path);
                    Ok(None)
                }
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(KeychainError::Backend(format!("read local KEK: {err}"))),
    }
}

fn write_local_kek(path: &Path, secret: &str) -> Result<(), KeychainError> {
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| KeychainError::Backend(format!("create local KEK dir: {e}")))?;
        #[cfg(unix)]
        {
            let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
        }
    }
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)
            .map_err(|e| KeychainError::Backend(format!("open local KEK: {e}")))?;
        file.write_all(secret.as_bytes())
            .and_then(|_| file.write_all(b"\n"))
            .map_err(|e| KeychainError::Backend(format!("write local KEK: {e}")))?;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    {
        std::fs::write(path, format!("{secret}\n"))
            .map_err(|e| KeychainError::Backend(format!("write local KEK: {e}")))?;
    }
    Ok(())
}

/// Loads or creates the 32-byte KEK for `RuntimeStdinHandshake.sessionKey`.
pub fn resolve_or_create_kek(backend: &dyn KeyringBackend) -> Result<KekResolution, KeychainError> {
    match backend.get_password() {
        Ok(Some(existing)) => match validate_kek_b64(&existing) {
            Ok(_) => Ok(KekResolution {
                session_key_b64: Some(existing.trim().to_string()),
                degraded_permission_denied: false,
                rotated_after_corruption: false,
            }),
            Err(KeychainError::CorruptedKey) => {
                tracing::warn!("Corrupted KEK in OS keychain; rotating key and requiring re-login");
                let _ = backend.delete_password();
                let fresh = generate_kek_b64()?;
                match backend.set_password(&fresh) {
                    Ok(()) => Ok(KekResolution {
                        session_key_b64: Some(fresh),
                        degraded_permission_denied: false,
                        rotated_after_corruption: true,
                    }),
                    Err(KeychainError::AccessDenied(_)) => Ok(KekResolution {
                        session_key_b64: None,
                        degraded_permission_denied: true,
                        rotated_after_corruption: true,
                    }),
                    Err(err) => Err(err),
                }
            }
            Err(err) => Err(err),
        },
        Ok(None) => {
            let fresh = generate_kek_b64()?;
            match backend.set_password(&fresh) {
                Ok(()) => Ok(KekResolution {
                    session_key_b64: Some(fresh),
                    degraded_permission_denied: false,
                    rotated_after_corruption: false,
                }),
                Err(KeychainError::AccessDenied(_)) => {
                    tracing::warn!("Keychain write denied; degrading sessionKey to null");
                    Ok(KekResolution {
                        session_key_b64: None,
                        degraded_permission_denied: true,
                        rotated_after_corruption: false,
                    })
                }
                Err(err) => Err(err),
            }
        }
        Err(KeychainError::AccessDenied(_)) => {
            tracing::warn!("Keychain read denied; degrading sessionKey to null");
            Ok(KekResolution {
                session_key_b64: None,
                degraded_permission_denied: true,
                rotated_after_corruption: false,
            })
        }
        Err(err) => Err(err),
    }
}

/// Loads or creates the 32-byte KEK for `RuntimeStdinHandshake.sessionKey`,
/// keeping it stable across ad-hoc signed app updates.
///
/// The owner-only local KEK file at `local_path` is the durable source of
/// truth. macOS keys a keychain item to the code signature, and every ad-hoc
/// signed release build gets a fresh signature: a key written to the keychain
/// by one build is invisible (`NoEntry`) to the next, so the keychain alone
/// silently rotated the KEK on every update and stranded the encrypted
/// session. The keychain is still used as a migration source for existing
/// signed installs and as a best-effort mirror.
///
/// Resolution order:
/// 1. A valid key from the local KEK file (the durable store shared by all
///    builds of this install).
/// 2. A valid key from the OS keychain (signed installs upgrading from an
///    older build that only stored the KEK there); it is mirrored locally.
/// 3. A freshly generated key, always written to the local file and, when the
///    keychain is reachable, also stored there.
///
/// `degraded_permission_denied` is true when the OS keychain denied access and
/// the key had to be created or read from the local file instead.
pub fn resolve_or_create_kek_with_fallback(
    backend: &dyn KeyringBackend,
    local_path: &Path,
) -> Result<KekResolution, KeychainError> {
    // 1. The durable store. Every build reads and writes the same file, so an
    //    update resolves the exact key that encrypted the managed session.
    match read_local_kek(local_path) {
        Ok(Some(existing)) => {
            return Ok(KekResolution {
                session_key_b64: Some(existing),
                degraded_permission_denied: false,
                rotated_after_corruption: false,
            });
        }
        Ok(None) => {}
        Err(err) => {
            tracing::warn!("Local KEK read failed ({err}); falling back to the OS keychain");
        }
    }

    // 2. No local key yet: adopt the keychain key of a signed install, or note
    //    that the keychain denied access so the caller can surface the warning.
    let mut keychain_denied = false;
    let mut rotated = false;
    match backend.get_password() {
        Ok(Some(existing)) => match validate_kek_b64(&existing) {
            Ok(_) => {
                let key = existing.trim().to_string();
                if write_local_kek(local_path, &key).is_err() {
                    tracing::warn!("Failed to mirror the keychain KEK to the local KEK file");
                }
                return Ok(KekResolution {
                    session_key_b64: Some(key),
                    degraded_permission_denied: false,
                    rotated_after_corruption: false,
                });
            }
            Err(KeychainError::CorruptedKey) => {
                tracing::warn!("Corrupted KEK in OS keychain; rotating key and requiring re-login");
                let _ = backend.delete_password();
                rotated = true;
            }
            Err(err) => return Err(err),
        },
        Ok(None) => {}
        Err(KeychainError::AccessDenied(_)) => {
            keychain_denied = true;
        }
        Err(err) => return Err(err),
    }

    // 3. Generate a fresh key. The local file is required so the next update
    //    keeps the same key; the keychain write is best effort.
    let fresh = generate_kek_b64()?;
    let stored_in_keychain = if keychain_denied {
        false
    } else {
        backend.set_password(&fresh).is_ok()
    };
    let wrote_local = write_local_kek(local_path, &fresh).is_ok();
    if !wrote_local && !stored_in_keychain {
        tracing::warn!("No KEK storage available; degrading sessionKey to null");
        return Ok(KekResolution {
            session_key_b64: None,
            degraded_permission_denied: true,
            rotated_after_corruption: rotated,
        });
    }
    if !stored_in_keychain {
        tracing::warn!("Keychain unavailable; using the owner-only local KEK file");
    }
    Ok(KekResolution {
        session_key_b64: Some(fresh),
        degraded_permission_denied: !stored_in_keychain,
        rotated_after_corruption: rotated,
    })
}

fn strip_toml_comment(line: &str) -> &str {
    let mut in_single = false;
    let mut in_double = false;
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let ch = bytes[i];
        if ch == b'\\' && in_double && i + 1 < bytes.len() {
            i += 2;
            continue;
        }
        if ch == b'"' && !in_single {
            in_double = !in_double;
        } else if ch == b'\'' && !in_double {
            in_single = !in_single;
        } else if ch == b'#' && !in_single && !in_double {
            return &line[..i];
        }
        i += 1;
    }
    line
}

fn unquote_toml_string(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        serde_json::from_str::<String>(trimmed)
            .unwrap_or_else(|_| trimmed[1..trimmed.len() - 1].to_string())
    } else if trimmed.len() >= 2 && trimmed.starts_with('\'') && trimmed.ends_with('\'') {
        trimmed[1..trimmed.len() - 1].to_string()
    } else {
        trimmed.to_string()
    }
}

fn parse_toml_section_value(content: &str, target_section: &str, target_key: &str) -> Option<String> {
    let mut current_section = "";
    for raw_line in content.lines() {
        let line = strip_toml_comment(raw_line).trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            current_section = line[1..line.len() - 1].trim();
            continue;
        }
        if current_section != target_section {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        if key.trim() == target_key {
            let parsed = unquote_toml_string(value).trim().to_string();
            return if parsed.is_empty() { None } else { Some(parsed) };
        }
    }
    None
}

/// Resolves the `(service, account)` used to read the user's mailbox password
/// from the OS keychain during silent renewal. Returns `None` when
/// `[credentials].method` is explicitly configured to something other than
/// `"auto"` or when no account identity is available.
pub fn resolve_mail_credential_target(
    data_dir: &Path,
    account_hint: Option<&str>,
) -> Option<(String, String)> {
    let config_raw = std::fs::read_to_string(data_dir.join("config.toml")).unwrap_or_default();
    if let Some(method) = parse_toml_section_value(&config_raw, "credentials", "method") {
        if !method.eq_ignore_ascii_case("auto") {
            return None;
        }
    }

    let profile_service = std::fs::read_to_string(crate::onboarding::product_profile_path(data_dir))
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|value| {
            value
                .get("credential_service")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| crate::onboarding::PUBLIC_CREDENTIAL_SERVICE.to_string());

    let account = parse_toml_section_value(&config_raw, "credentials", "account")
        .or_else(|| parse_toml_section_value(&config_raw, "keychain", "account"))
        .or_else(|| parse_toml_section_value(&config_raw, "user", "email"))
        .or_else(|| {
            account_hint
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })?;

    Some((profile_service, account))
}

#[cfg(target_os = "macos")]
fn read_macos_keychain_via_security_cli(service: &str, account: &str) -> Option<String> {
    let output = std::process::Command::new("/usr/bin/security")
        .args(["find-generic-password", "-s", service, "-a", account, "-w"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let secret = String::from_utf8(output.stdout).ok()?;
    let trimmed = secret.trim_end_matches(&['\r', '\n'][..]);
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// Reads the mailbox password from the OS keychain without ever logging it or
/// putting it in argv. On macOS, prefers `/usr/bin/security` so ad-hoc signed
/// desktop builds reuse the system tool's keychain ACL instead of prompting.
pub fn read_mail_password_from_os_keychain(service: &str, account: &str) -> Option<String> {
    if service.trim().is_empty() || account.trim().is_empty() {
        return None;
    }

    #[cfg(target_os = "macos")]
    {
        if let Some(secret) = read_macos_keychain_via_security_cli(service, account) {
            return Some(secret);
        }
    }

    #[cfg(target_os = "windows")]
    {
        let target = format!("{service}:{account}");
        if let Some(secret) = keyring::Entry::new_with_target(&target, service, account)
            .ok()
            .and_then(|entry| entry.get_password().ok())
            .filter(|secret| !secret.is_empty())
        {
            return Some(secret);
        }
    }

    keyring::Entry::new(service, account)
        .ok()
        .and_then(|entry| entry.get_password().ok())
        .filter(|secret| !secret.is_empty())
}

/// Computes an ephemeral, in-memory salted fingerprint for a credential tuple
/// so the silent-renewal circuit breaker can avoid retrying the same rejected
/// password without storing or logging the secret.
pub fn credential_fingerprint(
    salt: [u64; 2],
    service: &str,
    account: &str,
    password: &str,
) -> [u64; 2] {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};

    let mut h1 = DefaultHasher::new();
    salt[0].hash(&mut h1);
    service.hash(&mut h1);
    0u8.hash(&mut h1);
    account.hash(&mut h1);
    0u8.hash(&mut h1);
    password.hash(&mut h1);

    let mut h2 = DefaultHasher::new();
    salt[1].hash(&mut h2);
    password.hash(&mut h2);
    1u8.hash(&mut h2);
    account.hash(&mut h2);
    1u8.hash(&mut h2);
    service.hash(&mut h2);

    [h1.finish(), h2.finish()]
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    struct MockKeyring {
        stored: RefCell<Option<String>>,
        deny_read: bool,
        deny_write: bool,
    }

    impl KeyringBackend for MockKeyring {
        fn get_password(&self) -> Result<Option<String>, KeychainError> {
            if self.deny_read {
                return Err(KeychainError::AccessDenied("user cancelled".into()));
            }
            Ok(self.stored.borrow().clone())
        }
        fn set_password(&self, secret: &str) -> Result<(), KeychainError> {
            if self.deny_write {
                return Err(KeychainError::AccessDenied("write denied".into()));
            }
            *self.stored.borrow_mut() = Some(secret.to_string());
            Ok(())
        }
        fn delete_password(&self) -> Result<(), KeychainError> {
            *self.stored.borrow_mut() = None;
            Ok(())
        }
    }

    #[test]
    fn creates_and_reuses_32_byte_kek() {
        let mock = MockKeyring {
            stored: RefCell::new(None),
            deny_read: false,
            deny_write: false,
        };
        let first = resolve_or_create_kek(&mock).unwrap();
        assert!(!first.degraded_permission_denied);
        assert!(!first.rotated_after_corruption);
        let key = first.session_key_b64.clone().unwrap();
        assert_eq!(validate_kek_b64(&key).unwrap().len(), 32);

        let second = resolve_or_create_kek(&mock).unwrap();
        assert_eq!(second.session_key_b64, Some(key));
    }

    #[test]
    fn degrades_to_null_when_keychain_denied() {
        let mock = MockKeyring {
            stored: RefCell::new(None),
            deny_read: true,
            deny_write: false,
        };
        let res = resolve_or_create_kek(&mock).unwrap();
        assert_eq!(res.session_key_b64, None);
        assert!(res.degraded_permission_denied);
    }

    #[test]
    fn rotates_corrupted_kek_and_flags_relogin() {
        let mock = MockKeyring {
            stored: RefCell::new(Some("not-valid-32-bytes".into())),
            deny_read: false,
            deny_write: false,
        };
        let res = resolve_or_create_kek(&mock).unwrap();
        assert!(res.rotated_after_corruption);
        assert!(validate_kek_b64(res.session_key_b64.as_deref().unwrap()).is_ok());
    }

    #[test]
    fn persists_owner_only_local_kek_when_keychain_is_denied() {
        let dir = tempfile::tempdir().unwrap();
        let path = local_kek_path(dir.path());
        let mock = MockKeyring {
            stored: RefCell::new(None),
            deny_read: true,
            deny_write: true,
        };

        let first = resolve_or_create_kek_with_fallback(&mock, &path).unwrap();
        assert!(first.degraded_permission_denied);
        let key = first.session_key_b64.clone().expect("local KEK must persist across updates");
        assert_eq!(validate_kek_b64(&key).unwrap().len(), 32);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "local KEK must stay owner-only");
        }

        // The next launch (for example after an unsigned app update) reads the same key back.
        let second = resolve_or_create_kek_with_fallback(&mock, &path).unwrap();
        assert_eq!(second.session_key_b64, Some(key));
        // The local KEK file is the durable store, so a later launch is no longer degraded.
        assert!(!second.degraded_permission_denied);
    }

    #[test]
    fn local_kek_file_survives_a_fresh_keychain_namespace() {
        // Reproduces an ad-hoc signed update: each build sees an empty keychain
        // namespace (`NoEntry`) even though the previous build persisted a key.
        let dir = tempfile::tempdir().unwrap();
        let path = local_kek_path(dir.path());
        let old_build = MockKeyring {
            stored: RefCell::new(None),
            deny_read: false,
            deny_write: false,
        };
        let first = resolve_or_create_kek_with_fallback(&old_build, &path).unwrap();
        let key = first.session_key_b64.clone().expect("first launch must persist a KEK");

        // A new build: brand-new keychain namespace, same data directory.
        let new_build = MockKeyring {
            stored: RefCell::new(None),
            deny_read: false,
            deny_write: false,
        };
        let resolved = resolve_or_create_kek_with_fallback(&new_build, &path).unwrap();
        assert_eq!(resolved.session_key_b64, Some(key));
        assert!(!resolved.degraded_permission_denied);
    }

    #[test]
    fn adopts_and_mirrors_a_keychain_key_when_no_local_file_exists() {
        // Signed installs upgrading from a build that only stored the KEK in
        // the keychain keep their existing key and gain the local mirror.
        let dir = tempfile::tempdir().unwrap();
        let path = local_kek_path(dir.path());
        let keychain_key = generate_kek_b64().unwrap();
        let allowed = MockKeyring {
            stored: RefCell::new(Some(keychain_key.clone())),
            deny_read: false,
            deny_write: false,
        };

        let resolved = resolve_or_create_kek_with_fallback(&allowed, &path).unwrap();
        assert_eq!(resolved.session_key_b64, Some(keychain_key.clone()));
        assert!(!resolved.degraded_permission_denied);
        assert_eq!(read_local_kek(&path).unwrap(), Some(keychain_key));
    }

    #[test]
    fn local_kek_file_wins_over_a_different_keychain_key() {
        // The local file is what encrypted the managed session; a keychain key
        // from another build namespace must not replace it.
        let dir = tempfile::tempdir().unwrap();
        let path = local_kek_path(dir.path());
        let denied = MockKeyring {
            stored: RefCell::new(None),
            deny_read: true,
            deny_write: true,
        };
        let local = resolve_or_create_kek_with_fallback(&denied, &path).unwrap();
        let keychain_key = generate_kek_b64().unwrap();
        let allowed = MockKeyring {
            stored: RefCell::new(Some(keychain_key.clone())),
            deny_read: false,
            deny_write: false,
        };

        let resolved = resolve_or_create_kek_with_fallback(&allowed, &path).unwrap();
        assert_eq!(resolved.session_key_b64, local.session_key_b64);
        assert_ne!(resolved.session_key_b64, Some(keychain_key));
        assert!(!resolved.degraded_permission_denied);
    }

    #[test]
    fn resolves_mail_credential_target_and_respects_non_auto_method() {
        let dir = tempfile::tempdir().unwrap();
        let policies = dir.path().join("policies");
        std::fs::create_dir_all(&policies).unwrap();
        std::fs::write(
            policies.join("product-profile.json"),
            r#"{"credential_service":"mail.example.svc"}"#,
        )
        .unwrap();
        std::fs::write(
            dir.path().join("config.toml"),
            r#"
[user]
email = "owner@example.test" # comment
[credentials]
method = "auto"
"#,
        )
        .unwrap();
        assert_eq!(
            resolve_mail_credential_target(dir.path(), Some("fallback@example.test")),
            Some(("mail.example.svc".to_string(), "owner@example.test".to_string()))
        );

        std::fs::write(
            dir.path().join("config.toml"),
            r#"
[user]
email = "owner@example.test"
[credentials]
account = "custom@example.test"
"#,
        )
        .unwrap();
        assert_eq!(
            resolve_mail_credential_target(dir.path(), None),
            Some(("mail.example.svc".to_string(), "custom@example.test".to_string()))
        );

        std::fs::write(
            dir.path().join("config.toml"),
            r#"
[user]
email = "owner@example.test"
[credentials]
method = "env"
"#,
        )
        .unwrap();
        assert_eq!(resolve_mail_credential_target(dir.path(), Some("owner@example.test")), None);
    }

    #[test]
    fn credential_fingerprint_tracks_secret_and_salt_changes() {
        let salt = [0x1122_3344_5566_7788, 0x8877_6655_4433_2211];
        let a = credential_fingerprint(salt, "svc", "user@example.test", "pw-1");
        let b = credential_fingerprint(salt, "svc", "user@example.test", "pw-1");
        let c = credential_fingerprint(salt, "svc", "user@example.test", "pw-2");
        let d = credential_fingerprint([1, 2], "svc", "user@example.test", "pw-1");
        assert_eq!(a, b);
        assert_ne!(a, c);
        assert_ne!(a, d);
    }
}
