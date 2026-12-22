//! 32-byte KEK management backed by OS keychain (macOS Keychain / Windows Credential Manager).
//!
//! Security invariants:
//! - Only stores the 32-byte Key Encryption Key (Base64-encoded, 44 chars) in the OS keychain.
//! - NEVER stores raw Coremail cookies or localStorage payloads in Windows Credential Manager
//!   (which has a 2560-byte blob limit).
//! - When the OS keychain denies access (for example an ad-hoc signed build after an update),
//!   fall back to an owner-only (0600) local KEK file beside the encrypted session so the
//!   login survives restarts and updates. Only if that file cannot be written either does the
//!   shell degrade to `sessionKey = null` (pure in-memory session).
//! - The local fallback stores only the 32-byte KEK, never the session cookies themselves.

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

fn local_fallback_resolution(path: &Path, rotated: bool) -> Result<KekResolution, KeychainError> {
    match read_local_kek(path) {
        Ok(Some(existing)) => Ok(KekResolution {
            session_key_b64: Some(existing),
            degraded_permission_denied: true,
            rotated_after_corruption: rotated,
        }),
        Ok(None) => {
            let fresh = generate_kek_b64()?;
            match write_local_kek(path, &fresh) {
                Ok(()) => Ok(KekResolution {
                    session_key_b64: Some(fresh),
                    degraded_permission_denied: true,
                    rotated_after_corruption: rotated,
                }),
                Err(err) => {
                    tracing::warn!("Local KEK fallback unavailable ({err}); degrading sessionKey to null");
                    Ok(KekResolution {
                        session_key_b64: None,
                        degraded_permission_denied: true,
                        rotated_after_corruption: rotated,
                    })
                }
            }
        }
        Err(err) => {
            tracing::warn!("Local KEK fallback read failed ({err}); degrading sessionKey to null");
            Ok(KekResolution {
                session_key_b64: None,
                degraded_permission_denied: true,
                rotated_after_corruption: rotated,
            })
        }
    }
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

/// Same as [`resolve_or_create_kek`], but when the OS keychain denies access it
/// persists the KEK in an owner-only local file at `local_path` instead of
/// dropping to an in-memory session. The local file is read first on every
/// denied launch, so the same key survives app updates and restarts.
pub fn resolve_or_create_kek_with_fallback(
    backend: &dyn KeyringBackend,
    local_path: &Path,
) -> Result<KekResolution, KeychainError> {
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
                    Err(KeychainError::AccessDenied(_)) => local_fallback_resolution(local_path, true),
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
                    tracing::warn!("Keychain write denied; falling back to the owner-only local KEK file");
                    local_fallback_resolution(local_path, false)
                }
                Err(err) => Err(err),
            }
        }
        Err(KeychainError::AccessDenied(_)) => {
            tracing::warn!("Keychain read denied; falling back to the owner-only local KEK file");
            local_fallback_resolution(local_path, false)
        }
        Err(err) => Err(err),
    }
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
        assert!(second.degraded_permission_denied);
    }

    #[test]
    fn keychain_key_wins_over_an_existing_local_fallback_file() {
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
        assert_eq!(resolved.session_key_b64, Some(keychain_key));
        assert_ne!(resolved.session_key_b64, local.session_key_b64);
        assert!(!resolved.degraded_permission_denied);
    }
}
