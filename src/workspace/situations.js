import { bumpWebuiDataVersion } from "../db/index.js";
import { isAgentHandoffCaller } from "../domain/agent-handoff/cli-command-policy.js";
import { nonSpamEmailSqlPredicate } from "../infrastructure/sqlite/mail-query-sql.js";
import { hashCanonical } from "./canonical.js";
import { WorkspaceError } from "./errors.js";
import { createOperationIdempotencyAdapter } from "./operation-idempotency.js";
import { assertIdempotencyKey, assertPublicId, IDEMPOTENCY_KEY_PATTERN_SOURCE, newPublicId } from "./ids.js";

function bumpDataVersionSafe(db) {
  try {
    bumpWebuiDataVersion(db);
  } catch {
    // Minimal test schemas without webui_meta can ignore version bumps.
  }
}

const PRIORITIES = Object.freeze(["P0", "P1", "P2"]);
const STATUSES = Object.freeze(["active", "waiting", "snoozed", "completed", "ignored"]);
const LIST_FILTERS = Object.freeze(["status", "priority", "after", "limit"]);
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 201;

const MAX_TITLE_LENGTH = 255;
const MAX_DESCRIPTION_LENGTH = 4000;
const MAX_ACTOR_LENGTH = 128;
const MAX_REASON_LENGTH = 1000;
const MAX_WAITING_ON_LENGTH = 255;
const MAX_THREAD_ID_LENGTH = 255;
const MAX_LINK_COUNT = 1000;

const EXPLICIT_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const UPDATE_FIELDS = Object.freeze([
  "title",
  "description",
  "priority",
  "status",
  "deadline_at",
  "next_follow_up_at",
  "waiting_on",
  "reason",
]);

function situationError(code, message, status = 400, details, retryable = false) {
  return new WorkspaceError(code, message, { status, details, retryable });
}

function nowIso(clock) {
  const value = typeof clock === "function" ? clock() : clock;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError("Invalid Situation clock value");
  return date.toISOString();
}

function requiredText(value, code, message, maxLength) {
  if (typeof value !== "string" || value.trim() === "" || value.length > maxLength) {
    throw situationError(code, message, 400);
  }
  return value.trim();
}

function optionalText(value, code, message, maxLength, { empty = null } = {}) {
  if (value === null || value === undefined) return empty;
  if (typeof value !== "string" || value.length > maxLength) throw situationError(code, message, 400);
  const trimmed = value.trim();
  return trimmed || empty;
}

function normalizeTimestamp(value, field) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !EXPLICIT_TIMESTAMP.test(value) || !Number.isFinite(Date.parse(value))) {
    throw situationError("TIMESTAMP_INVALID", `${field} must be an ISO timestamp with an explicit timezone offset`, 400, { field });
  }
  return new Date(value).toISOString();
}

function normalizeRequestId(value) {
  try {
    return assertIdempotencyKey(value, "req");
  } catch {
    throw situationError(
      "REQUEST_ID_INVALID",
      `Situation request_id must match ${IDEMPOTENCY_KEY_PATTERN_SOURCE} — "req_" followed by 8 to 128 letters, digits, hyphens or underscores.`,
      400,
    );
  }
}

function normalizeSituationId(value) {
  try {
    return assertPublicId(value, "sit");
  } catch {
    throw situationError("SITUATION_ID_INVALID", "Situation ID is invalid", 400);
  }
}

function normalizeCursor(value) {
  try {
    return assertPublicId(value, "sit");
  } catch {
    throw situationError("SITUATION_CURSOR_INVALID", "Situation cursor is invalid", 400);
  }
}

function normalizePageSize(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_LIST_LIMIT) {
    throw situationError("SITUATION_PAGE_SIZE_INVALID", "Situation page size is invalid", 400, { max: MAX_LIST_LIMIT });
  }
  return value;
}

function normalizeExpectedVersion(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw situationError("EXPECTED_VERSION_REQUIRED", "Situation expected_version must be a positive integer", 400);
  }
  return value;
}

function normalizeEmailIds(value) {
  if (!Array.isArray(value) || value.length > MAX_LINK_COUNT) throw situationError("EMAIL_IDS_INVALID", "Situation email_ids are invalid", 400);
  const result = [];
  const seen = new Set();
  for (const id of value) {
    if (!Number.isSafeInteger(id) || id < 1) throw situationError("EMAIL_IDS_INVALID", "Situation email_ids must contain positive integer IDs", 400);
    if (seen.has(id)) throw situationError("DUPLICATE_EMAIL_ID", "Situation email_ids contain a duplicate", 409, { email_id: id });
    seen.add(id);
    result.push(id);
  }
  return result.sort((a, b) => a - b);
}

