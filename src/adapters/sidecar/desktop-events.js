import { isCoremailSessionRejection } from "../../domain/auth/session.js";

export const DESKTOP_EVENT_SCHEMA_VERSION = 1;
export const DESKTOP_EVENT_TYPES = Object.freeze([
  "new_mail_batch",
  "draft_approval_needed",
  "draft_resolved",
  "mail_read",
  "auth_required",
]);

export const MAX_DESKTOP_EVENT_ITEMS = 8;
export const MAX_DESKTOP_EVENT_COUNT = 9_999;
export const MAX_DESKTOP_EVENT_SUBJECT_CHARS = 160;
export const MAX_DESKTOP_EVENT_SENDER_CHARS = 120;

const DRAFT_RESOLVED_STATUSES = new Set([
  "approved",
  "rejected",
  "revoked",
  "expired",
  "consumed",
  "resolved",
  "cancelled",
  "sent",
]);
const AUTH_REASON_BY_ERROR = new Map([
  ["interactive-required", "interactive_required"],
  ["refresh-failed", "refresh_failed"],
  ["refresh-invalid", "refresh_invalid"],
]);
const SAFE_IDENTIFIER = /^[A-Za-z0-9._-]{1,128}$/u;
const SAFE_DRAFT_ID = /^dr_[A-Za-z0-9_-]{1,120}$/u;
const SAFE_MAIL_ID = /^[1-9]\d{0,17}$/u;

function forbiddenKey(key) {
  const normalized = String(key || "").replace(/[-\s]/g, "_").toLowerCase();
  return normalized === "html_body"
    || normalized === "text_body"
    || normalized === "sid"
    || normalized === "cookie"
    || normalized === "cookie_string"
    || normalized === "token"
    || normalized === "session_key"
    || normalized === "password"
    || normalized.endsWith("_token")
    || normalized.endsWith("_cookie");
}

function containsForbiddenField(value, depth = 0) {
  if (depth > 8 || value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => containsForbiddenField(item, depth + 1));
  return Object.entries(value).some(([key, child]) => forbiddenKey(key) || containsForbiddenField(child, depth + 1));
}

function charSlice(value, limit) {
  return Array.from(String(value ?? "")).slice(0, limit).join("");
}

function safeText(value, limit) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return charSlice(trimmed, limit);
}

function safeIdentifier(value, { draft = false } = {}) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || !(draft ? SAFE_DRAFT_ID : SAFE_IDENTIFIER).test(trimmed)) return null;
  return trimmed;
}

function countValue(value) {
  const count = Number(value);
  if (!Number.isFinite(count)) return 0;
  return Math.max(0, Math.min(MAX_DESKTOP_EVENT_COUNT, Math.trunc(count)));
}

function timestamp(clock) {
  const value = clock();
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString();
}

function countsFrom(raw = {}) {
  return {
    unread_total: countValue(raw.unread_total),
    unread_priority: countValue(raw.unread_priority),
    awaiting_approvals: countValue(raw.awaiting_approvals),
  };
}

function mailItem(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const output = {};
  const mailId = typeof raw.mail_id === "string" && SAFE_MAIL_ID.test(raw.mail_id)
    ? raw.mail_id
    : null;
  const threadId = safeIdentifier(raw.thread_id);
  const sender = safeText(raw.sender, MAX_DESKTOP_EVENT_SENDER_CHARS);
  const subject = safeText(raw.subject, MAX_DESKTOP_EVENT_SUBJECT_CHARS);
  if (mailId) output.mail_id = mailId;
  if (threadId) output.thread_id = threadId;
  if (sender) output.sender = sender;
  if (subject) output.subject = subject;
  return Object.keys(output).length > 0 ? output : null;
}

/**
 * Strictly project one desktop event onto the internal summary contract.
 *
 * The implementation is allowlist-based by construction. Any object carrying
 * a credential or mail-body key is rejected before projection, so a caller
 * cannot accidentally turn this channel into a second mail-content path.
 */
