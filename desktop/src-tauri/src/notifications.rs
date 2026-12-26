//! Native notification policy and platform delivery for the standalone desktop shell.
//!
//! The policy engine only receives bounded, structured summaries. Full mail
//! bodies, attachments and credentials are outside the notification contract.
//! Deep links are navigation-only and are revalidated by `deep_link` before any
//! window action is allowed.

use crate::brand;
use crate::deep_link;
use crate::desktop_preferences::{DesktopPreferences, NotificationPrivacyMode};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter};
use tauri_plugin_notification::NotificationExt;

pub const MAX_TITLE_CHARS: usize = 80;
pub const MAX_SUBTITLE_CHARS: usize = 120;
pub const MAX_BODY_CHARS: usize = 240;
pub const DEDUP_WINDOW_MS: u64 = 15_000;
pub const MAX_DEDUP_KEYS: usize = 256;
pub const STORM_THRESHOLD: usize = 3;
pub const MAX_DISMISS_KEYS: usize = 64;
pub const MAX_NOTIFICATION_KEY_BYTES: usize = 128;

const IN_APP_NOTIFICATION_EVENT: &str = "zymail://native-notification";
const MAIN_WINDOW_LABEL: &str = "main";
#[cfg(target_os = "macos")]
const MACOS_RESPONSE_TIMEOUT_SECS: u64 = 24 * 60 * 60;

#[cfg(target_os = "windows")]
const WINDOWS_APP_USER_MODEL_ID: &str = "com.zymail.desktop";
#[cfg(target_os = "windows")]
const WINDOWS_TOAST_GROUP: &str = "zymail";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NotificationCategory {
    NewMail,
    SyncCompleted,
    AuthRequired,
    DraftApprovalNeeded,
    UpdateAvailable,
}

impl NotificationCategory {
    fn as_str(self) -> &'static str {
        match self {
            Self::NewMail => "new_mail",
            Self::SyncCompleted => "sync_completed",
            Self::AuthRequired => "auth_required",
            Self::DraftApprovalNeeded => "draft_approval_needed",
            Self::UpdateAvailable => "update_available",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum NotificationScheme {
    #[serde(rename = "zy-mail")]
    ZyMail,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum NotificationActionType {
    Open,
    Mail,
    DraftApprove,
    AuthLogin,
    View,
}

impl NotificationActionType {
    fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Mail => "mail",
            Self::DraftApprove => "draft-approve",
            Self::AuthLogin => "auth-login",
            Self::View => "view",
        }
    }

    fn requires_target(self) -> bool {
        matches!(self, Self::Mail | Self::DraftApprove | Self::View)
    }
}

/// The bounded navigation payload from `contracts/native-notification-v1.schema.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NotificationAction {
    pub schema_version: u8,
    pub scheme: NotificationScheme,
    pub action: NotificationActionType,
    #[serde(default, rename = "targetId", skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    #[serde(default, rename = "requestId", skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
}