function normalizeThreadIds(value) {
  if (!Array.isArray(value) || value.length > MAX_LINK_COUNT) throw situationError("THREAD_IDS_INVALID", "Situation thread_ids are invalid", 400);
  const result = [];
  const seen = new Set();
  for (const raw of value) {
    const id = requiredText(raw, "THREAD_ID_INVALID", "Situation thread_id is invalid", MAX_THREAD_ID_LENGTH);
    if (seen.has(id)) throw situationError("DUPLICATE_THREAD_ID", "Situation thread_ids contain a duplicate", 409, { thread_id: id });
    seen.add(id);
    result.push(id);
  }
  return result.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function normalizeCreateInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw situationError("SITUATION_INPUT_INVALID", "Situation create input is invalid", 400);
  assertKnownFields(input, ["request_id", "actor", "title", "description", "priority", "status", "deadline_at", "next_follow_up_at", "waiting_on", "email_ids", "thread_ids", "reason"], "SITUATION_INPUT_INVALID", "Situation create input contains an unknown field");
  const requestId = normalizeRequestId(input.request_id);
  const actor = requiredText(input.actor, "ACTOR_INVALID", "Situation actor is invalid", MAX_ACTOR_LENGTH);
  const title = requiredText(input.title, "TITLE_INVALID", "Situation title is invalid", MAX_TITLE_LENGTH);
  const description = input.description === undefined
    ? ""
    : optionalText(input.description, "DESCRIPTION_INVALID", "Situation description is invalid", MAX_DESCRIPTION_LENGTH, { empty: "" });
  const priority = input.priority === undefined ? "P1" : input.priority;
  if (!PRIORITIES.includes(priority)) throw situationError("PRIORITY_INVALID", "Situation priority is invalid", 400);
  const status = input.status === undefined ? "active" : input.status;
  if (!STATUSES.includes(status)) throw situationError("STATUS_INVALID", "Situation status is invalid", 400);
  const deadlineAt = normalizeTimestamp(input.deadline_at, "deadline_at");
  const nextFollowUpAt = normalizeTimestamp(input.next_follow_up_at, "next_follow_up_at");
  const waitingOn = optionalText(input.waiting_on, "WAITING_ON_INVALID", "Situation waiting_on is invalid", MAX_WAITING_ON_LENGTH);
  const reason = optionalText(input.reason, "REASON_INVALID", "Situation reason is invalid", MAX_REASON_LENGTH);
  if (status === "waiting" && !waitingOn) throw situationError("WAITING_ON_REQUIRED", "Waiting Situations require waiting_on", 400);
  if (status === "snoozed" && !nextFollowUpAt) throw situationError("NEXT_FOLLOW_UP_REQUIRED", "Snoozed Situations require next_follow_up_at", 400);

  const emailIds = normalizeEmailIds(input.email_ids === undefined ? [] : input.email_ids);
  const threadIds = normalizeThreadIds(input.thread_ids === undefined ? [] : input.thread_ids);
  return {
    request_id: requestId,
    actor,
    title,
    description,
    priority,
    status,
    deadline_at: deadlineAt,
    next_follow_up_at: nextFollowUpAt,
    waiting_on: waitingOn,
    email_ids: emailIds,
    thread_ids: threadIds,
    reason,
  };
}

function assertKnownFields(input, allowed, code, message) {
  const unknown = Object.keys(input).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) throw situationError(code, message, 400, { fields: unknown });
}

function normalizeUpdateInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw situationError("SITUATION_UPDATE_INPUT_INVALID", "Situation update input is invalid", 400);
  }
  assertKnownFields(input, ["request_id", "actor", "expected_version", ...UPDATE_FIELDS], "SITUATION_UPDATE_INPUT_INVALID", "Situation update input contains an unknown field");
  const normalized = {
    request_id: normalizeRequestId(input.request_id),
    actor: requiredText(input.actor, "ACTOR_INVALID", "Situation actor is invalid", MAX_ACTOR_LENGTH),
    expected_version: normalizeExpectedVersion(input.expected_version),
    supplied: {},
  };
  if (Object.hasOwn(input, "title")) normalized.supplied.title = requiredText(input.title, "TITLE_INVALID", "Situation title is invalid", MAX_TITLE_LENGTH);
  if (Object.hasOwn(input, "description")) normalized.supplied.description = optionalText(input.description, "DESCRIPTION_INVALID", "Situation description is invalid", MAX_DESCRIPTION_LENGTH, { empty: "" });
  if (Object.hasOwn(input, "priority")) {
    if (!PRIORITIES.includes(input.priority)) throw situationError("PRIORITY_INVALID", "Situation priority is invalid", 400);
    normalized.supplied.priority = input.priority;
  }
  if (Object.hasOwn(input, "status")) {
    if (!STATUSES.includes(input.status)) throw situationError("STATUS_INVALID", "Situation status is invalid", 400);
    normalized.supplied.status = input.status;
  }
  if (Object.hasOwn(input, "deadline_at")) normalized.supplied.deadline_at = normalizeTimestamp(input.deadline_at, "deadline_at");
  if (Object.hasOwn(input, "next_follow_up_at")) normalized.supplied.next_follow_up_at = normalizeTimestamp(input.next_follow_up_at, "next_follow_up_at");
  if (Object.hasOwn(input, "waiting_on")) normalized.supplied.waiting_on = optionalText(input.waiting_on, "WAITING_ON_INVALID", "Situation waiting_on is invalid", MAX_WAITING_ON_LENGTH);
  if (Object.hasOwn(input, "reason")) normalized.reason = optionalText(input.reason, "REASON_INVALID", "Situation reason is invalid", MAX_REASON_LENGTH);
  else normalized.reason = null;
  return normalized;
}