export function normalizeDesktopEvent(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (containsForbiddenField(raw)) return null;
  if (!DESKTOP_EVENT_TYPES.includes(raw.type)) return null;

  const counts = countsFrom(raw);
  switch (raw.type) {
    case "new_mail_batch": {
      const count = countValue(raw.count);
      if (count < 1) return null;
      const items = (Array.isArray(raw.items) ? raw.items : [])
        .map(mailItem)
        .filter(Boolean)
        .slice(0, MAX_DESKTOP_EVENT_ITEMS);
      return {
        schema_version: DESKTOP_EVENT_SCHEMA_VERSION,
        type: raw.type,
        count,
        priority_count: Math.min(count, countValue(raw.priority_count)),
        ...counts,
        items,
      };
    }
    case "draft_approval_needed": {
      const draftId = safeIdentifier(raw.draft_id, { draft: true });
      if (!draftId) return null;
      const requestId = safeIdentifier(raw.request_id);
      const subject = safeText(raw.subject, MAX_DESKTOP_EVENT_SUBJECT_CHARS);
      const sender = safeText(raw.sender, MAX_DESKTOP_EVENT_SENDER_CHARS);
      return {
        schema_version: DESKTOP_EVENT_SCHEMA_VERSION,
        type: raw.type,
        draft_id: draftId,
        ...(requestId ? { request_id: requestId } : {}),
        ...(subject ? { subject } : {}),
        ...(sender ? { sender } : {}),
        ...counts,
      };
    }
    case "draft_resolved": {
      const draftId = safeIdentifier(raw.draft_id, { draft: true });
      if (!draftId) return null;
      const requestId = safeIdentifier(raw.request_id);
      const status = typeof raw.status === "string" && DRAFT_RESOLVED_STATUSES.has(raw.status)
        ? raw.status
        : "resolved";
      return {
        schema_version: DESKTOP_EVENT_SCHEMA_VERSION,
        type: raw.type,
        draft_id: draftId,
        ...(requestId ? { request_id: requestId } : {}),
        status,
        ...counts,
      };
    }
    case "mail_read":
      return {
        schema_version: DESKTOP_EVENT_SCHEMA_VERSION,
        type: raw.type,
        ...counts,
        read_thread_ids: Array.isArray(raw.read_thread_ids)
          ? [...new Set(raw.read_thread_ids
            .map((value) => safeIdentifier(value))
            .filter(Boolean))].slice(0, 32)
          : [],
      };
    case "auth_required": {
      const reasonCode = safeText(raw.reason_code, 64);
      return {
        schema_version: DESKTOP_EVENT_SCHEMA_VERSION,
        type: raw.type,
        reason_code: reasonCode && /^[a-z][a-z0-9_]{0,63}$/.test(reasonCode)
          ? reasonCode
          : "session_invalid",
        ...counts,
      };
    }
    default:
      return null;
  }
}

function readRows(db, sql, params = []) {
  try {
    return db.prepare(sql).all(...params);
  } catch {
    return [];
  }
}

function readRow(db, sql, params = []) {
  try {
    return db.prepare(sql).get(...params) || null;
  } catch {
    return null;
  }
}

function authReasonFor(error) {
  const value = String(error || "").trim();
  if (!value) return null;
  if (AUTH_REASON_BY_ERROR.has(value)) return AUTH_REASON_BY_ERROR.get(value);
  if (isCoremailSessionRejection(value)) return "session_rejected";
  if (/interactive[\s_-]*required/i.test(value)) return "interactive_required";
  if (/refresh[\s_-]*failed/i.test(value)) return "refresh_failed";
  if (/refresh[\s_-]*invalid/i.test(value)) return "refresh_invalid";
  if (/session.*(?:expired|invalid|rejected)|auth.*(?:required|expired|failed)|unauthorized/i.test(value)) {
    return "session_invalid";
  }
  return null;
}

