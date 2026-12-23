//! Silent desktop startup convergence for the CLI wrapper, host Skills and
//! DSH plugin bindings.
//!
//! The app bundle is the single source of truth. Launching or replacing the
//! app is enough to renew the embedded CLI wrapper and point every initialized
//! host at this bundle's Skill and `dsh-mail` package. Unknown files remain
//! protected conflicts, and host process reload stays an explicit host action.

use crate::cli_installer::{
    self, CliInstallContext, CliWrapperError, CliWrapperState, CliWrapperStatus,
};
use crate::sidecar;
use serde::{Deserialize, Serialize};
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};
use tokio::process::Command;

pub const DESKTOP_INTEGRATION_FILE: &str = "desktop-integration.json";
pub const DESKTOP_INTEGRATION_SCHEMA_VERSION: u32 = 1;
pub const DESKTOP_INTEGRATION_TIMEOUT_SECONDS: u64 = 60;

fn convergence_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopIntegrationStatus {
    pub schema_version: u32,
    pub app_version: String,
    pub status: String,
    pub checked_at_epoch_seconds: u64,
    pub cli: CliIntegrationStatus,
    pub skills: SkillsIntegrationStatus,
    pub dsh_plugin: DshPluginIntegrationStatus,
    pub host_activation: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CliIntegrationStatus {
    pub status: String,
    pub state: String,
    pub wrapper_path: String,
    pub in_path: bool,
    pub path_integration: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SkillsIntegrationStatus {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    pub hosts: Vec<String>,
    pub unchanged: Vec<String>,
    pub skipped_hosts: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DshPluginIntegrationStatus {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    pub profiles: Vec<String>,
    pub host_activation: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ComponentFailure {
    code: String,
    detail: String,
}

impl ComponentFailure {
    fn new(code: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            detail: concise_detail(&detail.into()).unwrap_or_default(),
        }
    }
}

fn now_epoch_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

fn concise_detail(value: &str) -> Option<String> {
    let line = value.lines().find(|line| !line.trim().is_empty())?.trim();
    let cleaned: String = line
        .chars()
        .map(|character| {
            if character.is_control() {
                ' '
            } else {
                character
            }
        })
        .take(320)
        .collect();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

fn error_code_from_stderr(stderr: &str, fallback: &str) -> String {
    let first = stderr.lines().next().unwrap_or_default().trim();
    let Some((candidate, _)) = first.split_once(':') else {
        return fallback.to_string();
    };
    let candidate = candidate.trim();
    if !candidate.is_empty()
        && candidate.len() <= 80
        && candidate.chars().all(|character| {
            character.is_ascii_uppercase() || character.is_ascii_digit() || character == '_'
        })
    {
        candidate.to_string()
    } else {
        fallback.to_string()
    }
}

/// Resolve the staged sidecar root from its `bin/zy-mail.js` entry. This works
/// for both the packaged resource directory and the development override.
pub fn resolve_staged_root(entry_script: &Path) -> Option<PathBuf> {
    if entry_script.file_name()?.to_str()? != "zy-mail.js" {
        return None;
    }
    let bin_dir = entry_script.parent()?;
    if bin_dir.file_name()?.to_str()? != "bin" {
        return None;
    }
    let root = bin_dir.parent()?.to_path_buf();
    let required = [
        "package.json",
        "packages/dsh-mail/package.json",
        "skill/SKILL.md",
        "scripts/install-skill.js",
    ];
    required
        .iter()
        .all(|relative| root.join(relative).is_file())
        .then_some(root)
}

fn validate_staged_bundle(root: &Path, expected_version: &str) -> Result<(), ComponentFailure> {
    let product_path = root.join("package.json");
    let plugin_path = root.join("packages").join("dsh-mail").join("package.json");
    let product: serde_json::Value =
        serde_json::from_slice(&fs::read(&product_path).map_err(|error| {
            ComponentFailure::new(
                "SIDECAR_PACKAGE_INVALID",
                format!("cannot read {}: {error}", product_path.display()),
            )
        })?)
        .map_err(|error| ComponentFailure::new("SIDECAR_PACKAGE_INVALID", error.to_string()))?;
    let plugin: serde_json::Value =
        serde_json::from_slice(&fs::read(&plugin_path).map_err(|error| {
            ComponentFailure::new(
                "SIDECAR_PACKAGE_INVALID",
                format!("cannot read {}: {error}", plugin_path.display()),
            )
        })?)
        .map_err(|error| ComponentFailure::new("SIDECAR_PACKAGE_INVALID", error.to_string()))?;
    if product.get("name").and_then(serde_json::Value::as_str) != Some("zymail") {
        return Err(ComponentFailure::new(
            "SIDECAR_PACKAGE_INVALID",
            "sidecar package is not the Zy-Mail product",
        ));
    }
    let plugin_name = plugin.get("name").and_then(serde_json::Value::as_str);
    if !matches!(plugin_name, Some("dsh-mail" | "dsh-coremail")) {
        return Err(ComponentFailure::new(
            "SIDECAR_PACKAGE_INVALID",
            "sidecar does not contain the dsh-mail bundle",
        ));
    }
    let product_version = product.get("version").and_then(serde_json::Value::as_str);
    let plugin_version = plugin.get("version").and_then(serde_json::Value::as_str);
    if product_version != Some(expected_version) || plugin_version != Some(expected_version) {
        return Err(ComponentFailure::new(
            "SIDECAR_VERSION_MISMATCH",
            format!(
                "App {expected_version}, product {}, dsh-mail {}",
                product_version.unwrap_or("unknown"),
                plugin_version.unwrap_or("unknown")
            ),
        ));
    }
    Ok(())
}

pub fn build_install_skill_args(root: &Path, node_path: &Path) -> Vec<OsString> {
    vec![
        root.join("scripts")
            .join("install-skill.js")
            .into_os_string(),
        OsString::from("--zy-mail-root"),
        root.as_os_str().to_os_string(),
        OsString::from("--node-path"),
        node_path.as_os_str().to_os_string(),
        OsString::from("--profile"),
        OsString::from("cli"),
        OsString::from("--if-needed"),
    ]
}

fn string_field(value: &serde_json::Value, field: &str) -> Option<String> {
    value
        .get(field)
        .and_then(serde_json::Value::as_str)
        .map(ToOwned::to_owned)
}

fn string_array(value: Option<&serde_json::Value>, field: &str) -> Vec<String> {
    value
        .and_then(|item| item.get(field))
        .and_then(serde_json::Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(serde_json::Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn parse_skill_output(
    value: &serde_json::Value,
) -> (SkillsIntegrationStatus, DshPluginIntegrationStatus) {
    let skipped_hosts = value
        .get("skipped")
        .and_then(serde_json::Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.get("host").and_then(serde_json::Value::as_str))
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let skills = SkillsIntegrationStatus {
        status: string_field(value, "status").unwrap_or_else(|| "unknown".to_string()),
        code: string_field(value, "code"),
        hosts: string_array(Some(value), "hosts"),
        unchanged: string_array(Some(value), "unchanged"),
        skipped_hosts,
        detail: None,
    };
    let dsh_plugin = match value.get("dsh_plugin") {
        Some(item) if item.is_object() => DshPluginIntegrationStatus {
            status: string_field(item, "status").unwrap_or_else(|| "unknown".to_string()),
            code: string_field(item, "code"),
            profiles: string_array(Some(item), "profiles"),
            host_activation: string_field(item, "host_activation")
                .unwrap_or_else(|| "unverified".to_string()),
            detail: None,
        },
        _ => DshPluginIntegrationStatus {
            status: "skipped".to_string(),
            code: Some("DSH_NOT_DETECTED".to_string()),
            profiles: Vec::new(),
            host_activation: "not_applicable".to_string(),
            detail: None,
        },
    };
    (skills, dsh_plugin)
}

fn preferred_shell(home: &Path) -> Option<String> {
    if let Some(shell) = std::env::var("SHELL")
        .ok()
        .filter(|value| !value.trim().is_empty())
    {
        return Some(shell);
    }
    #[cfg(unix)]
    {
        if home.join(".zshrc").exists() || home.join(".zprofile").exists() {
            return Some("/bin/zsh".to_string());
        }
        if home.join(".bashrc").exists() || home.join(".bash_profile").exists() {
            return Some("/bin/bash".to_string());
        }
        if home
            .join(".config")
            .join("fish")
            .join("config.fish")
            .exists()
        {
            return Some("fish".to_string());
        }
    }
    #[cfg(target_os = "macos")]
    {
        // Finder-launched apps do not always inherit SHELL. zsh is the macOS
        // login shell, so writing its two profile entry points keeps the CLI
        // usable without asking the user to repair PATH manually.
        let _ = home;
        Some("/bin/zsh".to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = home;
        None
    }
}

fn cli_status_from_wrapper(
    wrapper: CliWrapperStatus,
    path_status: Result<cli_installer::CliPathOutcome, CliWrapperError>,
) -> CliIntegrationStatus {
    let state = match wrapper.state {
        CliWrapperState::NotInstalled => "not_installed",
        CliWrapperState::Installed => "installed",
        CliWrapperState::NeedsRenewal => "needs_renewal",
        CliWrapperState::Conflict => "conflict",
        CliWrapperState::Corrupt => "corrupt",
    }
    .to_string();
    if wrapper.state != CliWrapperState::Installed {
        return CliIntegrationStatus {
            status: if wrapper.state == CliWrapperState::Conflict {
                "attention".to_string()
            } else {
                "failed".to_string()
            },
            state,
            wrapper_path: wrapper.wrapper_path,
            in_path: wrapper.in_path,
            path_integration: "not_run".to_string(),
            code: Some(if wrapper.state == CliWrapperState::Conflict {
                "CLI_WRAPPER_CONFLICT".to_string()
            } else {
                "CLI_WRAPPER_NOT_INSTALLED".to_string()
            }),
            detail: wrapper
                .detail
                .map(|value| concise_detail(&value).unwrap_or_default()),
        };
    }
    match path_status {
        Ok(outcome) => CliIntegrationStatus {
            status: "ready".to_string(),
            state,
            wrapper_path: wrapper.wrapper_path,
            in_path: outcome.in_path,
            path_integration: if outcome.changed {
                "updated"
            } else {
                "unchanged"
            }
            .to_string(),
            code: None,
            detail: outcome.detail,
        },
        Err(error) => CliIntegrationStatus {
            status: "attention".to_string(),
            state,
            wrapper_path: wrapper.wrapper_path,
            in_path: wrapper.in_path,
            path_integration: "failed".to_string(),
            code: Some(error.code.to_string()),
            detail: concise_detail(&error.message),
        },
    }
}

async fn run_install_skill(
    root: &Path,
    node_path: &Path,
    data_dir: &Path,
) -> Result<serde_json::Value, ComponentFailure> {
    let script = root.join("scripts").join("install-skill.js");
    if !script.is_file() {
        return Err(ComponentFailure::new(
            "DESKTOP_INTEGRATION_SCRIPT_MISSING",
            script.display().to_string(),
        ));
    }
    let mut command = Command::new(node_path);
    command
        .args(build_install_skill_args(root, node_path))
        .env("ZYMAIL_HOME", data_dir)
        .env("ZYMAIL_DISABLE_PLAYWRIGHT", "1")
        .env("NODE_OPTIONS", "")
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let output = match tokio::time::timeout(
        Duration::from_secs(DESKTOP_INTEGRATION_TIMEOUT_SECONDS),
        command.output(),
    )
    .await
    {
        Ok(Ok(output)) => output,
        Ok(Err(error)) => {
            return Err(ComponentFailure::new(
                "DESKTOP_INTEGRATION_SPAWN_FAILED",
                error.to_string(),
            ));
        }
        Err(_) => {
            return Err(ComponentFailure::new(
                "DESKTOP_INTEGRATION_TIMEOUT",
                format!("integration exceeded {DESKTOP_INTEGRATION_TIMEOUT_SECONDS}s"),
            ));
        }
    };
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(ComponentFailure::new(
            error_code_from_stderr(&stderr, "DESKTOP_INTEGRATION_FAILED"),
            stderr,
        ));
    }
    serde_json::from_slice(&output.stdout).map_err(|error| {
        ComponentFailure::new(
            "DESKTOP_INTEGRATION_OUTPUT_INVALID",
            format!("install-skill did not return valid JSON: {error}"),
        )
    })
}

fn write_status_file(path: &Path, status: &DesktopIntegrationStatus) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let bytes = serde_json::to_vec_pretty(status)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    let temporary = path.with_extension(format!("json.tmp-{}", std::process::id()));
    fs::write(&temporary, bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&temporary, fs::Permissions::from_mode(0o600));
    }
    match fs::rename(&temporary, path) {
        Ok(()) => Ok(()),
        Err(error) => {
            #[cfg(windows)]
            {
                if path.exists() {
                    let _ = fs::remove_file(path);
                    if fs::rename(&temporary, path).is_ok() {
                        return Ok(());
                    }
                }
            }
            let _ = fs::remove_file(&temporary);
            Err(error)
        }
    }
}

/// Read the latest startup-convergence receipt only when it belongs to this App
/// version. A receipt left by an older build is not evidence for the running
/// app and is ignored until the new convergence finishes writing it.
pub fn read_status_file(
    path: &Path,
    expected_app_version: &str,
) -> Result<Option<DesktopIntegrationStatus>, String> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(format!(
                "DESKTOP_INTEGRATION_STATUS_UNREADABLE: {}",
                concise_detail(&error.to_string()).unwrap_or_default()
            ));
        }
    };
    let status: DesktopIntegrationStatus = serde_json::from_slice(&bytes).map_err(|error| {
        format!(
            "DESKTOP_INTEGRATION_STATUS_INVALID: {}",
            concise_detail(&error.to_string()).unwrap_or_default()
        )
    })?;
    if status.schema_version != DESKTOP_INTEGRATION_SCHEMA_VERSION
        || status.app_version != expected_app_version
    {
        return Ok(None);
    }
    Ok(Some(status))
}

fn failed_assets_status(app_version: &str, error: &str) -> DesktopIntegrationStatus {
    let detail = concise_detail(error);
    let wrapper_path = cli_installer::default_cli_wrapper_path()
        .to_string_lossy()
        .to_string();
    DesktopIntegrationStatus {
        schema_version: DESKTOP_INTEGRATION_SCHEMA_VERSION,
        app_version: app_version.to_string(),
        status: "degraded".to_string(),
        checked_at_epoch_seconds: now_epoch_seconds(),
        cli: CliIntegrationStatus {
            status: "failed".to_string(),
            state: "sidecar_unavailable".to_string(),
            wrapper_path,
            in_path: false,
            path_integration: "not_run".to_string(),
            code: Some("SIDECAR_ASSETS_UNAVAILABLE".to_string()),
            detail: detail.clone(),
        },
        skills: SkillsIntegrationStatus {
            status: "failed".to_string(),
            code: Some("SIDECAR_ASSETS_UNAVAILABLE".to_string()),
            hosts: Vec::new(),
            unchanged: Vec::new(),
            skipped_hosts: Vec::new(),
            detail: detail.clone(),
        },
        dsh_plugin: DshPluginIntegrationStatus {
            status: "not_run".to_string(),
            code: Some("SIDECAR_ASSETS_UNAVAILABLE".to_string()),
            profiles: Vec::new(),
            host_activation: "not_applicable".to_string(),
            detail,
        },
        host_activation: "not_applicable".to_string(),
    }
}

fn failed_bundle_status(
    app_version: &str,
    cli_state: &str,
    failure: &ComponentFailure,
) -> DesktopIntegrationStatus {
    let detail = concise_detail(&failure.detail);
    let wrapper_path = cli_installer::default_cli_wrapper_path()
        .to_string_lossy()
        .to_string();
    DesktopIntegrationStatus {
        schema_version: DESKTOP_INTEGRATION_SCHEMA_VERSION,
        app_version: app_version.to_string(),
        status: "degraded".to_string(),
        checked_at_epoch_seconds: now_epoch_seconds(),
        cli: CliIntegrationStatus {
            status: "failed".to_string(),
            state: cli_state.to_string(),
            wrapper_path,
            in_path: false,
            path_integration: "not_run".to_string(),
            code: Some(failure.code.clone()),
            detail: detail.clone(),
        },
        skills: SkillsIntegrationStatus {
            status: "failed".to_string(),
            code: Some(failure.code.clone()),
            hosts: Vec::new(),
            unchanged: Vec::new(),
            skipped_hosts: Vec::new(),
            detail: detail.clone(),
        },
        dsh_plugin: DshPluginIntegrationStatus {
            status: "not_run".to_string(),
            code: Some(failure.code.clone()),
            profiles: Vec::new(),
            host_activation: "not_applicable".to_string(),
            detail,
        },
        host_activation: "not_applicable".to_string(),
    }
}

fn overall_status(status: &DesktopIntegrationStatus) -> String {
    let failed = [
        &status.cli.status,
        &status.skills.status,
        &status.dsh_plugin.status,
    ]
    .iter()
    .any(|value| value.as_str() == "failed");
    if failed {
        return "degraded".to_string();
    }
    let attention = [
        &status.cli.status,
        &status.skills.status,
        &status.dsh_plugin.status,
    ]
    .iter()
    .any(|value| value.as_str() == "attention");
    if attention {
        "attention".to_string()
    } else {
        "ready".to_string()
    }
}

fn retryable_integration_failure(code: &str) -> bool {
    matches!(
        code,
        "DSH_PROFILE_BUSY" | "DSH_PLUGIN_MANAGER_BUSY" | "DESKTOP_INTEGRATION_TIMEOUT"
    )
}

/// Run the startup convergence and persist a non-secret status receipt. This
/// function is intentionally non-fatal: callers log the returned status and
/// continue opening the desktop shell.
pub async fn converge_startup_integration(
    app: &AppHandle,
    data_dir: &Path,
) -> DesktopIntegrationStatus {
    let _guard = convergence_lock().lock().await;
    converge_startup_integration_locked(app, data_dir).await
}

async fn converge_startup_integration_locked(
    app: &AppHandle,
    data_dir: &Path,
) -> DesktopIntegrationStatus {
    if crate::onboarding::product_profile_path(data_dir).exists() {
        if let Err(error) = crate::onboarding::ensure_public_recipient_policy(data_dir) {
            tracing::warn!(
                error = %error,
                "failed to converge default recipient policy during desktop startup"
            );
        }
    }
    let app_version = app.package_info().version.to_string();
    let resource_dir = app.path().resource_dir().ok();
    let assets = match sidecar::resolve_bundled_sidecar_paths(resource_dir.as_deref()) {
        Ok(assets) => assets,
        Err(error) => {
            let status = failed_assets_status(&app_version, &error.to_string());
            let path = data_dir.join(DESKTOP_INTEGRATION_FILE);
            if let Err(write_error) = write_status_file(&path, &status) {
                tracing::warn!(error = %write_error, "failed to write desktop integration status");
            }
            return status;
        }
    };
    let root = match resolve_staged_root(&assets.entry_script) {
        Some(root) => root,
        None => {
            let status = failed_bundle_status(
                &app_version,
                "bundle_unavailable",
                &ComponentFailure::new(
                    "DESKTOP_INTEGRATION_ROOT_MISSING",
                    "bundled sidecar does not contain the expected Zy-Mail root",
                ),
            );
            let path = data_dir.join(DESKTOP_INTEGRATION_FILE);
            if let Err(write_error) = write_status_file(&path, &status) {
                tracing::warn!(error = %write_error, "failed to write desktop integration status");
            }
            return status;
        }
    };
    if let Err(failure) = validate_staged_bundle(&root, &app_version) {
        let status = failed_bundle_status(&app_version, "bundle_mismatch", &failure);
        let path = data_dir.join(DESKTOP_INTEGRATION_FILE);
        if let Err(write_error) = write_status_file(&path, &status) {
            tracing::warn!(error = %write_error, "failed to write desktop integration status");
        }
        return status;
    }

    let executable = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("zy-mail"));
    let context = CliInstallContext::new(
        &app_version,
        data_dir,
        assets.node_binary.clone(),
        assets.entry_script.clone(),
        executable,
    );
    let cli = match cli_installer::sync_cli_wrapper(&context) {
        Ok(wrapper) if wrapper.state == CliWrapperState::Installed => {
            let path_status = cli_installer::home_directory()
                .map(|home| {
                    let shell = preferred_shell(&home);
                    cli_installer::ensure_cli_path(&context, &home, shell.as_deref())
                })
                .unwrap_or_else(|| {
                    Ok(cli_installer::CliPathOutcome {
                        in_path: wrapper.in_path,
                        changed: false,
                        bin_dir: wrapper.wrapper_dir.clone(),
                        profiles: Vec::new(),
                        detail: Some("home directory unavailable".to_string()),
                    })
                });
            cli_status_from_wrapper(wrapper, path_status)
        }
        Ok(wrapper) => cli_status_from_wrapper(
            wrapper,
            Err(CliWrapperError {
                code: "CLI_WRAPPER_NOT_INSTALLED",
                message: "wrapper was not installed".to_string(),
            }),
        ),
        Err(error) => {
            let state = if error.code == "CLI_WRAPPER_CORRUPT" {
                "corrupt"
            } else {
                "failed"
            };
            CliIntegrationStatus {
                status: "failed".to_string(),
                state: state.to_string(),
                wrapper_path: context.wrapper_path.to_string_lossy().to_string(),
                in_path: false,
                path_integration: "not_run".to_string(),
                code: Some(error.code.to_string()),
                detail: concise_detail(&error.message),
            }
        }
    };

    let (skills, dsh_plugin) = match run_install_skill(&root, &assets.node_binary, data_dir).await {
        Ok(value) => parse_skill_output(&value),
        Err(error) => {
            let retryable = retryable_integration_failure(&error.code);
            let detail = concise_detail(&error.detail);
            (
                SkillsIntegrationStatus {
                    status: if retryable { "attention" } else { "failed" }.to_string(),
                    code: Some(error.code.clone()),
                    hosts: Vec::new(),
                    unchanged: Vec::new(),
                    skipped_hosts: Vec::new(),
                    detail: detail.clone(),
                },
                DshPluginIntegrationStatus {
                    status: if retryable { "deferred" } else { "failed" }.to_string(),
                    code: Some(error.code),
                    profiles: Vec::new(),
                    host_activation: "not_applicable".to_string(),
                    detail,
                },
            )
        }
    };
    let host_activation = if matches!(dsh_plugin.status.as_str(), "installed" | "unchanged") {
        "unverified"
    } else {
        "not_applicable"
    }
    .to_string();
    let mut status = DesktopIntegrationStatus {
        schema_version: DESKTOP_INTEGRATION_SCHEMA_VERSION,
        app_version,
        status: "degraded".to_string(),
        checked_at_epoch_seconds: now_epoch_seconds(),
        cli,
        skills,
        dsh_plugin,
        host_activation,
    };
    status.status = overall_status(&status);
    let path = data_dir.join(DESKTOP_INTEGRATION_FILE);
    if let Err(error) = write_status_file(&path, &status) {
        tracing::warn!(error = %error, "failed to write desktop integration status");
    }
    status
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn staged_root_is_resolved_only_for_the_bundled_layout() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        for relative in [
            "bin/zy-mail.js",
            "package.json",
            "packages/dsh-mail/package.json",
            "skill/SKILL.md",
            "scripts/install-skill.js",
        ] {
            let path = root.join(relative);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "{}").unwrap();
        }
        assert_eq!(
            resolve_staged_root(&root.join("bin/zy-mail.js")),
            Some(root.to_path_buf())
        );
        assert_eq!(resolve_staged_root(&root.join("zy-mail.js")), None);
    }

    #[test]
    fn staged_bundle_must_match_the_app_version_before_any_projection_writes() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        fs::create_dir_all(root.join("packages/dsh-mail")).unwrap();
        fs::write(
            root.join("package.json"),
            r#"{"name":"zymail","version":"2.0.5"}"#,
        )
        .unwrap();
        fs::write(
            root.join("packages/dsh-mail/package.json"),
            r#"{"name":"dsh-coremail","version":"2.0.5"}"#,
        )
        .unwrap();
        assert!(validate_staged_bundle(root, "2.0.5").is_ok());

        fs::write(
            root.join("packages/dsh-mail/package.json"),
            r#"{"name":"dsh-coremail","version":"2.0.4"}"#,
        )
        .unwrap();
        let mismatch = validate_staged_bundle(root, "2.0.5").unwrap_err();
        assert_eq!(mismatch.code, "SIDECAR_VERSION_MISMATCH");
    }

    #[test]
    fn install_skill_command_uses_explicit_bundle_and_node_without_shell_strings() {
        let args =
            build_install_skill_args(Path::new("/opt/Zy Mail"), Path::new("/opt/Zy Mail/node"));
        let values: Vec<String> = args
            .iter()
            .map(|item| item.to_string_lossy().to_string())
            .collect();
        assert_eq!(values[0], "/opt/Zy Mail/scripts/install-skill.js");
        assert!(values
            .windows(2)
            .any(|pair| pair == ["--zy-mail-root", "/opt/Zy Mail"]));
        assert!(values
            .windows(2)
            .any(|pair| pair == ["--node-path", "/opt/Zy Mail/node"]));
        assert!(values.contains(&"--if-needed".to_string()));
    }

    #[test]
    fn parsed_output_keeps_only_sanitized_component_summary() {
        let value = serde_json::json!({
            "status": "unchanged",
            "code": "SKILL_ALREADY_CURRENT",
            "hosts": [],
            "unchanged": ["codex"],
            "skipped": [{"host": "dsh", "code": "SKILL_SERVED_BY_BUNDLE"}],
            "dsh_plugin": {
                "status": "unchanged",
                "code": "DSH_PLUGIN_CURRENT",
                "profiles": ["desktop", "web"],
                "host_activation": "unverified",
                "receipts": [{"secret_like": "not copied"}]
            }
        });
        let (skills, dsh) = parse_skill_output(&value);
        assert_eq!(skills.status, "unchanged");
        assert_eq!(skills.unchanged, vec!["codex"]);
        assert_eq!(skills.skipped_hosts, vec!["dsh"]);
        assert_eq!(dsh.status, "unchanged");
        assert_eq!(dsh.profiles, vec!["desktop", "web"]);
        assert_eq!(dsh.host_activation, "unverified");
    }

    #[test]
    fn process_failure_code_is_stable_and_detail_is_bounded() {
        let stderr =
            "DSH_PROFILE_BUSY: DeepSeek Harness profile desktop is locked\n{\"path\":\"/tmp/x\"}";
        assert_eq!(
            error_code_from_stderr(stderr, "FALLBACK"),
            "DSH_PROFILE_BUSY"
        );
        let detail = concise_detail(&format!("  line one\n{}", "x".repeat(500))).unwrap();
        assert_eq!(detail, "line one");
    }

    #[test]
    fn transient_host_locks_are_retryable_attention_not_permanent_failure() {
        assert!(retryable_integration_failure("DSH_PROFILE_BUSY"));
        assert!(retryable_integration_failure("DSH_PLUGIN_MANAGER_BUSY"));
        assert!(retryable_integration_failure("DESKTOP_INTEGRATION_TIMEOUT"));
        assert!(!retryable_integration_failure("SIDECAR_VERSION_MISMATCH"));
        assert!(!retryable_integration_failure("CLI_WRAPPER_CORRUPT"));
    }

    #[test]
    fn status_receipt_round_trips_as_private_json() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join(DESKTOP_INTEGRATION_FILE);
        let status = DesktopIntegrationStatus {
            schema_version: DESKTOP_INTEGRATION_SCHEMA_VERSION,
            app_version: "2.0.5".to_string(),
            status: "ready".to_string(),
            checked_at_epoch_seconds: 1,
            cli: CliIntegrationStatus {
                status: "ready".to_string(),
                state: "installed".to_string(),
                wrapper_path: "/tmp/zy-mail".to_string(),
                in_path: true,
                path_integration: "unchanged".to_string(),
                code: None,
                detail: None,
            },
            skills: SkillsIntegrationStatus {
                status: "unchanged".to_string(),
                code: Some("SKILL_ALREADY_CURRENT".to_string()),
                hosts: Vec::new(),
                unchanged: vec!["codex".to_string()],
                skipped_hosts: Vec::new(),
                detail: None,
            },
            dsh_plugin: DshPluginIntegrationStatus {
                status: "unchanged".to_string(),
                code: Some("DSH_PLUGIN_CURRENT".to_string()),
                profiles: vec!["desktop".to_string()],
                host_activation: "unverified".to_string(),
                detail: None,
            },
            host_activation: "unverified".to_string(),
        };
        write_status_file(&path, &status).unwrap();
        assert_eq!(
            read_status_file(&path, "2.0.5").unwrap(),
            Some(status.clone())
        );
        assert_eq!(read_status_file(&path, "2.0.6").unwrap(), None);

        fs::write(&path, b"{not-json").unwrap();
        let error = read_status_file(&path, "2.0.5").unwrap_err();
        assert!(error.starts_with("DESKTOP_INTEGRATION_STATUS_INVALID:"));
    }
}