/// The native notification contract. Unknown fields are rejected so an event
/// cannot accidentally carry a mail body or another unapproved payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NotificationEvent {
    pub schema_version: u8,
    pub category: NotificationCategory,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(default, rename = "threadId", skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub silent: bool,
    pub action: NotificationAction,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PolicyContext {
    pub notifications_enabled: bool,
    pub window_focused: bool,
    pub dnd_active: bool,
    pub privacy_mode: NotificationPrivacyMode,
    pub now_ms: u64,
}

impl PolicyContext {
    pub fn from_preferences(
        preferences: &DesktopPreferences,
        window_focused: bool,
        now_ms: u64,
    ) -> Self {
        Self {
            notifications_enabled: preferences.notifications_enabled,
            window_focused,
            dnd_active: preferences
                .dnd_until_epoch_ms
                .is_some_and(|until| until > now_ms),
            privacy_mode: preferences.notification_privacy_mode,
            now_ms,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SuppressionReason {
    NotificationsDisabled,
    DoNotDisturb,
    Silent,
    InvalidEvent,
    InvalidDeepLink,
    Duplicate,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DispatchDecision {
    Native {
        event: NotificationEvent,
        deep_link: String,
    },
    InAppToast {
        event: NotificationEvent,
        deep_link: String,
    },
    Suppressed {
        category: NotificationCategory,
        reason: SuppressionReason,
    },
}

/// Pure policy core with a bounded, sliding-window deduplication table.
#[derive(Debug, Default)]
pub struct NotificationPolicyEngine {
    seen: HashMap<String, u64>,
}

impl NotificationPolicyEngine {
    pub fn evaluate_batch(
        &mut self,
        events: Vec<NotificationEvent>,
        context: &PolicyContext,
    ) -> Vec<DispatchDecision> {
        let mut decisions = Vec::with_capacity(events.len());
        let mut eligible = Vec::with_capacity(events.len());

        for raw in events {
            let category = raw.category;
            if !context.notifications_enabled {
                decisions.push(DispatchDecision::Suppressed {
                    category,
                    reason: SuppressionReason::NotificationsDisabled,
                });
                continue;
            }
            if context.dnd_active && category != NotificationCategory::AuthRequired {
                decisions.push(DispatchDecision::Suppressed {
                    category,
                    reason: SuppressionReason::DoNotDisturb,
                });
                continue;
            }
            if raw.silent || category == NotificationCategory::SyncCompleted {
                decisions.push(DispatchDecision::Suppressed {
                    category,
                    reason: SuppressionReason::Silent,
                });
                continue;
            }
            match normalize_event(raw) {
                Some(event) => eligible.push(event),
                None => decisions.push(DispatchDecision::Suppressed {
                    category,
                    reason: SuppressionReason::InvalidEvent,
                }),
            }
        }

        let eligible = merge_same_thread(fold_high_priority_storm(eligible));
        for mut event in eligible {
            apply_privacy_mode(&mut event, context.privacy_mode);
            enforce_text_limits(&mut event);

            let Some(deep_link) = notification_deep_link(&event) else {
                decisions.push(DispatchDecision::Suppressed {
                    category: event.category,
                    reason: SuppressionReason::InvalidDeepLink,
                });
                continue;
            };

            if !self.allow_within_window(&event, context.now_ms) {
                decisions.push(DispatchDecision::Suppressed {
                    category: event.category,
                    reason: SuppressionReason::Duplicate,
                });
                continue;
            }

            if context.window_focused {
                decisions.push(DispatchDecision::InAppToast { event, deep_link });
            } else {
                decisions.push(DispatchDecision::Native { event, deep_link });
            }
        }

        decisions
    }

    fn allow_within_window(&mut self, event: &NotificationEvent, now_ms: u64) -> bool {
        let key = dedupe_key(event);
        if let Some(previous) = self.seen.get(&key).copied() {
            if now_ms.saturating_sub(previous) < DEDUP_WINDOW_MS {
                return false;
            }
        }

        self.seen.insert(key, now_ms);
        if self.seen.len() > MAX_DEDUP_KEYS {
            let cutoff = now_ms.saturating_sub(DEDUP_WINDOW_MS);
            self.seen.retain(|_, seen_at| *seen_at > cutoff);
        }
        while self.seen.len() > MAX_DEDUP_KEYS {
            let Some(oldest_key) = self
                .seen
                .iter()
                .min_by_key(|(_, seen_at)| **seen_at)
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            self.seen.remove(&oldest_key);
        }
        true
    }
}

#[derive(Debug, Default)]
pub struct NotificationEngineState {
    inner: Mutex<NotificationPolicyEngine>,
}

impl NotificationEngineState {
    pub fn evaluate_batch(
        &self,
        events: Vec<NotificationEvent>,
        context: &PolicyContext,
    ) -> Vec<DispatchDecision> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .evaluate_batch(events, context)
    }

    pub async fn dispatch_batch(
        &self,
        app: &AppHandle,
        events: Vec<NotificationEvent>,
        context: &PolicyContext,
    ) -> DispatchReport {
        let decisions = self.evaluate_batch(events, context);
        let mut report = DispatchReport::default();

        for decision in decisions {
            match decision {
                DispatchDecision::Native { event, deep_link } => {
                    let key = notification_key(&event);
                    match deliver_native(app, &key, &event, &deep_link).await {
                        Ok(()) => report.native += 1,
                        Err(_) => {
                            tracing::warn!(
                                code = "NATIVE_NOTIFICATION_DELIVERY_FAILED",
                                category = event.category.as_str(),
                                "native notification failed; degrading to the in-app toast"
                            );
                            emit_in_app_toast(app, &event, &deep_link, "NATIVE_DELIVERY_FAILED");
                            report.failed += 1;
                            report.in_app += 1;
                        }
                    }
                }
                DispatchDecision::InAppToast { event, deep_link } => {
                    emit_in_app_toast(app, &event, &deep_link, "WINDOW_FOCUSED");
                    report.in_app += 1;
                }
                DispatchDecision::Suppressed { .. } => report.suppressed += 1,
            }
        }
        report
    }

    pub async fn dismiss(&self, app: &AppHandle, keys: &[String]) -> usize {
        dismiss_platform(app, keys).await
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct DispatchReport {
    pub native: usize,
    pub in_app: usize,
    pub suppressed: usize,
    pub failed: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct InAppNotificationPayload<'a> {
    schema_version: u8,
    event: &'a NotificationEvent,
    deep_link: &'a str,
    reason: &'a str,
}

fn emit_in_app_toast(app: &AppHandle, event: &NotificationEvent, deep_link: &str, reason: &str) {
    let payload = InAppNotificationPayload {
        schema_version: 1,
        event,
        deep_link,
        reason,
    };
    if app
        .emit_to(MAIN_WINDOW_LABEL, IN_APP_NOTIFICATION_EVENT, payload)
        .is_err()
    {
        tracing::warn!(
            code = "IN_APP_NOTIFICATION_EMIT_FAILED",
            category = event.category.as_str(),
            "could not emit the in-app notification event"
        );
    }
}

/// Register the fallback click handler used when the macOS native bridge is
/// unavailable in an ad-hoc build. The extra value is a navigation-only URL;
/// `deep_link::handle_incoming_url` performs the final allowlist validation.
pub fn install_fallback_handler(app: &AppHandle) {
    let fallback_app = app.clone();
    let result = app.notification().on_action(move |performed| {
        let Some(deep_link) = performed
            .notification()
            .and_then(|notification| notification.extra().get("deepLink"))
            .and_then(|value| value.as_str())
            .map(str::to_owned)
        else {
            return;
        };
        let app = fallback_app.clone();
        let callback_app = app.clone();
        if app
            .run_on_main_thread(move || {
                deep_link::handle_incoming_url(&callback_app, &deep_link);
            })
            .is_err()
        {
            tracing::warn!(
                code = "NOTIFICATION_ACTION_DISPATCH_FAILED",
                "could not deliver the notification click to the main window"
            );
        }
    });
    if result.is_err() {
        tracing::warn!(
            code = "NOTIFICATION_ACTION_HANDLER_FAILED",
            "could not register the notification click handler"
        );
    }
}

pub fn validate_dismiss_keys(keys: &[String]) -> Result<(), String> {
    if keys.len() > MAX_DISMISS_KEYS {
        return Err("INVALID_NOTIFICATION_KEY".to_string());
    }
    for key in keys {
        if !is_safe_identifier(key, MAX_NOTIFICATION_KEY_BYTES) {
            return Err("INVALID_NOTIFICATION_KEY".to_string());
        }
    }
    Ok(())
}

fn normalize_event(mut event: NotificationEvent) -> Option<NotificationEvent> {
    if event.schema_version != 1 || !valid_action(&event.action) {
        return None;
    }
    if event
        .thread_id
        .as_deref()
        .is_some_and(|value| !is_safe_identifier(value, MAX_NOTIFICATION_KEY_BYTES))
    {
        return None;
    }

    let title = truncate_chars(event.title.trim(), MAX_TITLE_CHARS);
    if title.is_empty() {
        return None;
    }
    let subtitle = event
        .subtitle
        .as_deref()
        .and_then(|value| bounded_text(value, MAX_SUBTITLE_CHARS));
    let body = event
        .body
        .as_deref()
        .and_then(|value| bounded_text(value, MAX_BODY_CHARS));

    event.title = title;
    event.subtitle = subtitle;
    event.body = body;
    Some(event)
}

fn valid_action(action: &NotificationAction) -> bool {
    if action.schema_version != 1 || action.scheme != NotificationScheme::ZyMail {
        return false;
    }
    if action.action.requires_target() && action.target_id.is_none() {
        return false;
    }
    if action
        .target_id
        .as_deref()
        .is_some_and(|value| !is_safe_identifier(value, MAX_NOTIFICATION_KEY_BYTES))
    {
        return false;
    }
    if action
        .request_id
        .as_deref()
        .is_some_and(|value| !is_safe_identifier(value, 96))
    {
        return false;
    }
    true
}

fn apply_privacy_mode(event: &mut NotificationEvent, mode: NotificationPrivacyMode) {
    if mode != NotificationPrivacyMode::Minimal {
        return;
    }
    event.title = brand::DISPLAY_NAME.to_string();
    event.subtitle = None;
    event.body = Some(
        match event.category {
            NotificationCategory::NewMail => "收到新邮件",
            NotificationCategory::DraftApprovalNeeded => "有待审阅草稿",
            NotificationCategory::AuthRequired => "请重新登录",
            NotificationCategory::UpdateAvailable => "有可用更新",
            NotificationCategory::SyncCompleted => "同步完成",
        }
        .to_string(),
    );
}

fn enforce_text_limits(event: &mut NotificationEvent) {
    event.title = truncate_chars(event.title.trim(), MAX_TITLE_CHARS);
    event.subtitle = event
        .subtitle
        .as_deref()
        .and_then(|value| bounded_text(value, MAX_SUBTITLE_CHARS));
    event.body = event
        .body
        .as_deref()
        .and_then(|value| bounded_text(value, MAX_BODY_CHARS));
}

fn bounded_text(value: &str, limit: usize) -> Option<String> {
    let trimmed = value.trim();
    (!trimmed.is_empty()).then(|| truncate_chars(trimmed, limit))
}

fn truncate_chars(value: &str, limit: usize) -> String {
    value.chars().take(limit).collect()
}

fn is_safe_identifier(value: &str, max_chars: usize) -> bool {
    !value.is_empty()
        && value.len() <= max_chars
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn fold_high_priority_storm(events: Vec<NotificationEvent>) -> Vec<NotificationEvent> {
    let new_mail_count = events
        .iter()
        .filter(|event| event.category == NotificationCategory::NewMail)
        .count();
    if new_mail_count <= STORM_THRESHOLD {
        return events;
    }

    let mut folded = Vec::with_capacity(events.len());
    let mut inserted_summary = false;
    for event in events {
        if event.category == NotificationCategory::NewMail {
            if !inserted_summary {
                folded.push(NotificationEvent {
                    schema_version: 1,
                    category: NotificationCategory::NewMail,
                    title: brand::DISPLAY_NAME.to_string(),
                    subtitle: None,
                    body: Some(format!("收到 {new_mail_count} 封高优邮件")),
                    thread_id: None,
                    silent: false,
                    action: NotificationAction {
                        schema_version: 1,
                        scheme: NotificationScheme::ZyMail,
                        action: NotificationActionType::View,
                        target_id: Some("today".to_string()),
                        request_id: None,
                    },
                });
                inserted_summary = true;
            }
        } else {
            folded.push(event);
        }
    }
    folded
}

fn merge_same_thread(events: Vec<NotificationEvent>) -> Vec<NotificationEvent> {
    let mut merged: Vec<NotificationEvent> = Vec::with_capacity(events.len());
    for event in events {
        let Some(thread_id) = event.thread_id.as_deref() else {
            merged.push(event);
            continue;
        };
        if let Some(existing) = merged
            .iter_mut()
            .find(|existing| existing.thread_id.as_deref() == Some(thread_id))
        {
            if category_priority(event.category) > category_priority(existing.category) {
                *existing = event;
            }
        } else {
            merged.push(event);
        }
    }
    merged
}

fn category_priority(category: NotificationCategory) -> u8 {
    match category {
        NotificationCategory::AuthRequired => 5,
        NotificationCategory::DraftApprovalNeeded => 4,
        NotificationCategory::UpdateAvailable => 3,
        NotificationCategory::NewMail => 2,
        NotificationCategory::SyncCompleted => 1,
    }
}

fn notification_deep_link(event: &NotificationEvent) -> Option<String> {
    let action = &event.action;
    let deep_link = match action.action {
        NotificationActionType::Open => "zy-mail://open".to_string(),
        NotificationActionType::AuthLogin => "zy-mail://auth/login".to_string(),
        NotificationActionType::Mail => format!("zy-mail://mail/{}", action.target_id.as_deref()?),
        NotificationActionType::DraftApprove => {
            format!("zy-mail://draft/{}/approve", action.target_id.as_deref()?)
        }
        NotificationActionType::View => {
            format!("zy-mail://view/{}", action.target_id.as_deref()?)
        }
    };
    deep_link::parse_deep_link_url(&deep_link)
        .ok()
        .map(|_| deep_link)
}

fn dedupe_key(event: &NotificationEvent) -> String {
    format!(
        "{}|{}|{}|{}",
        event.category.as_str(),
        event.thread_id.as_deref().unwrap_or(""),
        event.action.action.as_str(),
        event.action.target_id.as_deref().unwrap_or("")
    )
}

pub(crate) fn notification_key(event: &NotificationEvent) -> String {
    match event.category {
        NotificationCategory::DraftApprovalNeeded => event
            .action
            .target_id
            .clone()
            .unwrap_or_else(|| "draft_approval_needed".to_string()),
        NotificationCategory::NewMail => event
            .thread_id
            .clone()
            .or_else(|| {
                (event.action.action == NotificationActionType::Mail)
                    .then(|| event.action.target_id.clone())
                    .flatten()
            })
            .unwrap_or_else(|| "new_mail".to_string()),
        NotificationCategory::AuthRequired => event
            .thread_id
            .clone()
            .unwrap_or_else(|| "auth_required".to_string()),
        NotificationCategory::UpdateAvailable => "update_available".to_string(),
        NotificationCategory::SyncCompleted => "sync_completed".to_string(),
    }
}

fn platform_notification_id(key: &str) -> String {
    format!(
        "zymail-{:016x}{:016x}",
        fnv1a64(key, 0xcbf2_9ce4_8422_2325),
        fnv1a64(key, 0x9e37_79b9_7f4a_7c15)
    )
}

fn fnv1a64(value: &str, offset: u64) -> u64 {
    let mut hash = offset;
    for byte in value.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

async fn deliver_native(
    _app: &AppHandle,
    key: &str,
    event: &NotificationEvent,
    deep_link: &str,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        return deliver_macos(_app, key, event, deep_link).await;
    }
    #[cfg(target_os = "windows")]
    {
        deliver_windows(key, event, deep_link)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        show_via_plugin(_app, event, deep_link)
    }
}

#[cfg(not(target_os = "windows"))]
fn show_via_plugin(
    app: &AppHandle,
    event: &NotificationEvent,
    deep_link: &str,
) -> Result<(), String> {
    let mut builder = app
        .notification()
        .builder()
        .title(event.title.clone())
        .extra("deepLink", deep_link.to_string());
    if let Some(body) = event.body.as_deref().or(event.subtitle.as_deref()) {
        builder = builder.body(body.to_string());
    }
    builder
        .show()
        .map_err(|_| "NOTIFICATION_DELIVERY_FAILED".to_string())
}

#[cfg(target_os = "macos")]
async fn deliver_macos(
    app: &AppHandle,
    key: &str,
    event: &NotificationEvent,
    deep_link: &str,
) -> Result<(), String> {
    use mac_usernotifications::Notification;
    use std::time::Duration;

    let request_id = platform_notification_id(key);
    let mut notification = Notification::new()
        .title(event.title.clone())
        .id(&request_id)
        .timeout(Duration::from_secs(MACOS_RESPONSE_TIMEOUT_SECS))
        .interruption_level(mac_interruption_level(event.category));
    if let Some(subtitle) = event.subtitle.as_deref() {
        notification = notification.subtitle(subtitle);
    }
    if let Some(body) = event.body.as_deref() {
        notification = notification.message(body);
    }
    if !event.silent {
        notification = notification.default_sound();
    }

    match mac_usernotifications::request_auth().await {
        Ok(true) => {}
        Ok(false) => {
            tracing::warn!(
                code = "NOTIFICATION_PERMISSION_DENIED",
                category = event.category.as_str(),
                "macOS notification permission denied; using the in-app toast"
            );
            return Err("NOTIFICATION_PERMISSION_DENIED".to_string());
        }
        Err(_) => {
            tracing::warn!(
                code = "NOTIFICATION_UNSIGNED_FALLBACK",
                category = event.category.as_str(),
                "native macOS notification bridge unavailable; using plugin fallback"
            );
            return show_via_plugin(app, event, deep_link);
        }
    }

    let handle = match notification.send().await {
        Ok(handle) => handle,
        Err(_) => return Err("NOTIFICATION_DELIVERY_FAILED".to_string()),
    };

    let response_app = app.clone();
    let response_deep_link = deep_link.to_string();
    tauri::async_runtime::spawn(async move {
        let Ok(response) = handle.response().await else {
            return;
        };
        if !response.is_default_action() {
            return;
        }
        let callback_app = response_app.clone();
        if response_app
            .run_on_main_thread(move || {
                deep_link::handle_incoming_url(&callback_app, &response_deep_link);
            })
            .is_err()
        {
            tracing::warn!(
                code = "NOTIFICATION_ACTION_DISPATCH_FAILED",
                "could not dispatch a notification click to the main window"
            );
        }
    });
    Ok(())
}

#[cfg(target_os = "macos")]
fn mac_interruption_level(
    category: NotificationCategory,
) -> mac_usernotifications::InterruptionLevel {
    use mac_usernotifications::InterruptionLevel;

    match category {
        NotificationCategory::AuthRequired | NotificationCategory::DraftApprovalNeeded => {
            InterruptionLevel::TimeSensitive
        }
        NotificationCategory::NewMail => InterruptionLevel::Active,
        NotificationCategory::SyncCompleted | NotificationCategory::UpdateAvailable => {
            InterruptionLevel::Passive
        }
    }
}

#[cfg(any(test, target_os = "windows"))]
fn build_windows_toast_xml(event: &NotificationEvent, deep_link: &str) -> String {
    let mut text = format!("<text id=\"1\">{}</text>", xml_escape(&event.title));
    if let Some(subtitle) = event.subtitle.as_deref() {
        text.push_str(&format!("<text id=\"2\">{}</text>", xml_escape(subtitle)));
    }
    if let Some(body) = event.body.as_deref() {
        text.push_str(&format!("<text id=\"3\">{}</text>", xml_escape(body)));
    }
    let audio = if event.silent {
        "<audio silent=\"true\"/>"
    } else {
        "<audio src=\"ms-winsoundevent:Notification.Default\"/>"
    };
    format!(
        "<toast activationType=\"protocol\" launch=\"{}\"><visual><binding template=\"ToastGeneric\">{}</binding></visual>{}</toast>",
        xml_escape(deep_link),
        text,
        audio
    )
}

#[cfg(any(test, target_os = "windows"))]
fn xml_escape(value: &str) -> String {
    value
        .chars()
        .map(|character| match character {
            '&' => "&amp;".to_string(),
            '<' => "&lt;".to_string(),
            '>' => "&gt;".to_string(),
            '"' => "&quot;".to_string(),
            '\'' => "&apos;".to_string(),
            other => other.to_string(),
        })
        .collect()
}

#[cfg(target_os = "windows")]
fn deliver_windows(key: &str, event: &NotificationEvent, deep_link: &str) -> Result<(), String> {
    use windows::core::HSTRING;
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};

    let xml = build_windows_toast_xml(event, deep_link);
    let document = XmlDocument::new().map_err(|_| "WINDOWS_NOTIFICATION_DELIVERY_FAILED")?;
    document
        .LoadXml(&HSTRING::from(xml))
        .map_err(|_| "WINDOWS_NOTIFICATION_DELIVERY_FAILED")?;
    let toast = ToastNotification::CreateToastNotification(&document)
        .map_err(|_| "WINDOWS_NOTIFICATION_DELIVERY_FAILED")?;
    toast
        .SetTag(&HSTRING::from(platform_notification_id(key)))
        .map_err(|_| "WINDOWS_NOTIFICATION_DELIVERY_FAILED")?;
    toast
        .SetGroup(&HSTRING::from(WINDOWS_TOAST_GROUP))
        .map_err(|_| "WINDOWS_NOTIFICATION_DELIVERY_FAILED")?;
    let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(
        WINDOWS_APP_USER_MODEL_ID,
    ))
    .map_err(|_| "WINDOWS_NOTIFICATION_DELIVERY_FAILED")?;
    notifier
        .Show(&toast)
        .map_err(|_| "WINDOWS_NOTIFICATION_DELIVERY_FAILED".to_string())
}

async fn dismiss_platform(_app: &AppHandle, keys: &[String]) -> usize {
    #[cfg(target_os = "macos")]
    {
        let delivered = mac_usernotifications::get_delivered_notification_ids().await;
        let mut unique = HashSet::new();
        let mut removed = 0;
        for key in keys {
            let request_id = platform_notification_id(key);
            if unique.insert(request_id.clone()) && delivered.iter().any(|id| id == &request_id) {
                mac_usernotifications::close_delivered(&request_id).await;
                removed += 1;
            }
        }
        removed
    }
    #[cfg(target_os = "windows")]
    {
        use windows::core::HSTRING;
        use windows::UI::Notifications::ToastNotificationManager;

        let Ok(history) = ToastNotificationManager::History() else {
            return 0;
        };
        let group = HSTRING::from(WINDOWS_TOAST_GROUP);
        let application_id = HSTRING::from(WINDOWS_APP_USER_MODEL_ID);
        let mut unique = HashSet::new();
        let mut removed = 0;
        for key in keys {
            let tag = platform_notification_id(key);
            if unique.insert(tag.clone())
                && history
                    .RemoveGroupedTagWithId(&HSTRING::from(tag), &group, &application_id)
                    .is_ok()
            {
                removed += 1;
            }
        }
        removed
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = keys;
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn action(action: NotificationActionType, target_id: Option<&str>) -> NotificationAction {
        NotificationAction {
            schema_version: 1,
            scheme: NotificationScheme::ZyMail,
            action,
            target_id: target_id.map(str::to_string),
            request_id: None,
        }
    }

    fn event(
        category: NotificationCategory,
        title: &str,
        action: NotificationAction,
    ) -> NotificationEvent {
        NotificationEvent {
            schema_version: 1,
            category,
            title: title.to_string(),
            subtitle: None,
            body: None,
            thread_id: None,
            silent: false,
            action,
        }
    }

    fn new_mail(id: &str, thread_id: Option<&str>) -> NotificationEvent {
        let mut mail = event(
            NotificationCategory::NewMail,
            "新邮件",
            action(NotificationActionType::Mail, Some(id)),
        );
        mail.thread_id = thread_id.map(str::to_string);
        mail
    }

    fn context(now_ms: u64) -> PolicyContext {
        PolicyContext {
            notifications_enabled: true,
            window_focused: false,
            dnd_active: false,
            privacy_mode: NotificationPrivacyMode::Summary,
            now_ms,
        }
    }

    fn only_decision(decisions: Vec<DispatchDecision>) -> DispatchDecision {
        assert_eq!(decisions.len(), 1);
        decisions.into_iter().next().unwrap()
    }

    #[test]
    fn truncates_chinese_and_emoji_without_splitting_utf8() {
        let mut mail = new_mail("1", Some("thread-1"));
        mail.title = "中🙂".repeat(100);
        mail.subtitle = Some("发件人🚀".repeat(80));
        mail.body = Some("主题✨".repeat(160));

        let mut engine = NotificationPolicyEngine::default();
        let decision = only_decision(engine.evaluate_batch(vec![mail], &context(1_000)));
        let DispatchDecision::Native { event, .. } = decision else {
            panic!("expected a native notification");
        };
        assert_eq!(event.title.chars().count(), MAX_TITLE_CHARS);
        assert_eq!(
            event.subtitle.as_deref().unwrap().chars().count(),
            MAX_SUBTITLE_CHARS
        );
        assert_eq!(
            event.body.as_deref().unwrap().chars().count(),
            MAX_BODY_CHARS
        );
    }

    #[test]
    fn applies_fifteen_second_deduplication_and_allows_after_window() {
        let mail = new_mail("1", Some("thread-1"));
        let mut engine = NotificationPolicyEngine::default();

        assert!(matches!(
            only_decision(engine.evaluate_batch(vec![mail.clone()], &context(1_000))),
            DispatchDecision::Native { .. }
        ));
        assert!(matches!(
            only_decision(engine.evaluate_batch(vec![mail.clone()], &context(15_999))),
            DispatchDecision::Suppressed {
                reason: SuppressionReason::Duplicate,
                ..
            }
        ));
        assert!(matches!(
            only_decision(engine.evaluate_batch(vec![mail], &context(16_000))),
            DispatchDecision::Native { .. }
        ));
    }

    #[test]
    fn caps_the_deduplication_table_at_256_keys() {
        let mut engine = NotificationPolicyEngine::default();
        for index in 1..=300u32 {
            let mail = new_mail(&index.to_string(), None);
            assert!(matches!(
                only_decision(engine.evaluate_batch(vec![mail], &context(index.into()))),
                DispatchDecision::Native { .. }
            ));
        }
        assert_eq!(engine.seen.len(), MAX_DEDUP_KEYS);
    }

    #[test]
    fn folds_more_than_three_new_mail_events_into_one_summary() {
        let events = (1..=4)
            .map(|index| {
                let mut mail = new_mail(&index.to_string(), None);
                mail.thread_id = Some(format!("thread-{index}"));
                mail
            })
            .collect();
        let mut engine = NotificationPolicyEngine::default();
        let decision = only_decision(engine.evaluate_batch(events, &context(1_000)));
        let DispatchDecision::Native { event, deep_link } = decision else {
            panic!("expected one folded native notification");
        };
        assert_eq!(event.title, brand::DISPLAY_NAME);
        assert_eq!(event.body.as_deref(), Some("收到 4 封高优邮件"));
        assert_eq!(deep_link, "zy-mail://view/today");
        assert!(event.thread_id.is_none());
    }

    #[test]
    fn dnd_suppresses_normal_events_but_allows_authentication_alerts() {
        let events = vec![
            new_mail("1", Some("thread-1")),
            event(
                NotificationCategory::DraftApprovalNeeded,
                "待审阅",
                action(NotificationActionType::DraftApprove, Some("dr_abc")),
            ),
            event(
                NotificationCategory::AuthRequired,
                "重新登录",
                action(NotificationActionType::AuthLogin, None),
            ),
        ];
        let mut engine = NotificationPolicyEngine::default();
        let mut ctx = context(1_000);
        ctx.dnd_active = true;
        let decisions = engine.evaluate_batch(events, &ctx);

        assert!(matches!(
            &decisions[0],
            DispatchDecision::Suppressed {
                reason: SuppressionReason::DoNotDisturb,
                ..
            }
        ));
        assert!(matches!(
            &decisions[1],
            DispatchDecision::Suppressed {
                reason: SuppressionReason::DoNotDisturb,
                ..
            }
        ));
        assert!(matches!(decisions[2], DispatchDecision::Native { .. }));
    }

    #[test]
    fn minimal_privacy_hides_sender_subject_and_body_preview() {
        let mut mail = new_mail("1", Some("thread-1"));
        mail.title = "机密主题".to_string();
        mail.subtitle = Some("ceo@example.com".to_string());
        mail.body = Some("不应进入系统通知的正文摘要".to_string());
        let mut engine = NotificationPolicyEngine::default();
        let mut ctx = context(1_000);
        ctx.privacy_mode = NotificationPrivacyMode::Minimal;
        let decision = only_decision(engine.evaluate_batch(vec![mail], &ctx));
        let DispatchDecision::Native { event, .. } = decision else {
            panic!("expected native notification");
        };
        assert_eq!(event.title, brand::DISPLAY_NAME);
        assert_eq!(event.subtitle, None);
        assert_eq!(event.body.as_deref(), Some("收到新邮件"));
        let serialized = serde_json::to_string(&event).unwrap();
        assert!(!serialized.contains("ceo@example.com"));
        assert!(!serialized.contains("机密主题"));
        assert!(!serialized.contains("不应进入系统通知"));
    }

    #[test]
    fn focused_window_uses_an_in_app_toast_instead_of_an_os_banner() {
        let mut ctx = context(1_000);
        ctx.window_focused = true;
        let mut engine = NotificationPolicyEngine::default();
        assert!(matches!(
            only_decision(engine.evaluate_batch(vec![new_mail("1", None)], &ctx)),
            DispatchDecision::InAppToast { .. }
        ));
    }

    #[test]
    fn disabled_notifications_suppress_every_event() {
        let mut ctx = context(1_000);
        ctx.notifications_enabled = false;
        let mut engine = NotificationPolicyEngine::default();
        let decisions = engine.evaluate_batch(
            vec![
                new_mail("1", None),
                event(
                    NotificationCategory::AuthRequired,
                    "重新登录",
                    action(NotificationActionType::AuthLogin, None),
                ),
            ],
            &ctx,
        );
        assert_eq!(decisions.len(), 2);
        assert!(decisions.into_iter().all(|decision| matches!(
            decision,
            DispatchDecision::Suppressed {
                reason: SuppressionReason::NotificationsDisabled,
                ..
            }
        )));
    }

    #[test]
    fn merges_events_from_the_same_thread_and_prefers_approval() {
        let first = new_mail("1", Some("thread-1"));
        let mut approval = event(
            NotificationCategory::DraftApprovalNeeded,
            "草稿待审阅",
            action(NotificationActionType::DraftApprove, Some("dr_abc")),
        );
        approval.thread_id = Some("thread-1".to_string());
        let mut engine = NotificationPolicyEngine::default();
        let decision = only_decision(engine.evaluate_batch(vec![first, approval], &context(1_000)));
        let DispatchDecision::Native { event, .. } = decision else {
            panic!("expected native notification");
        };
        assert_eq!(event.category, NotificationCategory::DraftApprovalNeeded);
    }

    #[test]
    fn rejects_non_whitelisted_deep_link_shapes() {
        let mut mail = new_mail("../../../etc/passwd", None);
        mail.title = "malicious".to_string();
        let mut engine = NotificationPolicyEngine::default();
        assert!(matches!(
            only_decision(engine.evaluate_batch(vec![mail], &context(1_000))),
            DispatchDecision::Suppressed {
                reason: SuppressionReason::InvalidEvent,
                ..
            }
        ));
    }

    #[test]
    fn notification_contract_rejects_unknown_mail_body_fields() {
        let payload = serde_json::json!({
            "schema_version": 1,
            "category": "new_mail",
            "title": "new mail",
            "html_body": "must not be accepted",
            "action": {
                "schema_version": 1,
                "scheme": "zy-mail",
                "action": "open"
            }
        });
        assert!(serde_json::from_value::<NotificationEvent>(payload).is_err());
    }

    #[test]
    fn platform_request_ids_are_stable_and_bounded_for_long_keys() {
        let key = "thread.".repeat(16);
        let first = platform_notification_id(&key);
        let second = platform_notification_id(&key);
        assert_eq!(first, second);
        assert!(first.len() <= 64);
        assert_ne!(first, platform_notification_id(&format!("{key}x")));
    }

    #[test]
    fn context_reads_dnd_enabled_and_privacy_from_preferences() {
        let preferences = DesktopPreferences {
            notifications_enabled: false,
            dnd_until_epoch_ms: Some(2_000),
            notification_privacy_mode: NotificationPrivacyMode::Minimal,
            ..DesktopPreferences::default()
        };
        let context = PolicyContext::from_preferences(&preferences, true, 1_000);
        assert!(!context.notifications_enabled);
        assert!(context.window_focused);
        assert!(context.dnd_active);
        assert_eq!(context.privacy_mode, NotificationPrivacyMode::Minimal);
    }

    #[test]
    fn windows_xml_uses_protocol_activation_and_never_adds_approval_buttons() {
        let mut approval = event(
            NotificationCategory::DraftApprovalNeeded,
            "草稿 & <待审阅>",
            action(NotificationActionType::DraftApprove, Some("dr_abc")),
        );
        approval.body = Some("点击后进入受保护审阅页".to_string());
        let xml = build_windows_toast_xml(&approval, "zy-mail://draft/dr_abc/approve");
        assert!(xml.contains("activationType=\"protocol\""));
        assert!(xml.contains("launch=\"zy-mail://draft/dr_abc/approve\""));
        assert!(xml.contains("草稿 &amp; &lt;待审阅&gt;"));
        assert!(!xml.contains("<actions"));
        assert!(!xml.contains("activationType=\"background\""));
    }
}
