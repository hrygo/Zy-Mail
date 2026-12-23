//! Background Sidecar event subscription and bounded desktop summaries.
//!
//! The Sidecar channel carries counts, safe identifiers and short display
//! summaries only. Mail bodies, attachments and session credentials are
//! rejected before serde projection, and native notification dispatch still
//! goes through the T05 policy engine for DND, privacy, foreground suppression
//! and storm folding.

use crate::badge;
use crate::brand;
use crate::desktop_preferences::DesktopPreferencesState;
use crate::notifications::{
    self, NotificationAction, NotificationActionType, NotificationCategory, NotificationEvent,
    NotificationScheme, PolicyContext, STORM_THRESHOLD,
};
use crate::state_machine::DesktopRuntimeManager;
use serde::Deserialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

pub const DESKTOP_EVENT_SCHEMA_VERSION: u8 = 1;
pub const DSH_DEDUP_WINDOW_MS: u64 = 15_000;
pub const MAX_EVENT_COUNT: u32 = 9_999;
pub const MAX_EVENT_ITEMS: usize = 8;
pub const MAX_READ_THREAD_IDS: usize = 32;
pub const MAX_SUBJECT_CHARS: usize = 160;
pub const MAX_SENDER_CHARS: usize = 120;
pub const MAX_DSH_KEYS: usize = 256;
pub const MAX_RECENT_NOTIFICATION_KEYS: usize = 64;

const MAX_SSE_BUFFER_BYTES: usize = 512 * 1024;
const MAX_CHUNK_BYTES: usize = 1024 * 1024;
const SSE_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const SSE_READ_TIMEOUT: Duration = Duration::from_secs(65);
const RECONNECT_MIN_MS: u64 = 500;
const RECONNECT_MAX_MS: u64 = 5_000;
const MAIN_WINDOW_LABEL: &str = "main";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DesktopCounts {
    pub unread_total: u32,
    pub unread_priority: u32,
    pub awaiting_approvals: u32,
}