function readState(db, nowIso) {
  const emailRow = readRow(db, `
    SELECT
      COUNT(*) AS unread_total,
      COALESCE(MAX(id), 0) AS max_email_id
    FROM emails
    WHERE COALESCE(direction, 'inbound') = 'inbound'
      AND COALESCE(is_read, 0) = 0
  `);
  const maxEmailRow = readRow(db, `
    SELECT COALESCE(MAX(id), 0) AS max_email_id
    FROM emails
    WHERE COALESCE(direction, 'inbound') = 'inbound'
  `);
  const priorityRow = readRow(db, `
    SELECT COUNT(*) AS unread_priority
    FROM emails e
    WHERE COALESCE(e.direction, 'inbound') = 'inbound'
      AND COALESCE(e.is_read, 0) = 0
      AND EXISTS (
        SELECT 1
        FROM classifications c
        WHERE c.email_id = e.id AND c.level IN ('P0', 'P1')
      )
  `);
  const approvalRows = readRows(db, `
    SELECT r.request_id, r.draft_id, r.created_at, r.expires_at, rev.subject
    FROM mail_approval_requests r
    LEFT JOIN mail_draft_revisions rev ON rev.revision_id = r.revision_id
    WHERE r.status = 'pending'
    ORDER BY r.created_at ASC, r.request_id ASC
    LIMIT 64
  `);
  const pendingApprovals = approvalRows.filter((row) => {
    const expiresAt = Date.parse(String(row?.expires_at || ""));
    return !Number.isFinite(expiresAt) || expiresAt > Date.parse(nowIso);
  });
  const sessionRow = readRow(db, `
    SELECT consecutive_failures, last_error
    FROM webui_sync_state
    WHERE kind = 'session'
  `);
  const authReason = Number(sessionRow?.consecutive_failures || 0) > 0
    ? authReasonFor(sessionRow?.last_error)
    : null;
  const unreadThreads = new Set(readRows(db, `
    SELECT DISTINCT thread_id
    FROM emails
    WHERE COALESCE(direction, 'inbound') = 'inbound'
      AND COALESCE(is_read, 0) = 0
      AND thread_id IS NOT NULL
      AND length(trim(thread_id)) > 0
    LIMIT 512
  `).map((row) => safeIdentifier(row?.thread_id)).filter(Boolean));

  return {
    counts: {
      unread_total: countValue(emailRow?.unread_total),
      unread_priority: countValue(priorityRow?.unread_priority),
      awaiting_approvals: pendingApprovals.length,
    },
    maxEmailId: Math.max(countValue(emailRow?.max_email_id), countValue(maxEmailRow?.max_email_id)),
    pendingApprovals: new Map(pendingApprovals.map((row) => [String(row.request_id), row])),
    unreadThreads,
    authRequired: Boolean(authReason),
    authReason: authReason || null,
  };
}

function newMailItems(db, afterId, limit = MAX_DESKTOP_EVENT_ITEMS) {
  const rows = readRows(db, `
    SELECT id, thread_id, subject, from_name, from_addr
    FROM emails
    WHERE id > ?
      AND COALESCE(direction, 'inbound') = 'inbound'
      AND COALESCE(is_read, 0) = 0
    ORDER BY id DESC
    LIMIT ?
  `, [afterId, limit]);
  return rows.map((row) => ({
    mail_id: String(row.id),
    thread_id: row.thread_id || undefined,
    sender: row.from_name || row.from_addr || undefined,
    subject: row.subject || undefined,
  }));
}

function newMailCount(db, afterId) {
  return countValue(readRow(db, `
    SELECT COUNT(*) AS count
    FROM emails
    WHERE id > ?
      AND COALESCE(direction, 'inbound') = 'inbound'
      AND COALESCE(is_read, 0) = 0
  `, [afterId])?.count);
}