function normalizeLinkEnvelope(input, linkField, valueNormalizer) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw situationError("SITUATION_LINK_INPUT_INVALID", "Situation link input is invalid", 400);
  }
  assertKnownFields(input, ["request_id", "actor", "expected_version", linkField], "SITUATION_LINK_INPUT_INVALID", "Situation link input contains an unknown field");
  return {
    request_id: normalizeRequestId(input.request_id),
    actor: requiredText(input.actor, "ACTOR_INVALID", "Situation actor is invalid", MAX_ACTOR_LENGTH),
    expected_version: normalizeExpectedVersion(input.expected_version),
    [linkField]: valueNormalizer(input[linkField]),
  };
}

function normalizeEmailId(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw situationError("EMAIL_ID_INVALID", "Situation email_id must be a positive integer", 400);
  return value;
}

function situationDto(row) {
  return {
    schema_version: 1,
    situation_id: row.situation_id,
    version: row.version,
    title: row.title,
    description: row.description,
    priority: row.priority,
    status: row.status,
    deadline_at: row.deadline_at,
    next_follow_up_at: row.next_follow_up_at,
    waiting_on: row.waiting_on,
    reviewed_inbound_id: Number(row.reviewed_inbound_id || 0),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function historyDto(row) {
  return {
    schema_version: 1,
    history_id: row.history_id,
    situation_id: row.situation_id,
    version: row.version,
    previous_status: row.previous_status,
    next_status: row.next_status,
    actor: row.actor,
    reason: row.reason,
    created_at: row.created_at,
  };
}

function validateSituationState(state) {
  const title = requiredText(state.title, "TITLE_INVALID", "Situation title is invalid", MAX_TITLE_LENGTH);
  const description = optionalText(state.description, "DESCRIPTION_INVALID", "Situation description is invalid", MAX_DESCRIPTION_LENGTH, { empty: "" });
  if (!PRIORITIES.includes(state.priority)) throw situationError("PRIORITY_INVALID", "Situation priority is invalid", 400);
  if (!STATUSES.includes(state.status)) throw situationError("STATUS_INVALID", "Situation status is invalid", 400);
  const deadlineAt = normalizeTimestamp(state.deadline_at, "deadline_at");
  const nextFollowUpAt = normalizeTimestamp(state.next_follow_up_at, "next_follow_up_at");
  const waitingOn = optionalText(state.waiting_on, "WAITING_ON_INVALID", "Situation waiting_on is invalid", MAX_WAITING_ON_LENGTH);
  if (state.status === "waiting" && !waitingOn) throw situationError("WAITING_ON_REQUIRED", "Waiting Situations require waiting_on", 400);
  if (state.status === "snoozed" && !nextFollowUpAt) throw situationError("NEXT_FOLLOW_UP_REQUIRED", "Snoozed Situations require next_follow_up_at", 400);
  return { title, description, priority: state.priority, status: state.status, deadline_at: deadlineAt, next_follow_up_at: nextFollowUpAt, waiting_on: waitingOn };
}

const SITUATION_SELECT = `SELECT situation_id, version, title, description, priority, status,
  deadline_at, next_follow_up_at, waiting_on, reviewed_inbound_id, created_at, updated_at
  FROM situations`;
const HISTORY_SELECT = `SELECT history_id, situation_id, version, previous_status, next_status,
  actor, reason, created_at FROM situation_status_history`;

export function createSituationService({ db, audit, idempotencyStore, clock = () => Date.now() } = {}) {
  if (!db || !audit?.record) throw new TypeError("Situation service requires db and audit");
  const idempotency = idempotencyStore || createOperationIdempotencyAdapter({ db, clock });

  function getSituationRow(situationId) {
    const row = db.prepare(`${SITUATION_SELECT} WHERE situation_id = ?`).get(situationId);
    if (!row) throw situationError("SITUATION_NOT_FOUND", "Situation is not available", 404);
    return row;
  }

  function getLinks(situationId) {
    if (!isAgentHandoffCaller()) {
      return {
        email_ids: db.prepare("SELECT email_id FROM situation_emails WHERE situation_id = ? ORDER BY email_id ASC").all(situationId).map((row) => row.email_id),
        thread_ids: db.prepare("SELECT thread_id FROM situation_threads WHERE situation_id = ? ORDER BY thread_id ASC").all(situationId).map((row) => row.thread_id),
      };
    }
    return {
      email_ids: db.prepare(`
        SELECT se.email_id
        FROM situation_emails se
        JOIN emails e ON e.id = se.email_id
        WHERE se.situation_id = ?
          AND ${nonSpamEmailSqlPredicate("e")}
        ORDER BY se.email_id ASC
      `).all(situationId).map((row) => row.email_id),
      thread_ids: db.prepare(`
        SELECT st.thread_id
        FROM situation_threads st
        WHERE st.situation_id = ?
          AND NOT EXISTS (
            SELECT 1
            FROM emails e
            WHERE e.thread_id = st.thread_id
              AND NOT (${nonSpamEmailSqlPredicate("e")})
          )
        ORDER BY st.thread_id ASC
      `).all(situationId).map((row) => row.thread_id),
    };
  }

  function getHistory(situationId) {
    return db.prepare(`${HISTORY_SELECT} WHERE situation_id = ? ORDER BY version ASC, history_id ASC`).all(situationId).map(historyDto);
  }

  function ensureEmailsExist(emailIds) {
    if (emailIds.length === 0) return;
    const placeholders = emailIds.map(() => "?").join(", ");
    const existing = new Set(db.prepare(`SELECT id FROM emails WHERE id IN (${placeholders})`).all(...emailIds).map((row) => row.id));
    const missing = emailIds.filter((id) => !existing.has(id));
    if (missing.length > 0) throw situationError("EMAIL_NOT_FOUND", "One or more linked emails are not available", 404, { email_ids: missing });
    if (isAgentHandoffCaller()) {
      const spamRows = db.prepare(`
        SELECT e.id
        FROM emails e
        WHERE e.id IN (${placeholders})
          AND NOT (${nonSpamEmailSqlPredicate("e")})
        ORDER BY e.id ASC
      `).all(...emailIds);
      if (spamRows.length > 0) {
        throw situationError("SPAM_BLOCKED", "Spam emails are blocked from agent access", 403, {
          email_ids: spamRows.map((row) => row.id),
        });
      }
    }
  }

  function ensureThreadExists(threadId) {
    if (!db.prepare("SELECT 1 FROM emails WHERE thread_id = ? LIMIT 1").get(threadId)) {
      throw situationError("THREAD_NOT_FOUND", "Linked thread is not available", 404, { thread_id: threadId });
    }
    if (isAgentHandoffCaller()) {
      const hasSpam = db.prepare(`
        SELECT 1
        FROM emails e
        WHERE e.thread_id = ?
          AND NOT (${nonSpamEmailSqlPredicate("e")})
        LIMIT 1
      `).get(threadId);
      if (hasSpam) {
        throw situationError("SPAM_BLOCKED", "Thread contains spam email and is blocked from agent access", 403, {
          thread_id: threadId,
        });
      }
    }
  }

  function create(input) {
    const normalized = normalizeCreateInput(input);
    ensureEmailsExist(normalized.email_ids);
    for (const threadId of normalized.thread_ids) ensureThreadExists(threadId);
    const requestHash = hashCanonical("situation-create", 1, {
      actor: normalized.actor,
      title: normalized.title,
      description: normalized.description,
      priority: normalized.priority,
      status: normalized.status,
      deadline_at: normalized.deadline_at,
      next_follow_up_at: normalized.next_follow_up_at,
      waiting_on: normalized.waiting_on,
      email_ids: normalized.email_ids,
      thread_ids: normalized.thread_ids,
      reason: normalized.reason,
    });
    const state = idempotency.begin({ operationId: normalized.request_id, operation: "situation_create", requestHash });
    if (state.status === "replay") return state.response;
    if (state.status === "in_progress") throw situationError("IDEMPOTENCY_IN_PROGRESS", "Situation create is already in progress", 409, undefined, true);

    const situationId = newPublicId("sit");
    const historyId = newPublicId("sih");
    const createdAt = nowIso(clock);
    let response;
    try {
      db.transaction(() => {
        let initialReviewedInboundId = 0;
        if (normalized.email_ids.length > 0 || normalized.thread_ids.length > 0) {
          const clauses = [];
          const params = [];
          if (normalized.email_ids.length > 0) {
            clauses.push(`e.id IN (${normalized.email_ids.map(() => "?").join(", ")})`);
            params.push(...normalized.email_ids);
          }
          if (normalized.thread_ids.length > 0) {
            clauses.push(`e.thread_id IN (${normalized.thread_ids.map(() => "?").join(", ")})`);
            params.push(...normalized.thread_ids);
          }
          const spamFilter = isAgentHandoffCaller() ? ` AND ${nonSpamEmailSqlPredicate("e")}` : "";
          const maxRow = db.prepare(`SELECT COALESCE(MAX(e.id), 0) AS max_id FROM emails e WHERE e.direction = 'inbound' AND (${clauses.join(" OR ")})${spamFilter}`).get(...params);
          initialReviewedInboundId = Number(maxRow?.max_id || 0);
        }

        db.prepare(`INSERT INTO situations
          (situation_id, version, title, description, priority, status, deadline_at, next_follow_up_at, waiting_on, reviewed_inbound_id, created_at, updated_at)
          VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(situationId, normalized.title, normalized.description, normalized.priority, normalized.status, normalized.deadline_at, normalized.next_follow_up_at, normalized.waiting_on, initialReviewedInboundId, createdAt, createdAt);
        for (const emailId of normalized.email_ids) {
          db.prepare("INSERT INTO situation_emails (situation_id, email_id, created_at) VALUES (?, ?, ?)").run(situationId, emailId, createdAt);
        }
        for (const threadId of normalized.thread_ids) {
          db.prepare("INSERT INTO situation_threads (situation_id, thread_id, created_at) VALUES (?, ?, ?)").run(situationId, threadId, createdAt);
        }
        db.prepare(`INSERT INTO situation_status_history
          (history_id, situation_id, version, previous_status, next_status, actor, reason, created_at)
          VALUES (?, ?, 1, NULL, ?, ?, ?, ?)`)
          .run(historyId, situationId, normalized.status, normalized.actor, normalized.reason, createdAt);
        const event = audit.record({
          eventType: "situation_created",
          aggregateType: "situation",
          aggregateId: situationId,
          payload: {
            version: 1,
            status: normalized.status,
            priority: normalized.priority,
            email_ids: normalized.email_ids,
            thread_ids: normalized.thread_ids,
          },
          actor: normalized.actor,
        });
        const row = getSituationRow(situationId);
        const initialHistory = historyDto(db.prepare(`${HISTORY_SELECT} WHERE history_id = ?`).get(historyId));
        response = {
          situation: situationDto(row),
          links: getLinks(situationId),
          initial_history: initialHistory,
          audit_event_id: event.event_id,
          request_id: normalized.request_id,
          version: row.version,
        };
        idempotency.complete(normalized.request_id, {
          response,
          resultId: situationId,
          resultType: "situation",
        });
        bumpDataVersionSafe(db);
      })();
      return response;
    } catch (error) {
      try {
        idempotency.tombstone?.(normalized.request_id);
      } catch {
        // Preserve the original error if cleanup is already terminal.
      }
      throw error;
    }
  }

  function get(situationId) {
    const id = normalizeSituationId(situationId);
    const row = getSituationRow(id);
    return {
      situation: situationDto(row),
      links: getLinks(id),
      history: getHistory(id),
    };
  }

  function list(filters = {}) {
    if (filters === null || filters === undefined) filters = {};
    if (!filters || typeof filters !== "object" || Array.isArray(filters)) throw situationError("SITUATION_FILTERS_INVALID", "Situation list filters are invalid", 400);
    const unknown = Object.keys(filters).filter((key) => !LIST_FILTERS.includes(key));
    if (unknown.length > 0) throw situationError("SITUATION_FILTERS_INVALID", "Situation list filters contain an unknown field", 400, { fields: unknown });
    const limit = filters.limit === undefined ? DEFAULT_LIST_LIMIT : normalizePageSize(filters.limit);
    const clauses = [];
    const params = [];
    if (filters.status !== undefined && filters.status !== null) {
      if (!STATUSES.includes(filters.status)) throw situationError("STATUS_INVALID", "Situation status is invalid", 400);
      clauses.push("status = ?");
      params.push(filters.status);
    }
    if (filters.priority !== undefined && filters.priority !== null) {
      if (!PRIORITIES.includes(filters.priority)) throw situationError("PRIORITY_INVALID", "Situation priority is invalid", 400);
      clauses.push("priority = ?");
      params.push(filters.priority);
    }
    if (filters.after !== undefined && filters.after !== null) {
      const after = normalizeCursor(filters.after);
      clauses.push("situation_id > ?");
      params.push(after);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    return db.prepare(`${SITUATION_SELECT}${where} ORDER BY situation_id ASC LIMIT ?`).all(...params, limit).map(situationDto);
  }

  function listHistory(situationId) {
    const id = normalizeSituationId(situationId);
    getSituationRow(id);
    return getHistory(id);
  }

  function update(situationId, input) {
    const id = normalizeSituationId(situationId);
    const normalized = normalizeUpdateInput(input);
    const requestHash = hashCanonical("situation-update", 1, {
      situation_id: id,
      actor: normalized.actor,
      expected_version: normalized.expected_version,
      changes: normalized.supplied,
      reason: normalized.reason,
    });
    const state = idempotency.begin({ operationId: normalized.request_id, operation: "situation_update", requestHash });
    if (state.status === "replay") return state.response;
    if (state.status === "in_progress") throw situationError("IDEMPOTENCY_IN_PROGRESS", "Situation update is already in progress", 409, undefined, true);

    let response;
    try {
      db.transaction(() => {
        const current = getSituationRow(id);
        if (current.version !== normalized.expected_version) {
          throw situationError("VERSION_CONFLICT", "Situation has changed", 409, { current_version: current.version });
        }
        const nextState = validateSituationState({
          title: normalized.supplied.title ?? current.title,
          description: normalized.supplied.description ?? current.description,
          priority: normalized.supplied.priority ?? current.priority,
          status: normalized.supplied.status ?? current.status,
          deadline_at: Object.hasOwn(normalized.supplied, "deadline_at") ? normalized.supplied.deadline_at : current.deadline_at,
          next_follow_up_at: Object.hasOwn(normalized.supplied, "next_follow_up_at") ? normalized.supplied.next_follow_up_at : current.next_follow_up_at,
          waiting_on: Object.hasOwn(normalized.supplied, "waiting_on") ? normalized.supplied.waiting_on : current.waiting_on,
        });
        for (const field of ["title", "description", "priority", "status", "deadline_at", "next_follow_up_at", "waiting_on"]) {
          if (!Object.hasOwn(normalized.supplied, field)) nextState[field] = current[field];
        }

        if (nextState.status === "completed") {
          const pendingActions = isAgentHandoffCaller()
            ? db.prepare(`
                SELECT a.id, a.email_id, a.description, a.status, a.priority, a.deadline, a.planned_for, a.version
                FROM action_items a
                LEFT JOIN emails e ON e.id = a.email_id
                WHERE a.situation_id = ? AND a.status = 'pending'
                  AND (a.email_id IS NULL OR (e.id IS NOT NULL AND ${nonSpamEmailSqlPredicate("e")}))
                ORDER BY a.id ASC
              `).all(id)
            : db.prepare(`
                SELECT id, email_id, description, status, priority, deadline, planned_for, version
                FROM action_items
                WHERE situation_id = ? AND status = 'pending'
                ORDER BY id ASC
              `).all(id);
          if (pendingActions.length > 0) {
            throw situationError("SITUATION_HAS_PENDING_ACTIONS", "Cannot complete situation with pending action items", 409, { pending_actions: pendingActions });
          }
        }

        const updatedAt = nowIso(clock);
        const nextVersion = current.version + 1;
        const changed = db.prepare(`UPDATE situations SET
          version = ?, title = ?, description = ?, priority = ?, status = ?, deadline_at = ?, next_follow_up_at = ?, waiting_on = ?, updated_at = ?
          WHERE situation_id = ? AND version = ?`).run(
          nextVersion,
          nextState.title,
          nextState.description,
          nextState.priority,
          nextState.status,
          nextState.deadline_at,
          nextState.next_follow_up_at,
          nextState.waiting_on,
          updatedAt,
          id,
          normalized.expected_version,
        );
        if (!changed.changes) throw situationError("VERSION_CONFLICT", "Situation has changed", 409, { current_version: current.version });

        let history = null;
        if (current.status !== nextState.status) {
          const historyId = newPublicId("sih");
          db.prepare(`INSERT INTO situation_status_history
            (history_id, situation_id, version, previous_status, next_status, actor, reason, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(historyId, id, nextVersion, current.status, nextState.status, normalized.actor, normalized.reason, updatedAt);
          history = historyDto(db.prepare(`${HISTORY_SELECT} WHERE history_id = ?`).get(historyId));
        }
        const event = audit.record({
          eventType: "situation_updated",
          aggregateType: "situation",
          aggregateId: id,
          payload: {
            version: nextVersion,
            previous_status: current.status,
            next_status: nextState.status,
            changes: normalized.supplied,
            reason: normalized.reason,
          },
          actor: normalized.actor,
        });
        const row = getSituationRow(id);
        response = {
          situation: situationDto(row),
          links: getLinks(id),
          history,
          audit_event_id: event.event_id,
          request_id: normalized.request_id,
          version: row.version,
        };
        idempotency.complete(normalized.request_id, { response, resultId: id, resultType: "situation_update" });
        bumpDataVersionSafe(db);
      })();
      return response;
    } catch (error) {
      try {
        idempotency.tombstone?.(normalized.request_id);
      } catch {
        // Preserve the original error if cleanup is already terminal.
      }
      throw error;
    }
  }

  function attachEmail(situationId, input) {
    return attachLink(situationId, normalizeLinkEnvelope(input, "email_id", normalizeEmailId), "email");
  }

  function attachThread(situationId, input) {
    return attachLink(situationId, normalizeLinkEnvelope(input, "thread_id", (value) => requiredText(value, "THREAD_ID_INVALID", "Situation thread_id is invalid", MAX_THREAD_ID_LENGTH)), "thread");
  }

  function attachLink(situationId, normalized, linkType) {
    const id = normalizeSituationId(situationId);
    const linkValue = normalized[linkType === "email" ? "email_id" : "thread_id"];
    if (linkType === "email") ensureEmailsExist([linkValue]);
    else ensureThreadExists(linkValue);
    const operation = linkType === "email" ? "situation_attach_email" : "situation_attach_thread";
    const requestHash = hashCanonical(operation, 1, {
      situation_id: id,
      actor: normalized.actor,
      expected_version: normalized.expected_version,
      [linkType === "email" ? "email_id" : "thread_id"]: linkValue,
    });
    const state = idempotency.begin({ operationId: normalized.request_id, operation, requestHash });
    if (state.status === "replay") return state.response;
    if (state.status === "in_progress") throw situationError("IDEMPOTENCY_IN_PROGRESS", "Situation link operation is already in progress", 409, undefined, true);

    let response;
    try {
      db.transaction(() => {
        const current = getSituationRow(id);
        if (current.version !== normalized.expected_version) throw situationError("VERSION_CONFLICT", "Situation has changed", 409, { current_version: current.version });
        if (linkType === "email") {
          if (db.prepare("SELECT 1 FROM situation_emails WHERE situation_id = ? AND email_id = ? LIMIT 1").get(id, linkValue)) {
            throw situationError("SITUATION_EMAIL_ALREADY_LINKED", "Email is already linked to this Situation", 409, { email_id: linkValue });
          }
          ensureEmailsExist([linkValue]);
        } else {
          if (db.prepare("SELECT 1 FROM situation_threads WHERE situation_id = ? AND thread_id = ? LIMIT 1").get(id, linkValue)) {
            throw situationError("SITUATION_THREAD_ALREADY_LINKED", "Thread is already linked to this Situation", 409, { thread_id: linkValue });
          }
          ensureThreadExists(linkValue);
        }
        const updatedAt = nowIso(clock);
        const nextVersion = current.version + 1;
        const table = linkType === "email" ? "situation_emails" : "situation_threads";
        const column = linkType === "email" ? "email_id" : "thread_id";
        db.prepare(`INSERT INTO ${table} (situation_id, ${column}, created_at) VALUES (?, ?, ?)`).run(id, linkValue, updatedAt);
        const changed = db.prepare("UPDATE situations SET version = ?, updated_at = ? WHERE situation_id = ? AND version = ?").run(nextVersion, updatedAt, id, normalized.expected_version);
        if (!changed.changes) throw situationError("VERSION_CONFLICT", "Situation has changed", 409, { current_version: current.version });
        const event = audit.record({
          eventType: "situation_updated",
          aggregateType: "situation",
          aggregateId: id,
          payload: {
            version: nextVersion,
            link_type: linkType,
            [column]: linkValue,
          },
          actor: normalized.actor,
        });
        const row = getSituationRow(id);
        response = {
          situation: situationDto(row),
          links: getLinks(id),
          history: null,
          audit_event_id: event.event_id,
          request_id: normalized.request_id,
          version: row.version,
        };
        idempotency.complete(normalized.request_id, { response, resultId: id, resultType: operation });
        bumpDataVersionSafe(db);
      })();
      return response;
    } catch (error) {
      try {
        idempotency.tombstone?.(normalized.request_id);
      } catch {
        // Preserve the original error if cleanup is already terminal.
      }
      throw error;
    }
  }

  function review(situationId, input) {
    const id = normalizeSituationId(situationId);
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw situationError("SITUATION_INPUT_INVALID", "Situation review input is invalid", 400);
    }
    const requestId = normalizeRequestId(input.request_id);
    const actor = requiredText(input.actor, "ACTOR_REQUIRED", "Situation actor is required", MAX_ACTOR_LENGTH);
    const expectedVersion = normalizeExpectedVersion(input.expected_version);
    const observedInboundId = Number(input.observed_inbound_id);
    if (!Number.isSafeInteger(observedInboundId) || observedInboundId < 0) {
      throw situationError("OBSERVED_INBOUND_ID_INVALID", "observed_inbound_id must be a non-negative integer", 400);
    }

    if (isAgentHandoffCaller() && observedInboundId > 0) {
      const observedSpam = db.prepare(`
        SELECT 1
        FROM emails e
        WHERE e.id = ?
          AND NOT (${nonSpamEmailSqlPredicate("e")})
        LIMIT 1
      `).get(observedInboundId);
      if (observedSpam) {
        throw situationError("SPAM_BLOCKED", "Spam emails are blocked from agent access", 403, {
          email_id: observedInboundId,
        });
      }
    }

    const requestHash = hashCanonical("situation-review", 1, {
      situation_id: id,
      actor,
      expected_version: expectedVersion,
      observed_inbound_id: observedInboundId,
    });
    const state = idempotency.begin({ operationId: requestId, operation: "situation_review", requestHash });
    if (state.status === "replay") return state.response;
    if (state.status === "in_progress") throw situationError("IDEMPOTENCY_IN_PROGRESS", "Situation review is already in progress", 409, undefined, true);

    let response;
    try {
      db.transaction(() => {
        const current = getSituationRow(id);
        if (current.version !== expectedVersion) {
          throw situationError("VERSION_CONFLICT", "Situation has changed", 409, { current_version: current.version });
        }
        const agentHandoff = isAgentHandoffCaller();
        const maxRow = agentHandoff
          ? db.prepare(`
            SELECT COALESCE(MAX(inbound_id), 0) AS max_inbound_id
            FROM (
              SELECT e.id AS inbound_id
              FROM situation_emails se
              JOIN emails e ON e.id = se.email_id
              WHERE se.situation_id = ?
                AND e.direction = 'inbound'
                AND ${nonSpamEmailSqlPredicate("e")}
              UNION
              SELECT e2.id AS inbound_id
              FROM situation_threads st
              JOIN emails e2 ON e2.thread_id = st.thread_id
              WHERE st.situation_id = ?
                AND e2.direction = 'inbound'
                AND ${nonSpamEmailSqlPredicate("e2")}
                AND NOT EXISTS (
                  SELECT 1
                  FROM emails e3
                  WHERE e3.thread_id = st.thread_id
                    AND NOT (${nonSpamEmailSqlPredicate("e3")})
                )
            )
          `).get(id, id)
          : db.prepare(`
            SELECT COALESCE(MAX(inbound_id), 0) AS max_inbound_id
            FROM (
              SELECT e.id AS inbound_id
              FROM situation_emails se
              JOIN emails e ON e.id = se.email_id
              WHERE se.situation_id = ? AND e.direction = 'inbound'
              UNION
              SELECT e2.id AS inbound_id
              FROM situation_threads st
              JOIN emails e2 ON e2.thread_id = st.thread_id
              WHERE st.situation_id = ? AND e2.direction = 'inbound'
            )
          `).get(id, id);
        const maxLinkedId = Number(maxRow?.max_inbound_id || 0);

        const cappedObserved = Math.min(observedInboundId, maxLinkedId);
        const nextReviewedId = Math.max(Number(current.reviewed_inbound_id || 0), cappedObserved);

        const updatedAt = nowIso(clock);
        const nextVersion = current.version + 1;
        const changed = db.prepare(`
          UPDATE situations
          SET version = ?, reviewed_inbound_id = ?, updated_at = ?
          WHERE situation_id = ? AND version = ?
        `).run(nextVersion, nextReviewedId, updatedAt, id, expectedVersion);
        if (!changed.changes) throw situationError("VERSION_CONFLICT", "Situation has changed", 409, { current_version: current.version });

        const event = audit.record({
          eventType: "situation_updated",
          aggregateType: "situation",
          aggregateId: id,
          payload: {
            version: nextVersion,
            action: "review_watermark",
            observed_inbound_id: observedInboundId,
            reviewed_inbound_id: nextReviewedId,
            previous_reviewed_inbound_id: current.reviewed_inbound_id,
          },
          actor,
        });

        const row = getSituationRow(id);
        response = {
          situation: situationDto(row),
          links: getLinks(id),
          history: null,
          audit_event_id: event.event_id,
          request_id: requestId,
          version: row.version,
        };
        idempotency.complete(requestId, { response, resultId: id, resultType: "situation_review" });
        bumpDataVersionSafe(db);
      })();
      return response;
    } catch (error) {
      try {
        idempotency.tombstone?.(requestId);
      } catch {
        // Preserve the original error if cleanup is already terminal.
      }
      throw error;
    }
  }

  return Object.freeze({ create, get, list, listHistory, update, review, attachEmail, attachThread });
}