impl DesktopCounts {
    fn bounded(self) -> Option<Self> {
        [
            self.unread_total,
            self.unread_priority,
            self.awaiting_approvals,
        ]
        .into_iter()
        .all(|count| count <= MAX_EVENT_COUNT)
        .then_some(self)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopSnapshot {
    pub counts: DesktopCounts,
    pub auth_required: bool,
    pub captured_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MailSummary {
    pub mail_id: Option<String>,
    pub thread_id: Option<String>,
    pub sender: Option<String>,
    pub subject: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DesktopEvent {
    NewMailBatch {
        counts: DesktopCounts,
        count: u32,
        priority_count: u32,
        items: Vec<MailSummary>,
    },
    DraftApprovalNeeded {
        counts: DesktopCounts,
        draft_id: String,
        request_id: Option<String>,
        subject: Option<String>,
        sender: Option<String>,
    },
    DraftResolved {
        counts: DesktopCounts,
        draft_id: String,
        request_id: Option<String>,
        status: String,
    },
    MailRead {
        counts: DesktopCounts,
        read_thread_ids: Vec<String>,
    },
    AuthRequired {
        counts: DesktopCounts,
        reason_code: String,
    },
}

impl DesktopEvent {
    pub fn counts(&self) -> DesktopCounts {
        match self {
            Self::NewMailBatch { counts, .. }
            | Self::DraftApprovalNeeded { counts, .. }
            | Self::DraftResolved { counts, .. }
            | Self::MailRead { counts, .. }
            | Self::AuthRequired { counts, .. } => *counts,
        }
    }

    /// Build the bounded notification events after the privacy/DND policy
    /// layer. `NewMailBatch` arrives already grouped by the Sidecar; batches
    /// larger than the T05 storm threshold are represented as the same single
    /// summary event the policy engine would produce.
    pub fn notification_events(&self) -> Vec<NotificationEvent> {
        match self {
            Self::NewMailBatch {
                count,
                priority_count: _,
                items,
                ..
            } => {
                if *count > STORM_THRESHOLD as u32 {
                    return vec![summary_new_mail_event(*count)];
                }

                let mut events = Vec::with_capacity(*count as usize);
                for item in items.iter().take(*count as usize) {
                    events.push(mail_notification(item));
                }
                while events.len() < *count as usize {
                    events.push(generic_new_mail_event());
                }
                events
            }
            Self::DraftApprovalNeeded {
                draft_id,
                request_id,
                subject,
                sender,
                ..
            } => vec![NotificationEvent {
                schema_version: 1,
                category: NotificationCategory::DraftApprovalNeeded,
                title: "草稿待人工审阅批准".to_string(),
                subtitle: subject.clone(),
                body: sender.clone(),
                thread_id: None,
                silent: false,
                action: notification_action(
                    NotificationActionType::DraftApprove,
                    Some(draft_id),
                    request_id.as_deref(),
                ),
            }],
            Self::AuthRequired { reason_code, .. } => vec![NotificationEvent {
                schema_version: 1,
                category: NotificationCategory::AuthRequired,
                title: "邮箱会话已失效，请重新登录".to_string(),
                subtitle: None,
                body: Some(auth_body(reason_code).to_string()),
                thread_id: None,
                silent: false,
                action: notification_action(NotificationActionType::AuthLogin, None, None),
            }],
            Self::DraftResolved { .. } | Self::MailRead { .. } => Vec::new(),
        }
    }

    pub fn notification_keys(&self) -> Vec<String> {
        self.notification_events()
            .iter()
            .map(notifications::notification_key)
            .collect()
    }
}

fn notification_action(
    action: NotificationActionType,
    target_id: Option<&str>,
    request_id: Option<&str>,
) -> NotificationAction {
    NotificationAction {
        schema_version: 1,
        scheme: NotificationScheme::ZyMail,
        action,
        target_id: target_id.map(str::to_string),
        request_id: request_id.map(str::to_string),
    }
}

fn mail_notification(item: &MailSummary) -> NotificationEvent {
    let title = item
        .subject
        .clone()
        .unwrap_or_else(|| "新邮件".to_string());
    let (action, target_id) = match item.mail_id.as_deref() {
        Some(mail_id) => (NotificationActionType::Mail, Some(mail_id)),
        None => (NotificationActionType::Open, None),
    };
    NotificationEvent {
        schema_version: 1,
        category: NotificationCategory::NewMail,
        title,
        subtitle: item.sender.clone(),
        body: None,
        thread_id: item.thread_id.clone(),
        silent: false,
        action: notification_action(action, target_id, None),
    }
}

fn generic_new_mail_event() -> NotificationEvent {
    NotificationEvent {
        schema_version: 1,
        category: NotificationCategory::NewMail,
        title: "新邮件".to_string(),
        subtitle: None,
        body: None,
        thread_id: None,
        silent: false,
        action: notification_action(NotificationActionType::Open, None, None),
    }
}

fn summary_new_mail_event(count: u32) -> NotificationEvent {
    NotificationEvent {
        schema_version: 1,
        category: NotificationCategory::NewMail,
        title: brand::DISPLAY_NAME.to_string(),
        subtitle: None,
        body: Some(format!("收到 {count} 封高优邮件")),
        thread_id: None,
        silent: false,
        action: notification_action(
            NotificationActionType::View,
            Some("today"),
            None,
        ),
    }
}

fn auth_body(reason_code: &str) -> &'static str {
    match reason_code {
        "interactive_required" => "需要完成一次交互式登录",
        "refresh_failed" | "refresh_invalid" => "会话续期失败，请重新登录",
        "session_rejected" | "session_invalid" => "会话已失效，请重新登录",
        _ => "请在应用内重新登录",
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawSnapshot {
    schema_version: u8,
    #[serde(rename = "type")]
    kind: String,
    unread_total: u32,
    unread_priority: u32,
    awaiting_approvals: u32,
    auth_required: bool,
    captured_at: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawEvent {
    schema_version: u8,
    #[serde(rename = "type")]
    kind: String,
    unread_total: u32,
    unread_priority: u32,
    awaiting_approvals: u32,
    #[serde(default)]
    count: Option<u32>,
    #[serde(default)]
    priority_count: Option<u32>,
    #[serde(default)]
    items: Vec<RawMailSummary>,
    #[serde(default)]
    draft_id: Option<String>,
    #[serde(default)]
    request_id: Option<String>,
    #[serde(default)]
    subject: Option<String>,
    #[serde(default)]
    sender: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    reason_code: Option<String>,
    #[serde(default)]
    read_thread_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawMailSummary {
    #[serde(default)]
    mail_id: Option<String>,
    #[serde(default)]
    thread_id: Option<String>,
    #[serde(default)]
    sender: Option<String>,
    #[serde(default)]
    subject: Option<String>,
}

fn normalized_key(key: &str) -> String {
    key.chars()
        .map(|character| match character {
            '-' | ' ' => '_',
            other => other.to_ascii_lowercase(),
        })
        .collect()
}

fn is_forbidden_key(key: &str) -> bool {
    let key = normalized_key(key);
    key == "html_body"
        || key == "text_body"
        || key == "sid"
        || key == "cookie"
        || key == "cookie_string"
        || key == "token"
        || key == "session_key"
        || key == "password"
        || key.ends_with("_token")
        || key.ends_with("_cookie")
}

fn contains_forbidden_field(value: &Value, depth: usize) -> bool {
    if depth > 8 {
        return true;
    }
    match value {
        Value::Object(map) => map
            .iter()
            .any(|(key, child)| is_forbidden_key(key) || contains_forbidden_field(child, depth + 1)),
        Value::Array(items) => items
            .iter()
            .any(|child| contains_forbidden_field(child, depth + 1)),
        _ => false,
    }
}

fn safe_identifier(value: &str, max_bytes: usize) -> bool {
    !value.is_empty()
        && value.len() <= max_bytes
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn valid_draft_id(value: &str) -> bool {
    value
        .strip_prefix("dr_")
        .is_some_and(|rest| !rest.is_empty() && rest.len() <= 120 && safe_identifier(rest, 120))
}

fn valid_mail_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 18
        && !value.starts_with('0')
        && value.bytes().all(|byte| byte.is_ascii_digit())
}

fn valid_reason_code(value: &str) -> bool {
    if value.is_empty() || value.len() > 64 {
        return false;
    }
    let mut chars = value.chars();
    let first = chars.next().unwrap_or_default();
    first.is_ascii_lowercase()
        && chars.all(|character| character.is_ascii_lowercase()
            || character.is_ascii_digit()
            || character == '_')
}

fn valid_text(value: &Option<String>, limit: usize) -> bool {
    match value.as_deref() {
        Some(text) => text.chars().count() <= limit,
        None => true,
    }
}

fn parse_snapshot_value(value: Value) -> Option<DesktopSnapshot> {
    if contains_forbidden_field(&value, 0) {
        return None;
    }
    let raw: RawSnapshot = serde_json::from_value(value).ok()?;
    if raw.schema_version != DESKTOP_EVENT_SCHEMA_VERSION
        || raw.kind != "desktop_snapshot"
        || raw.captured_at.is_empty()
        || raw.captured_at.len() > 64
    {
        return None;
    }
    let counts = DesktopCounts {
        unread_total: raw.unread_total,
        unread_priority: raw.unread_priority,
        awaiting_approvals: raw.awaiting_approvals,
    }
    .bounded()?;
    Some(DesktopSnapshot {
        counts,
        auth_required: raw.auth_required,
        captured_at: raw.captured_at,
    })
}

fn parse_event_value(value: Value) -> Option<DesktopEvent> {
    if contains_forbidden_field(&value, 0) {
        return None;
    }
    let raw: RawEvent = serde_json::from_value(value).ok()?;
    if raw.schema_version != DESKTOP_EVENT_SCHEMA_VERSION {
        return None;
    }
    let counts = DesktopCounts {
        unread_total: raw.unread_total,
        unread_priority: raw.unread_priority,
        awaiting_approvals: raw.awaiting_approvals,
    }
    .bounded()?;

    match raw.kind.as_str() {
        "new_mail_batch" => {
            let count = raw.count?;
            if count == 0 || count > MAX_EVENT_COUNT {
                return None;
            }
            let priority_count = raw.priority_count.unwrap_or(0);
            if priority_count > count || raw.items.len() > MAX_EVENT_ITEMS {
                return None;
            }
            let mut items = Vec::with_capacity(raw.items.len());
            for item in raw.items {
                if item
                    .mail_id
                    .as_deref()
                    .is_some_and(|value| !valid_mail_id(value))
                    || item
                        .thread_id
                        .as_deref()
                        .is_some_and(|value| !safe_identifier(value, 128))
                    || !valid_text(&item.sender, MAX_SENDER_CHARS)
                    || !valid_text(&item.subject, MAX_SUBJECT_CHARS)
                {
                    return None;
                }
                items.push(MailSummary {
                    mail_id: item.mail_id,
                    thread_id: item.thread_id,
                    sender: item.sender,
                    subject: item.subject,
                });
            }
            Some(DesktopEvent::NewMailBatch {
                counts,
                count,
                priority_count,
                items,
            })
        }
        "draft_approval_needed" => {
            let draft_id = raw.draft_id?;
            if !valid_draft_id(&draft_id)
                || raw
                    .request_id
                    .as_deref()
                    .is_some_and(|value| !safe_identifier(value, 128))
                || !valid_text(&raw.subject, MAX_SUBJECT_CHARS)
                || !valid_text(&raw.sender, MAX_SENDER_CHARS)
            {
                return None;
            }
            Some(DesktopEvent::DraftApprovalNeeded {
                counts,
                draft_id,
                request_id: raw.request_id,
                subject: raw.subject,
                sender: raw.sender,
            })
        }
        "draft_resolved" => {
            let draft_id = raw.draft_id?;
            let status = raw.status?;
            if !valid_draft_id(&draft_id)
                || raw
                    .request_id
                    .as_deref()
                    .is_some_and(|value| !safe_identifier(value, 128))
                || !matches!(
                    status.as_str(),
                    "approved"
                        | "rejected"
                        | "revoked"
                        | "expired"
                        | "consumed"
                        | "resolved"
                        | "cancelled"
                        | "sent"
                )
            {
                return None;
            }
            Some(DesktopEvent::DraftResolved {
                counts,
                draft_id,
                request_id: raw.request_id,
                status,
            })
        }
        "mail_read" => {
            if raw.read_thread_ids.len() > MAX_READ_THREAD_IDS
                || raw
                    .read_thread_ids
                    .iter()
                    .any(|value| !safe_identifier(value, 128))
            {
                return None;
            }
            let mut unique = HashSet::new();
            let read_thread_ids = raw
                .read_thread_ids
                .into_iter()
                .filter(|value| unique.insert(value.clone()))
                .collect();
            Some(DesktopEvent::MailRead {
                counts,
                read_thread_ids,
            })
        }
        "auth_required" => {
            let reason_code = raw.reason_code?;
            if !valid_reason_code(&reason_code) {
                return None;
            }
            Some(DesktopEvent::AuthRequired {
                counts,
                reason_code,
            })
        }
        _ => None,
    }
}

pub fn parse_desktop_snapshot(raw: &str) -> Option<DesktopSnapshot> {
    let value: Value = serde_json::from_str(raw).ok()?;
    parse_snapshot_value(value)
}

pub fn parse_desktop_event(raw: &str) -> Option<DesktopEvent> {
    let value: Value = serde_json::from_str(raw).ok()?;
    parse_event_value(value)
}

#[derive(Debug, Default)]
pub struct DshDedupTable {
    seen: HashMap<String, u64>,
    suppress_all_new_mail_until: u64,
}

impl DshDedupTable {
    pub fn suppress_draft(&mut self, draft_id: &str, now_ms: u64) {
        self.insert(format!("draft:{draft_id}"), now_ms);
    }

    pub fn suppress_thread(&mut self, thread_id: &str, now_ms: u64) {
        self.insert(format!("thread:{thread_id}"), now_ms);
    }

    pub fn suppress_focus(&mut self, now_ms: u64) {
        self.suppress_all_new_mail_until = now_ms.saturating_add(DSH_DEDUP_WINDOW_MS);
        self.insert("focus".to_string(), now_ms);
    }

    fn insert(&mut self, key: String, now_ms: u64) {
        let cutoff = now_ms.saturating_sub(DSH_DEDUP_WINDOW_MS);
        self.seen.retain(|_, seen_at| *seen_at > cutoff);
        self.seen.insert(key, now_ms);
        while self.seen.len() > MAX_DSH_KEYS {
            let Some(oldest) = self
                .seen
                .iter()
                .min_by_key(|(_, seen_at)| **seen_at)
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            self.seen.remove(&oldest);
        }
    }

    fn active(&self, key: &str, now_ms: u64) -> bool {
        self.seen
            .get(key)
            .is_some_and(|seen_at| now_ms.saturating_sub(*seen_at) < DSH_DEDUP_WINDOW_MS)
    }

    pub fn suppresses(&self, event: &DesktopEvent, now_ms: u64) -> bool {
        match event {
            DesktopEvent::DraftApprovalNeeded { draft_id, .. } => {
                self.active(&format!("draft:{draft_id}"), now_ms)
            }
            DesktopEvent::NewMailBatch { items, .. } => {
                now_ms < self.suppress_all_new_mail_until
                    || items.iter().any(|item| {
                        item.thread_id
                            .as_deref()
                            .is_some_and(|thread_id| {
                                self.active(&format!("thread:{thread_id}"), now_ms)
                            })
                    })
            }
            _ => false,
        }
    }
}

#[derive(Debug, Default)]
struct RuntimeEventState {
    counts: DesktopCounts,
    auth_required: bool,
    recent_keys: VecDeque<(String, u64)>,
}

#[derive(Debug, Default)]
pub struct DesktopEventRuntimeState {
    inner: Mutex<RuntimeEventState>,
    dsh_dedupe: Mutex<DshDedupTable>,
}

impl DesktopEventRuntimeState {
    pub fn counts(&self) -> DesktopCounts {
        self.inner
            .lock()
            .map(|state| state.counts)
            .unwrap_or_default()
    }

    pub fn auth_required(&self) -> bool {
        self.inner
            .lock()
            .map(|state| state.auth_required)
            .unwrap_or(false)
    }

    pub fn captured_snapshot(&self) -> (DesktopCounts, bool) {
        self.inner
            .lock()
            .map(|state| (state.counts, state.auth_required))
            .unwrap_or_default()
    }

    fn update_counts(&self, counts: DesktopCounts) {
        if let Ok(mut state) = self.inner.lock() {
            state.counts = counts;
        }
    }

    fn update_snapshot(&self, counts: DesktopCounts, auth_required: bool) -> bool {
        if let Ok(mut state) = self.inner.lock() {
            let previous_auth = state.auth_required;
            state.counts = counts;
            state.auth_required = auth_required;
            return previous_auth;
        }
        false
    }

    fn track_notification_keys(&self, keys: &[String], now_ms: u64) {
        if let Ok(mut state) = self.inner.lock() {
            let cutoff = now_ms.saturating_sub(DSH_DEDUP_WINDOW_MS);
            state
                .recent_keys
                .retain(|(_, seen_at)| *seen_at > cutoff);
            for key in keys {
                state.recent_keys.push_back((key.clone(), now_ms));
            }
            while state.recent_keys.len() > MAX_RECENT_NOTIFICATION_KEYS {
                state.recent_keys.pop_front();
            }
        }
    }

    fn recent_notification_keys(&self, now_ms: u64) -> Vec<String> {
        let cutoff = now_ms.saturating_sub(DSH_DEDUP_WINDOW_MS);
        let Some(state) = self.inner.lock().ok() else {
            return Vec::new();
        };
        let mut seen = HashSet::new();
        state
            .recent_keys
            .iter()
            .filter(|(_, seen_at)| *seen_at > cutoff)
            .filter(|(key, _)| seen.insert(key.clone()))
            .map(|(key, _)| key.clone())
            .collect()
    }

    pub fn record_dsh_draft_open(&self, draft_id: &str, now_ms: u64) {
        if let Ok(mut table) = self.dsh_dedupe.lock() {
            table.suppress_draft(draft_id, now_ms);
        }
    }

    pub fn record_dsh_thread_focus(&self, thread_id: &str, now_ms: u64) {
        if let Ok(mut table) = self.dsh_dedupe.lock() {
            table.suppress_thread(thread_id, now_ms);
        }
    }

    pub fn record_dsh_focus_window(&self, now_ms: u64) {
        if let Ok(mut table) = self.dsh_dedupe.lock() {
            table.suppress_focus(now_ms);
        }
    }

    fn should_suppress(&self, event: &DesktopEvent, now_ms: u64) -> bool {
        self.dsh_dedupe
            .lock()
            .map(|table| table.suppresses(event, now_ms))
            .unwrap_or(false)
    }

    pub fn recent_keys_for_dismissal(&self, now_ms: u64) -> Vec<String> {
        self.recent_notification_keys(now_ms)
    }
}

fn apply_badge_for_counts(app: &AppHandle, counts: DesktopCounts) {
    let preferences = app.state::<DesktopPreferencesState>();
    let (mode, dnd_active) = match preferences.inner.lock() {
        Ok(guard) => (
            guard.badge_mode,
            guard.dnd_until_epoch_ms.is_some() && preferences.is_dnd_active(crate::ipc_server::now_epoch_ms()),
        ),
        Err(_) => return,
    };
    let effective = badge::compute_effective_badge(
        mode,
        dnd_active,
        counts.unread_priority,
        counts.unread_total,
        counts.awaiting_approvals,
    );
    badge::apply_badge(app, effective);
}

fn notification_context(app: &AppHandle, now_ms: u64) -> PolicyContext {
    let preferences = app.state::<DesktopPreferencesState>();
    let snapshot = preferences
        .inner
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or_default();
    let window_focused = app
        .get_webview_window(MAIN_WINDOW_LABEL)
        .and_then(|window| window.is_focused().ok())
        .unwrap_or(false);
    PolicyContext::from_preferences(&snapshot, window_focused, now_ms)
}

async fn handle_snapshot(app: &AppHandle, snapshot: DesktopSnapshot, now_ms: u64) {
    let previous_auth = app
        .state::<DesktopEventRuntimeState>()
        .update_snapshot(snapshot.counts, snapshot.auth_required);
    apply_badge_for_counts(app, snapshot.counts);
    if snapshot.auth_required && !previous_auth {
        let event = DesktopEvent::AuthRequired {
            counts: snapshot.counts,
            reason_code: "session_invalid".to_string(),
        };
        dispatch_notification_event(app, &event, now_ms).await;
    }
}

async fn handle_desktop_event(app: &AppHandle, event: DesktopEvent, now_ms: u64) {
    let runtime_state = app.state::<DesktopEventRuntimeState>();
    runtime_state.update_counts(event.counts());
    apply_badge_for_counts(app, event.counts());

    if runtime_state.should_suppress(&event, now_ms) {
        dismiss_event_notifications(app, &event).await;
        return;
    }

    match &event {
        DesktopEvent::MailRead {
            read_thread_ids, ..
        } => {
            dismiss_notification_keys(
                app,
                read_thread_ids
                    .iter()
                    .cloned()
                    .chain(std::iter::once("new_mail".to_string()))
                    .collect(),
            )
            .await;
        }
        DesktopEvent::DraftResolved { draft_id, .. } => {
            dismiss_notification_keys(app, vec![draft_id.clone()]).await;
        }
        _ => {}
    }

    if !event.notification_events().is_empty() {
        dispatch_notification_event(app, &event, now_ms).await;
    }
}

async fn dispatch_notification_event(app: &AppHandle, event: &DesktopEvent, now_ms: u64) {
    let notification_events = event.notification_events();
    if notification_events.is_empty() {
        return;
    }
    app.state::<DesktopEventRuntimeState>()
        .track_notification_keys(&event.notification_keys(), now_ms);
    let context = notification_context(app, now_ms);
    app.state::<notifications::NotificationEngineState>()
        .dispatch_batch(app, notification_events, &context)
        .await;
}

async fn dismiss_event_notifications(app: &AppHandle, event: &DesktopEvent) {
    match event {
        DesktopEvent::DraftApprovalNeeded { draft_id, .. } => {
            dismiss_notification_keys(app, vec![draft_id.clone()]).await;
        }
        DesktopEvent::NewMailBatch { items, .. } => {
            let mut keys = vec!["new_mail".to_string()];
            keys.extend(
                items
                    .iter()
                    .filter_map(|item| item.thread_id.clone()),
            );
            dismiss_notification_keys(app, keys).await;
        }
        _ => {}
    }
}

async fn dismiss_notification_keys(app: &AppHandle, keys: Vec<String>) {
    let valid: Vec<String> = keys
        .into_iter()
        .filter(|key| safe_identifier(key, notifications::MAX_NOTIFICATION_KEY_BYTES))
        .collect();
    if valid.is_empty() {
        return;
    }
    app.state::<notifications::NotificationEngineState>()
        .dismiss(app, &valid)
        .await;
}

/// Re-apply the current policy suppression window when DSH asks the native app
/// to focus or open a review target. Existing matching notifications are
/// withdrawn by the IPC handler through [`DesktopEventRuntimeState`].
pub fn suppress_for_desktop_ipc(
    app: &AppHandle,
    action: &str,
    draft_id: Option<&str>,
    thread_id: Option<&str>,
    now_ms: u64,
) -> Vec<String> {
    let state = app.state::<DesktopEventRuntimeState>();
    match action {
        "draft_open_review" => {
            if let Some(draft_id) = draft_id {
                state.record_dsh_draft_open(draft_id, now_ms);
                return vec![draft_id.to_string()];
            }
        }
        "focus_window" => {
            state.record_dsh_focus_window(now_ms);
            if let Some(thread_id) = thread_id {
                state.record_dsh_thread_focus(thread_id, now_ms);
            }
            return state.recent_keys_for_dismissal(now_ms);
        }
        _ => {}
    }
    Vec::new()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseFrame {
    pub event: String,
    pub data: String,
}

fn find_frame_end(buffer: &[u8]) -> Option<(usize, usize)> {
    let lf = buffer
        .windows(2)
        .position(|window| window == b"\n\n")
        .map(|position| (position, 2));
    let crlf = buffer
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .map(|position| (position, 4));
    match (lf, crlf) {
        (Some(left), Some(right)) => Some(if left.0 <= right.0 { left } else { right }),
        (Some(found), None) | (None, Some(found)) => Some(found),
        (None, None) => None,
    }
}

fn decode_sse_frame(frame: &[u8]) -> Option<SseFrame> {
    let text = std::str::from_utf8(frame).ok()?;
    let mut event = "message".to_string();
    let mut data = String::new();
    for raw_line in text.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if line.is_empty() || line.starts_with(':') {
            continue;
        }
        if let Some(value) = line.strip_prefix("event:") {
            event = value.trim_start_matches(' ').to_string();
        } else if let Some(value) = line.strip_prefix("data:") {
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(value.strip_prefix(' ').unwrap_or(value));
        }
    }
    (!data.is_empty()).then_some(SseFrame { event, data })
}

pub fn take_sse_frames(buffer: &mut Vec<u8>) -> Vec<SseFrame> {
    let mut frames = Vec::new();
    while let Some((index, delimiter_len)) = find_frame_end(buffer) {
        let frame = buffer[..index].to_vec();
        buffer.drain(..index + delimiter_len);
        if let Some(decoded) = decode_sse_frame(&frame) {
            frames.push(decoded);
        }
    }
    frames
}

#[derive(Debug, Default)]
pub struct ChunkedBodyDecoder {
    pending: Vec<u8>,
    complete: bool,
}

fn find_crlf(bytes: &[u8]) -> Option<usize> {
    bytes.windows(2).position(|window| window == b"\r\n")
}

impl ChunkedBodyDecoder {
    pub fn push(&mut self, bytes: &[u8]) -> Result<Vec<u8>, &'static str> {
        if self.complete {
            return Ok(Vec::new());
        }
        self.pending.extend_from_slice(bytes);
        let mut decoded = Vec::new();
        loop {
            let Some(line_end) = find_crlf(&self.pending) else {
                if self.pending.len() > 64 {
                    return Err("CHUNK_HEADER_TOO_LONG");
                }
                break;
            };
            let line = std::str::from_utf8(&self.pending[..line_end])
                .map_err(|_| "CHUNK_HEADER_INVALID")?;
            let size_text = line.split(';').next().unwrap_or("").trim();
            let size = usize::from_str_radix(size_text, 16).map_err(|_| "CHUNK_HEADER_INVALID")?;
            if size > MAX_CHUNK_BYTES {
                return Err("CHUNK_TOO_LARGE");
            }
            if size == 0 {
                if self.pending.len() < line_end + 4 {
                    break;
                }
                if &self.pending[line_end + 2..line_end + 4] != b"\r\n" {
                    return Err("CHUNK_TERMINATOR_INVALID");
                }
                self.pending.drain(..line_end + 4);
                self.complete = true;
                break;
            }
            let total = line_end + 2 + size + 2;
            if self.pending.len() < total {
                break;
            }
            if &self.pending[line_end + 2 + size..total] != b"\r\n" {
                return Err("CHUNK_TERMINATOR_INVALID");
            }
            decoded.extend_from_slice(&self.pending[line_end + 2..line_end + 2 + size]);
            self.pending.drain(..total);
        }
        Ok(decoded)
    }
}

async fn read_sse_response(app: &AppHandle, port: u16, local_api_token: &str) -> Result<(), &'static str> {
    let address = format!("127.0.0.1:{port}");
    let mut stream = tokio::time::timeout(SSE_CONNECT_TIMEOUT, TcpStream::connect(&address))
        .await
        .map_err(|_| "SSE_CONNECT_TIMEOUT")?
        .map_err(|_| "SSE_CONNECT_FAILED")?;
    let request = format!(
        "GET /api/events HTTP/1.1\r\nHost: {address}\r\nAccept: text/event-stream\r\nx-coremail-local-token: {local_api_token}\r\nx-zymail-ui: 1\r\nConnection: keep-alive\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .await
        .map_err(|_| "SSE_REQUEST_FAILED")?;

    let mut reader = BufReader::new(stream);
    let mut status_line = String::new();
    reader
        .read_line(&mut status_line)
        .await
        .map_err(|_| "SSE_HEADER_FAILED")?;
    if !status_line.starts_with("HTTP/1.1 200") && !status_line.starts_with("HTTP/1.0 200") {
        return Err("SSE_AUTH_OR_UNAVAILABLE");
    }
    let mut chunked = false;
    loop {
        let mut header = String::new();
        reader
            .read_line(&mut header)
            .await
            .map_err(|_| "SSE_HEADER_FAILED")?;
        if header == "\r\n" || header == "\n" || header.is_empty() {
            break;
        }
        if header.to_ascii_lowercase().starts_with("transfer-encoding:")
            && header.to_ascii_lowercase().contains("chunked")
        {
            chunked = true;
        }
    }

    let mut decoder = ChunkedBodyDecoder::default();
    let mut frame_buffer = Vec::new();
    let mut bytes = [0u8; 8_192];
    loop {
        let read = tokio::time::timeout(SSE_READ_TIMEOUT, reader.read(&mut bytes))
            .await
            .map_err(|_| "SSE_READ_TIMEOUT")?
            .map_err(|_| "SSE_READ_FAILED")?;
        if read == 0 {
            return Err("SSE_CLOSED");
        }
        let decoded = if chunked {
            decoder.push(&bytes[..read])?
        } else {
            bytes[..read].to_vec()
        };
        frame_buffer.extend(decoded);
        if frame_buffer.len() > MAX_SSE_BUFFER_BYTES {
            return Err("SSE_FRAME_TOO_LARGE");
        }
        for frame in take_sse_frames(&mut frame_buffer) {
            let now_ms = crate::ipc_server::now_epoch_ms();
            match frame.event.as_str() {
                "desktop_snapshot" => {
                    if let Some(snapshot) = parse_desktop_snapshot(&frame.data) {
                        handle_snapshot(app, snapshot, now_ms).await;
                    }
                }
                "desktop_event" => {
                    if let Some(event) = parse_desktop_event(&frame.data) {
                        handle_desktop_event(app, event, now_ms).await;
                    }
                }
                _ => {}
            }
        }
    }
}

pub fn spawn_background_subscriber(
    app: AppHandle,
    runtime: DesktopRuntimeManager,
) -> tokio::task::JoinHandle<()> {
    // `setup` runs on the main thread without a Tokio reactor context, so
    // spawning through `tokio::spawn` panics the whole app at launch. Spawn
    // through Tauri's managed runtime handle instead; it enters the runtime
    // before creating the task.
    tauri::async_runtime::handle().inner().spawn(async move {
        let mut reconnect_delay_ms = RECONNECT_MIN_MS;
        loop {
            let Some(connection) = runtime.background_connection() else {
                tokio::time::sleep(Duration::from_millis(reconnect_delay_ms)).await;
                reconnect_delay_ms = (reconnect_delay_ms * 2).min(RECONNECT_MAX_MS);
                continue;
            };
            let started_at = std::time::Instant::now();
            match read_sse_response(&app, connection.port, &connection.local_api_token).await {
                Ok(()) => {
                    tracing::info!(code = "DESKTOP_EVENT_STREAM_ENDED", "desktop event stream ended");
                }
                Err(code) => {
                    tracing::warn!(code, "desktop event stream unavailable; retrying");
                }
            }
            if started_at.elapsed() >= Duration::from_secs(30) {
                reconnect_delay_ms = RECONNECT_MIN_MS;
            }
            tokio::time::sleep(Duration::from_millis(reconnect_delay_ms)).await;
            reconnect_delay_ms = (reconnect_delay_ms * 2).min(RECONNECT_MAX_MS);
        }
    })
}

#[derive(Default)]
pub struct DesktopEventSubscriptionState {
    handle: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl DesktopEventSubscriptionState {
    pub fn start(&self, app: AppHandle, runtime: DesktopRuntimeManager) {
        let Ok(mut guard) = self.handle.lock() else {
            return;
        };
        if guard.as_ref().is_some_and(|handle| !handle.is_finished()) {
            return;
        }
        *guard = Some(spawn_background_subscriber(app, runtime));
    }

    pub fn stop(&self) {
        if let Ok(mut guard) = self.handle.lock() {
            if let Some(handle) = guard.take() {
                handle.abort();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn event_parser_rejects_mail_bodies_and_credentials() {
        for forbidden in [
            r#""html_body":"secret""#,
            r#""text_body":"secret""#,
            r#""sid":"secret""#,
            r#""cookie":"secret""#,
            r#""token":"secret""#,
            r#""nested":{"session_token":"secret"}"#,
        ] {
            let raw = format!(
                r#"{{"schema_version":1,"type":"mail_read","unread_total":1,"unread_priority":0,"awaiting_approvals":0,{forbidden}}}"#
            );
            assert!(parse_desktop_event(&raw).is_none(), "accepted {forbidden}");
        }
    }

    #[test]
    fn new_mail_batch_builds_safe_notifications_and_storm_summary() {
        let raw = r#"{
          "schema_version":1,
          "type":"new_mail_batch",
          "count":2,
          "priority_count":1,
          "unread_total":2,
          "unread_priority":1,
          "awaiting_approvals":0,
          "items":[
            {"mail_id":"41","thread_id":"thr_41","sender":"客户甲","subject":"请确认合同"},
            {"mail_id":"42","subject":"付款安排"}
          ]
        }"#;
        let event = parse_desktop_event(raw).unwrap();
        let built = event.notification_events();
        assert_eq!(built.len(), 2);
        assert_eq!(built[0].category, NotificationCategory::NewMail);
        assert_eq!(built[0].title, "请确认合同");
        assert_eq!(built[0].subtitle.as_deref(), Some("客户甲"));
        assert_eq!(built[0].thread_id.as_deref(), Some("thr_41"));
        assert_eq!(built[0].action.target_id.as_deref(), Some("41"));
        assert_eq!(built[1].action.target_id.as_deref(), Some("42"));

        let storm = parse_desktop_event(r#"{
          "schema_version":1,
          "type":"new_mail_batch",
          "count":10,
          "priority_count":10,
          "unread_total":10,
          "unread_priority":10,
          "awaiting_approvals":0,
          "items":[]
        }"#).unwrap();
        let summary = storm.notification_events();
        assert_eq!(summary.len(), 1);
        assert_eq!(summary[0].title, brand::DISPLAY_NAME);
        assert_eq!(summary[0].body.as_deref(), Some("收到 10 封高优邮件"));
        assert_eq!(summary[0].action.target_id.as_deref(), Some("today"));
    }

    #[test]
    fn approval_event_only_routes_to_review_and_never_carries_body() {
        let event = parse_desktop_event(r#"{
          "schema_version":1,
          "type":"draft_approval_needed",
          "unread_total":3,
          "unread_priority":1,
          "awaiting_approvals":1,
          "draft_id":"dr_review_1",
          "request_id":"req_review_1",
          "subject":"回复客户报价"
        }"#).unwrap();
        let notifications = event.notification_events();
        assert_eq!(notifications.len(), 1);
        assert_eq!(
            notifications[0].action.action,
            NotificationActionType::DraftApprove
        );
        assert_eq!(
            notifications[0].action.target_id.as_deref(),
            Some("dr_review_1")
        );
        assert_eq!(notifications[0].action.request_id.as_deref(), Some("req_review_1"));
        assert!(!serde_json::to_string(&notifications[0])
            .unwrap()
            .contains("html_body"));
    }

    #[test]
    fn dsh_dedupe_blocks_draft_and_new_mail_for_fifteen_seconds_only() {
        let draft = parse_desktop_event(r#"{
          "schema_version":1,"type":"draft_approval_needed",
          "unread_total":1,"unread_priority":0,"awaiting_approvals":1,
          "draft_id":"dr_abc"
        }"#).unwrap();
        let mut table = DshDedupTable::default();
        table.suppress_draft("dr_abc", 1_000);
        assert!(table.suppresses(&draft, 1_000));
        assert!(table.suppresses(&draft, 15_999));
        assert!(!table.suppresses(&draft, 16_000));

        let mail = parse_desktop_event(r#"{
          "schema_version":1,"type":"new_mail_batch",
          "count":1,"priority_count":0,
          "unread_total":1,"unread_priority":0,"awaiting_approvals":0,
          "items":[{"mail_id":"1","thread_id":"thr_1","subject":"Hello"}]
        }"#).unwrap();
        table.suppress_focus(20_000);
        assert!(table.suppresses(&mail, 20_000));
        assert!(table.suppresses(&mail, 34_999));
        assert!(!table.suppresses(&mail, 35_000));
    }

    #[test]
    fn chunked_decoder_handles_split_headers_data_and_terminator() {
        let payload = b"event: desktop_event\ndata: {\"ok\":true}\n\n";
        let framed = format!("{:x}\r\n{}\r\n0\r\n\r\n", payload.len(), String::from_utf8_lossy(payload));
        let bytes = framed.as_bytes();
        let splits = [1, 5, 11, 19, 37];
        let mut decoder = ChunkedBodyDecoder::default();
        let mut output = Vec::new();
        let mut start = 0;
        for end in splits.into_iter().filter(|end| *end < bytes.len()).chain(std::iter::once(bytes.len())) {
            if end <= start {
                continue;
            }
            output.extend(decoder.push(&bytes[start..end]).unwrap());
            start = end;
        }
        assert_eq!(output, payload);
        let mut frames = output;
        let frames = take_sse_frames(&mut frames);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].event, "desktop_event");
        assert_eq!(frames[0].data, "{\"ok\":true}");
    }

    #[test]
    fn sse_parser_ignores_heartbeats_and_combines_multiline_data() {
        let mut buffer = b": heartbeat\n\nevent: desktop_event\ndata: {\ndata: \"ok\":true\ndata: }\n\n".to_vec();
        let frames = take_sse_frames(&mut buffer);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].data, "{\n\"ok\":true\n}");
        assert!(buffer.is_empty());
    }

    #[test]
    fn unicode_text_limits_follow_char_not_byte_counts() {
        let subject = "中".repeat(MAX_SUBJECT_CHARS);
        let raw = serde_json::json!({
            "schema_version": 1,
            "type": "draft_approval_needed",
            "unread_total": 0,
            "unread_priority": 0,
            "awaiting_approvals": 1,
            "draft_id": "dr_unicode",
            "subject": subject,
        });
        let event = parse_event_value(raw).unwrap();
        let notifications = event.notification_events();
        assert_eq!(
            notifications[0].subtitle.as_deref().unwrap().chars().count(),
            MAX_SUBJECT_CHARS
        );
    }
}