function newMailPriorityCount(db, afterId) {
  return countValue(readRow(db, `
    SELECT COUNT(*) AS count
    FROM emails e
    WHERE e.id > ?
      AND COALESCE(e.direction, 'inbound') = 'inbound'
      AND COALESCE(e.is_read, 0) = 0
      AND EXISTS (
        SELECT 1 FROM classifications c
        WHERE c.email_id = e.id AND c.level IN ('P0', 'P1')
      )
  `, [afterId])?.count);
}

function snapshotPayload(state, clock) {
  return {
    schema_version: DESKTOP_EVENT_SCHEMA_VERSION,
    type: "desktop_snapshot",
    ...state.counts,
    auth_required: state.authRequired,
    captured_at: timestamp(clock),
  };
}

/**
 * Turn database transitions into bounded desktop summaries. The publisher
 * never serializes mail bodies: only counts, identifiers and display summaries
 * are read, then passed through `normalizeDesktopEvent`.
 */
export function createDesktopEventPublisher({
  db,
  clock = () => Date.now(),
  onEvent = () => {},
  nowIso = () => timestamp(clock),
} = {}) {
  let previous = readState(db, nowIso());
  let closed = false;

  function emit(raw) {
    if (closed) return false;
    const event = normalizeDesktopEvent(raw);
    if (!event) return false;
    onEvent(event);
    return true;
  }

  function poll() {
    if (closed || !db) return [];
    const next = readState(db, nowIso());
    const emitted = [];
    const record = (event) => {
      if (event) emitted.push(event);
    };

    if (next.maxEmailId > previous.maxEmailId) {
      const count = newMailCount(db, previous.maxEmailId);
      if (count > 0) {
        const normalized = normalizeDesktopEvent({
          type: "new_mail_batch",
          count,
          priority_count: newMailPriorityCount(db, previous.maxEmailId),
          ...next.counts,
          items: newMailItems(db, previous.maxEmailId),
        });
        if (normalized) {
          onEvent(normalized);
          record(normalized);
        }
      }
    }

    for (const [requestId, row] of next.pendingApprovals) {
      if (previous.pendingApprovals.has(requestId)) continue;
      const normalized = normalizeDesktopEvent({
        type: "draft_approval_needed",
        draft_id: row.draft_id,
        request_id: requestId,
        subject: row.subject || undefined,
        ...next.counts,
      });
      if (normalized) {
        onEvent(normalized);
        record(normalized);
      }
    }
    for (const [requestId, row] of previous.pendingApprovals) {
      if (next.pendingApprovals.has(requestId)) continue;
      const normalized = normalizeDesktopEvent({
        type: "draft_resolved",
        draft_id: row.draft_id,
        request_id: requestId,
        status: "resolved",
        ...next.counts,
      });
      if (normalized) {
        onEvent(normalized);
        record(normalized);
      }
    }

    const mailWasEmitted = emitted.some((event) => event.type === "new_mail_batch");
    if (!mailWasEmitted
      && (next.counts.unread_total !== previous.counts.unread_total
        || next.counts.unread_priority !== previous.counts.unread_priority)) {
      const readThreadIds = [...previous.unreadThreads]
        .filter((threadId) => !next.unreadThreads.has(threadId))
        .slice(0, 32);
      const normalized = normalizeDesktopEvent({
        type: "mail_read",
        ...next.counts,
        read_thread_ids: readThreadIds,
      });
      if (normalized) {
        onEvent(normalized);
        record(normalized);
      }
    }

    if (next.authRequired && !previous.authRequired) {
      const normalized = normalizeDesktopEvent({
        type: "auth_required",
        reason_code: next.authReason || "session_invalid",
        ...next.counts,
      });
      if (normalized) {
        onEvent(normalized);
        record(normalized);
      }
    }

    previous = next;
    return emitted;
  }

  return {
    poll,
    emit,
    snapshot() {
      return snapshotPayload(readState(db, nowIso()), clock);
    },
    close() {
      closed = true;
    },
  };
}
