import { isAgentHandoffCaller } from "../domain/agent-handoff/cli-command-policy.js";
import { isKnowledgeEntrySpam, nonSpamEmailSqlPredicate } from "../infrastructure/sqlite/mail-query-sql.js";
import { compactSearchText, compactSqlExpression } from "../services/search-normalize.js";
import { hashCanonical } from "./canonical.js";
import { WorkspaceError } from "./errors.js";
import { createOperationIdempotencyAdapter } from "./operation-idempotency.js";
import { assertIdempotencyKey, assertPublicId, isKnowledgeEntryId, newPublicId } from "./ids.js";
import { toPublicSensitivity } from "./sensitivity.js";
import { createKnowledgeInjection } from "./knowledge-injection.js";

const KINDS = Object.freeze(["project", "topic"]);
const STATUSES = Object.freeze(["active", "archived"]);
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
export const DEFAULT_DETAIL_LIMIT = 50;
const MAX_TITLE_CODE_POINTS = 200;
const MAX_SUMMARY_CODE_POINTS = 20_000;
const MAX_ACTOR_CODE_POINTS = 128;
const MAX_REASON_CODE_POINTS = 1_000;

function contextError(code, message, status = 400, details, retryable = false) {
  return new WorkspaceError(code, message, { status, details, retryable });
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function codePointLength(value) {
  return Array.from(value).length;
}

function nowIso(clock) {
  const value = typeof clock === "function" ? clock() : clock;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError("Invalid Context clock value");
  return date.toISOString();
}

function assertKnownFields(input, allowed, code) {
  const fields = Reflect.ownKeys(input).filter((key) => typeof key !== "string" || !allowed.includes(key));
  if (fields.length > 0) throw contextError(code, "Context input contains an unknown field", 400, { fields });
}

function requiredText(value, code, label, maximum) {
  if (typeof value !== "string") throw contextError(code, `${label} is invalid`);
  const normalized = value.trim();
  if (!normalized || codePointLength(normalized) > maximum) throw contextError(code, `${label} is invalid`);
  return normalized;
}

function optionalText(value, code, label, maximum, { empty = null } = {}) {
  if (value === null || value === undefined) return empty;
  if (typeof value !== "string") throw contextError(code, `${label} is invalid`);
  const normalized = value.trim();
  if (codePointLength(normalized) > maximum) throw contextError(code, `${label} is invalid`);
  return normalized || empty;
}

function normalizePublicId(value, prefix, code, label) {
  try {
    return assertPublicId(value, prefix);
  } catch {
    throw contextError(code, `${label} is invalid`);
  }
}

function normalizeKnowledgeEntryId(value, code, label) {
  if (!isKnowledgeEntryId(value)) throw contextError(code, `${label} is invalid`);
  return value;
}

function normalizeRequestId(value) {
  // `request_id` is an idempotency key, not a minted public id. The published
  // schema says so and invites any UUID-shaped value; asserting a public id
  // here demanded 26 base32 characters and rejected them one layer below the
  // request validator that had already been corrected.
  try {
    return assertIdempotencyKey(value, "req");
  } catch {
    throw contextError("CONTEXT_REQUEST_ID_INVALID", "Context request_id is invalid");
  }
}

function normalizeContextId(value) {
  return normalizePublicId(value, "ctx", "CONTEXT_ID_INVALID", "Context ID");
}

function normalizeExpectedVersion(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw contextError("CONTEXT_EXPECTED_VERSION_INVALID", "Context expected_version must be a positive integer");
  }
  return value;
}

function normalizeLimit(value) {
  if (value === undefined) return DEFAULT_LIMIT;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_LIMIT) {
    throw contextError("CONTEXT_PAGE_SIZE_INVALID", "Context page size is invalid", 400, { max: MAX_LIMIT });
  }
  return value;
}

function normalizeActor(value) {
  return requiredText(value, "CONTEXT_ACTOR_INVALID", "Context actor", MAX_ACTOR_CODE_POINTS);
}

function normalizeReason(value) {
  return optionalText(value, "CONTEXT_REASON_INVALID", "Context reason", MAX_REASON_CODE_POINTS);
}

function normalizeKind(value) {
  if (!KINDS.includes(value)) throw contextError("CONTEXT_KIND_INVALID", "Context kind is invalid");
  return value;
}

function normalizeStatus(value) {
  if (!STATUSES.includes(value)) throw contextError("CONTEXT_STATUS_INVALID", "Context status is invalid");
  return value;
}

function normalizeTitle(value) {
  return requiredText(value, "CONTEXT_TITLE_INVALID", "Context title", MAX_TITLE_CODE_POINTS);
}

function normalizeSummary(value) {
  return optionalText(value, "CONTEXT_SUMMARY_INVALID", "Context summary", MAX_SUMMARY_CODE_POINTS, { empty: "" });
}

function normalizeCreateInput(input) {
  if (!isPlainObject(input)) throw contextError("CONTEXT_INPUT_INVALID", "Context create input is invalid");
  assertKnownFields(input, ["request_id", "actor", "kind", "title", "summary", "reason"], "CONTEXT_INPUT_INVALID");
  return {
    request_id: normalizeRequestId(input.request_id),
    actor: normalizeActor(input.actor),
    kind: normalizeKind(input.kind),
    title: normalizeTitle(input.title),
    summary: normalizeSummary(input.summary),
    reason: normalizeReason(input.reason),
  };
}

function normalizeReviseInput(input) {
  if (!isPlainObject(input)) throw contextError("CONTEXT_REVISE_INPUT_INVALID", "Context revise input is invalid");
  assertKnownFields(input, ["context_id", "request_id", "actor", "expected_version", "title", "summary", "status", "reason"], "CONTEXT_REVISE_INPUT_INVALID");
  const supplied = {};
  if (Object.hasOwn(input, "title")) supplied.title = normalizeTitle(input.title);
  if (Object.hasOwn(input, "summary")) supplied.summary = normalizeSummary(input.summary);
  if (Object.hasOwn(input, "status")) supplied.status = normalizeStatus(input.status);
  if (Object.keys(supplied).length === 0) throw contextError("CONTEXT_REVISE_EMPTY", "Context revise requires at least one changed field");
  return {
    context_id: normalizeContextId(input.context_id),
    request_id: normalizeRequestId(input.request_id),
    actor: normalizeActor(input.actor),
    expected_version: normalizeExpectedVersion(input.expected_version),
    supplied,
    reason: normalizeReason(input.reason),
  };
}

function normalizeTarget(value) {
  if (!isPlainObject(value)) throw contextError("CONTEXT_TARGET_INVALID", "Context target is invalid");
  assertKnownFields(value, ["type", "id"], "CONTEXT_TARGET_INVALID");
  if (value.type === "situation") {
    return { type: "situation", id: normalizePublicId(value.id, "sit", "CONTEXT_TARGET_INVALID", "Context target") };
  }
  if (value.type === "knowledge") {
    return { type: "knowledge", id: normalizeKnowledgeEntryId(value.id, "CONTEXT_TARGET_INVALID", "Context target") };
  }
  throw contextError("CONTEXT_TARGET_INVALID", "Context target is invalid");
}

function normalizeLinkInput(input, code) {
  if (!isPlainObject(input)) throw contextError(code, "Context link input is invalid");
  assertKnownFields(input, ["context_id", "request_id", "actor", "expected_version", "target", "reason"], code);
  return {
    context_id: normalizeContextId(input.context_id),
    request_id: normalizeRequestId(input.request_id),
    actor: normalizeActor(input.actor),
    expected_version: normalizeExpectedVersion(input.expected_version),
    target: normalizeTarget(input.target),
    reason: normalizeReason(input.reason),
  };
}

function normalizeGetId(value) {
  if (typeof value === "string") return { context_id: normalizeContextId(value), limit: DEFAULT_DETAIL_LIMIT };
  if (!isPlainObject(value)) throw contextError("CONTEXT_ID_INVALID", "Context ID is invalid");
  assertKnownFields(value, ["context_id", "limit"], "CONTEXT_ID_INVALID");
  return {
    context_id: normalizeContextId(value.context_id),
    limit: normalizeLimit(value.limit),
  };
}

function normalizeTimelineInput(value) {
  if (typeof value === "string") return { context_id: normalizeContextId(value), after: null, limit: MAX_LIMIT };
  if (!isPlainObject(value)) throw contextError("CONTEXT_TIMELINE_INPUT_INVALID", "Context timeline input is invalid");
  assertKnownFields(value, ["context_id", "after", "limit"], "CONTEXT_TIMELINE_INPUT_INVALID");
  let after = null;
  if (value.after !== undefined && value.after !== null) after = normalizePublicId(value.after, "ce", "CONTEXT_EVENT_CURSOR_INVALID", "Context event cursor");
  return { context_id: normalizeContextId(value.context_id), after, limit: normalizeLimit(value.limit) };
}

function normalizeListInput(value) {
  if (value === null || value === undefined) return { kind: null, status: null, query: null, after: null, limit: DEFAULT_LIMIT };
  if (!isPlainObject(value)) throw contextError("CONTEXT_FILTERS_INVALID", "Context list filters are invalid");
  assertKnownFields(value, ["kind", "status", "query", "after", "limit"], "CONTEXT_FILTERS_INVALID");
  let query = null;
  if (value.query !== undefined && value.query !== null) {
    query = optionalText(value.query, "CONTEXT_QUERY_INVALID", "Context query", MAX_TITLE_CODE_POINTS);
  }
  return {
    kind: value.kind === undefined || value.kind === null ? null : normalizeKind(value.kind),
    status: value.status === undefined || value.status === null ? null : normalizeStatus(value.status),
    query,
    after: value.after === undefined || value.after === null ? null : normalizeContextId(value.after),
    limit: normalizeLimit(value.limit),
  };
}

function eventDto(row) {
  return {
    schema_version: 1,
    event_id: row.event_id,
    context_id: row.context_id,
    version: row.version,
    event_type: row.event_type,
    actor: row.actor,
    reason: row.reason,
    created_at: row.created_at,
  };
}

function baseContextDto(row, counts) {
  return {
    schema_version: 1,
    context_id: row.context_id,
    version: row.version,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    status: row.status,
    situation_count: counts.situation_count,
    knowledge_count: counts.knowledge_count,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function tableForTarget(target) {
  return target.type === "situation" ? "context_situations" : "context_knowledge";
}

function targetColumn(target) {
  return target.type === "situation" ? "situation_id" : "entry_id";
}

function targetExists(db, target) {
  if (target.type === "situation") return Boolean(db.prepare("SELECT 1 FROM situations WHERE situation_id = ?").get(target.id));
  return Boolean(db.prepare("SELECT 1 FROM knowledge_entries WHERE entry_id = ?").get(target.id));
}

function assertContextStorage(db) {
  const required = ["office_contexts", "context_situations", "context_knowledge", "context_events", "context_audit_events"];
  const missing = required.filter((table) => !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
  if (missing.length > 0) {
    throw contextError("CONTEXT_STORAGE_UNAVAILABLE", "Context storage is unavailable", 503, { missing }, true);
  }
}

export function createContextService({ db, audit, idempotencyStore, clock = () => Date.now() } = {}) {
  if (!db || !audit?.record) throw new TypeError("Context service requires db and audit");
  assertContextStorage(db);
  const idempotency = idempotencyStore || createOperationIdempotencyAdapter({ db, clock });
  // One implementation decides what may be injected, so the context pack,
  // the agent context and search cannot drift apart on status or policy.
  const knowledgeInjection = createKnowledgeInjection({ db, clock: () => new Date(clock()) });

  // Which knowledge columns this database actually has.
  //
  // The knowledge schema is mid-migration: V2 rows carry the redirect and
  // expiry facts, V1 rows do not have those columns at all. Naming a column
  // that is not there is a hard error in SQLite, and a read path that broke on
  // the older schema would take the working product down ahead of its cutover
  // rather than after it. Resolved once per service, not per row.
  const entryColumns = new Set(
    db.prepare("SELECT name FROM pragma_table_info('knowledge_entries')").all()
      .map((row) => row.name),
  );

  function entryColumn(qualified) {
    const column = qualified.split(".").pop();
    return entryColumns.has(column) ? qualified : "NULL";
  }

  function getRow(contextId) {
    const row = db.prepare(`SELECT context_id, version, kind, title, summary, status, created_at, updated_at
      FROM office_contexts WHERE context_id = ?`).get(contextId);
    if (!row) throw contextError("CONTEXT_NOT_FOUND", "Context is not available", 404);
    return row;
  }

  function countsFor(contextId, { knowledgeCount } = {}) {
    const situationCount = Number(db.prepare("SELECT COUNT(*) AS count FROM context_situations WHERE context_id = ?").get(contextId).count || 0);
    if (knowledgeCount !== undefined) {
      return {
        situation_count: situationCount,
        knowledge_count: knowledgeCount,
      };
    }
    if (isAgentHandoffCaller()) {
      const rows = db.prepare(`SELECT k.entry_id, r.revision_id, r.citations_json
        FROM context_knowledge ck
        JOIN knowledge_entries k ON k.entry_id = ck.entry_id
        LEFT JOIN knowledge_revisions r ON r.revision_id = k.current_revision_id
        WHERE ck.context_id = ?`).all(contextId);
      const count = rows.filter((row) => !isKnowledgeEntrySpam(db, row)).length;
      return {
        situation_count: situationCount,
        knowledge_count: count,
      };
    }
    return {
      situation_count: situationCount,
      knowledge_count: Number(db.prepare("SELECT COUNT(*) AS count FROM context_knowledge WHERE context_id = ?").get(contextId).count || 0),
    };
  }

  function contextDto(row, options) {
    return baseContextDto(row, countsFor(row.context_id, options));
  }

  function list(filters) {
    const normalized = normalizeListInput(filters);
    const clauses = [];
    const values = [];
    if (normalized.kind) {
      clauses.push("kind = ?");
      values.push(normalized.kind);
    }
    if (normalized.status) {
      clauses.push("status = ?");
      values.push(normalized.status);
    }
    if (normalized.query) {
      clauses.push(`(${compactSqlExpression("title")} LIKE ? ESCAPE '\\' OR ${compactSqlExpression("summary")} LIKE ? ESCAPE '\\')`);
      const escaped = compactSearchText(normalized.query).replace(/[\\%_]/gu, "\\$&");
      values.push(`%${escaped}%`, `%${escaped}%`);
    }
    if (normalized.after) {
      clauses.push("context_id > ?");
      values.push(normalized.after);
    }
    const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
    const rows = db.prepare(`SELECT context_id, version, kind, title, summary, status, created_at, updated_at
      FROM office_contexts${where} ORDER BY context_id ASC LIMIT ?`).all(...values, normalized.limit);
    return rows.map((row) => contextDto(row));
  }

  function timeline(input) {
    const normalized = normalizeTimelineInput(input);
    getRow(normalized.context_id);
    const clauses = ["context_id = ?"];
    const values = [normalized.context_id];
    if (normalized.after) {
      const cursor = db.prepare("SELECT version FROM context_events WHERE context_id = ? AND event_id = ?")
        .get(normalized.context_id, normalized.after);
      if (!cursor) throw contextError("CONTEXT_EVENT_CURSOR_INVALID", "Context event cursor is invalid");
      clauses.push("version > ?");
      values.push(cursor.version);
    }
    return db.prepare(`SELECT event_id, context_id, version, event_type, actor, reason, created_at
      FROM context_events WHERE ${clauses.join(" AND ")} ORDER BY version ASC, created_at ASC, event_id ASC LIMIT ?`)
      .all(...values, normalized.limit)
      .map(eventDto);
  }

  function linkedSituations(contextId, limit) {
    const totalCount = Number(db.prepare(`SELECT COUNT(*) AS count
      FROM context_situations cs
      JOIN situations s ON s.situation_id = cs.situation_id
      WHERE cs.context_id = ?`).get(contextId).count || 0);
    const items = db.prepare(`SELECT s.situation_id, s.version, s.title, s.priority, s.status, s.deadline_at,
        s.next_follow_up_at, s.updated_at
      FROM context_situations cs
      JOIN situations s ON s.situation_id = cs.situation_id
      WHERE cs.context_id = ?
      ORDER BY s.situation_id ASC
      LIMIT ?`).all(contextId, limit).map((row) => ({
      schema_version: 1,
      situation_id: row.situation_id,
      version: row.version,
      title: row.title,
      priority: row.priority,
      status: row.status,
      deadline_at: row.deadline_at,
      next_follow_up_at: row.next_follow_up_at,
      updated_at: row.updated_at,
    }));
    return {
      items,
      total_count: totalCount,
      returned_count: items.length,
      truncated: totalCount > items.length,
    };
  }

  function linkedKnowledge(contextId, limit) {
    const filterSpam = isAgentHandoffCaller();
    // `merged_into_id`, `valid_until` and `review_due_at` arrive with the V2
    // knowledge schema. The product still initialises through the V1 migration
    // chain, so a consumer that hard-coded them would break the running app
    // before the cutover rather than after it. Read whichever exist.
    const mapRow = (row) => ({
      schema_version: 1,
      entry_id: row.entry_id,
      version: row.version,
      kind: row.kind,
      sensitivity: toPublicSensitivity(row.sensitivity),
      status: row.status,
      // A link outlives what it points at, so the pack is told where a merged
      // entry went and when a linked entry stops being usable.
      merged_into_id: row.merged_into_id ?? null,
      valid_until: row.valid_until ?? null,
      updated_at: row.updated_at,
      current_revision: row.revision_id ? {
        revision_id: row.revision_id,
        revision_no: row.revision_no,
        title: row.title,
        created_at: row.revision_created_at,
      } : null,
    });
    if (filterSpam) {
      const allRows = db.prepare(`SELECT k.entry_id, k.version, k.kind, k.sensitivity, k.status, k.updated_at,
          ${entryColumn("k.merged_into_id")} AS merged_into_id,
          ${entryColumn("k.valid_until")} AS valid_until,
          ${entryColumn("k.review_due_at")} AS review_due_at,
          r.revision_id, r.revision_no, r.title, r.created_at AS revision_created_at, r.citations_json
        FROM context_knowledge ck
        JOIN knowledge_entries k ON k.entry_id = ck.entry_id
        LEFT JOIN knowledge_revisions r ON r.revision_id = k.current_revision_id
        WHERE ck.context_id = ?
        ORDER BY k.entry_id ASC`).all(contextId);
      const filtered = allRows.filter((row) => !isKnowledgeEntrySpam(db, row));
      const items = filtered.slice(0, limit).map(mapRow);
      return {
        items,
        total_count: filtered.length,
        returned_count: items.length,
        truncated: filtered.length > items.length,
      };
    }
    const totalCount = Number(db.prepare(`SELECT COUNT(*) AS count
      FROM context_knowledge ck
      JOIN knowledge_entries k ON k.entry_id = ck.entry_id
      WHERE ck.context_id = ?`).get(contextId).count || 0);
    const items = db.prepare(`SELECT k.entry_id, k.version, k.kind, k.sensitivity, k.status, k.updated_at,
        ${entryColumn("k.merged_into_id")} AS merged_into_id,
        ${entryColumn("k.valid_until")} AS valid_until,
        ${entryColumn("k.review_due_at")} AS review_due_at,
        r.revision_id, r.revision_no, r.title, r.created_at AS revision_created_at
      FROM context_knowledge ck
      JOIN knowledge_entries k ON k.entry_id = ck.entry_id
      LEFT JOIN knowledge_revisions r ON r.revision_id = k.current_revision_id
      WHERE ck.context_id = ?
      ORDER BY k.entry_id ASC
      LIMIT ?`).all(contextId, limit).map(mapRow);
    return {
      items,
      total_count: totalCount,
      returned_count: items.length,
      truncated: totalCount > items.length,
    };
  }

  function derivedEvidence(contextId, limit) {
    const filterSpam = isAgentHandoffCaller();
    const emailJoin = filterSpam ? "JOIN emails e ON e.id = se.email_id" : "";
    const emailSpamClause = filterSpam ? `AND ${nonSpamEmailSqlPredicate("e")}` : "";
    const threadSpamClause = filterSpam
      ? `AND NOT EXISTS (
          SELECT 1
          FROM emails e
          WHERE e.thread_id = st.thread_id
            AND NOT (${nonSpamEmailSqlPredicate("e")})
        )`
      : "";
    const emailTotalCount = Number(db.prepare(`SELECT COUNT(DISTINCT se.email_id) AS count
      FROM context_situations cs
      JOIN situation_emails se ON se.situation_id = cs.situation_id
      ${emailJoin}
      WHERE cs.context_id = ? ${emailSpamClause}`).get(contextId).count || 0);
    const emailIds = db.prepare(`SELECT DISTINCT se.email_id
      FROM context_situations cs
      JOIN situation_emails se ON se.situation_id = cs.situation_id
      ${emailJoin}
      WHERE cs.context_id = ? ${emailSpamClause} ORDER BY se.email_id ASC LIMIT ?`).all(contextId, limit).map((row) => row.email_id);
    const threadTotalCount = Number(db.prepare(`SELECT COUNT(DISTINCT st.thread_id) AS count
      FROM context_situations cs
      JOIN situation_threads st ON st.situation_id = cs.situation_id
      WHERE cs.context_id = ? ${threadSpamClause}`).get(contextId).count || 0);
    const threadIds = db.prepare(`SELECT DISTINCT st.thread_id
      FROM context_situations cs
      JOIN situation_threads st ON st.situation_id = cs.situation_id
      WHERE cs.context_id = ? ${threadSpamClause} ORDER BY st.thread_id ASC LIMIT ?`).all(contextId, limit).map((row) => row.thread_id);
    return {
      email_ids: emailIds,
      thread_ids: threadIds,
      email_count: emailTotalCount,
      thread_count: threadTotalCount,
      detail: {
        email: {
          total_count: emailTotalCount,
          returned_count: emailIds.length,
          truncated: emailTotalCount > emailIds.length,
        },
        thread: {
          total_count: threadTotalCount,
          returned_count: threadIds.length,
          truncated: threadTotalCount > threadIds.length,
        },
      },
    };
  }

  function timelineDetail(contextId, limit) {
    const totalCount = Number(db.prepare("SELECT COUNT(*) AS count FROM context_events WHERE context_id = ?").get(contextId).count || 0);
    const items = db.prepare(`SELECT event_id, context_id, version, event_type, actor, reason, created_at
      FROM context_events WHERE context_id = ? ORDER BY version ASC, created_at ASC, event_id ASC LIMIT ?`)
      .all(contextId, limit)
      .map(eventDto);
    return {
      items,
      total_count: totalCount,
      returned_count: items.length,
      truncated: totalCount > items.length,
    };
  }

  function get(input) {
    const normalized = normalizeGetId(input);
    const contextId = normalized.context_id;
    const row = getRow(contextId);
    const situations = linkedSituations(contextId, normalized.limit);
    const knowledge = linkedKnowledge(contextId, normalized.limit);
    const evidence = derivedEvidence(contextId, normalized.limit);
    const timelineResult = timelineDetail(contextId, normalized.limit);
    return {
      context: contextDto(row, { knowledgeCount: knowledge.total_count }),
      linked_situations: situations.items,
      linked_knowledge: knowledge.items,
      derived_mail_thread_evidence: {
        email_ids: evidence.email_ids,
        thread_ids: evidence.thread_ids,
        email_count: evidence.email_count,
        thread_count: evidence.thread_count,
      },
      timeline: timelineResult.items,
      detail: {
        schema_version: 1,
        limit: normalized.limit,
        linked_situations: {
          total_count: situations.total_count,
          returned_count: situations.returned_count,
          truncated: situations.truncated,
        },
        linked_knowledge: {
          total_count: knowledge.total_count,
          returned_count: knowledge.returned_count,
          truncated: knowledge.truncated,
        },
        derived_mail_thread_evidence: evidence.detail,
        timeline: {
          total_count: timelineResult.total_count,
          returned_count: timelineResult.returned_count,
          truncated: timelineResult.truncated,
        },
      },
    };
  }

  function beginMutation({ requestId, operation, request }) {
    const requestHash = hashCanonical(operation, 1, request);
    const state = idempotency.begin({ operationId: requestId, operation, requestHash });
    if (state.status === "replay") return state;
    if (state.status === "in_progress") {
      throw contextError("IDEMPOTENCY_IN_PROGRESS", "Context mutation is already in progress", 409, undefined, true);
    }
    return state;
  }

  function abortMutation(requestId) {
    try {
      idempotency.tombstone(requestId);
    } catch {
      // Preserve the operation error; a tombstone is only cleanup for failed work.
    }
  }

  function appendEvent({ contextId, version, eventType, actor, reason, timestamp }) {
    const event = {
      event_id: newPublicId("ce"),
      context_id: contextId,
      version,
      event_type: eventType,
      actor,
      reason,
      created_at: timestamp,
    };
    db.prepare(`INSERT INTO context_events
      (event_id, context_id, version, event_type, actor, reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(event.event_id, event.context_id, event.version, event.event_type, event.actor, event.reason, event.created_at);
    return event;
  }

  function recordAudit({ eventType, contextId, actor, payload }) {
    return audit.record({
      eventType,
      aggregateType: "context",
      aggregateId: contextId,
      payload,
      actor,
    });
  }

  function create(input) {
    const normalized = normalizeCreateInput(input);
    const state = beginMutation({
      requestId: normalized.request_id,
      operation: "context_create",
      request: {
        actor: normalized.actor,
        kind: normalized.kind,
        title: normalized.title,
        summary: normalized.summary,
        reason: normalized.reason,
      },
    });
    if (state.status === "replay") return state.response;
    const contextId = newPublicId("ctx");
    const timestamp = nowIso(clock);
    try {
      let response;
      db.transaction(() => {
        db.prepare(`INSERT INTO office_contexts
          (context_id, version, kind, title, summary, status, created_at, updated_at)
          VALUES (?, 1, ?, ?, ?, 'active', ?, ?)`)
          .run(contextId, normalized.kind, normalized.title, normalized.summary, timestamp, timestamp);
        const event = appendEvent({ contextId, version: 1, eventType: "created", actor: normalized.actor, reason: normalized.reason, timestamp });
        const auditEvent = recordAudit({
          eventType: "context_created",
          contextId,
          actor: normalized.actor,
          payload: { version: 1, kind: normalized.kind, status: "active" },
        });
        response = {
          context: contextDto(getRow(contextId)),
          event: eventDto(event),
          audit_event_id: auditEvent.event_id,
          request_id: normalized.request_id,
        };
        idempotency.complete(normalized.request_id, { response, resultId: contextId, resultType: "context" });
      })();
      return response;
    } catch (error) {
      abortMutation(normalized.request_id);
      throw error;
    }
  }

  function revise(input) {
    const normalized = normalizeReviseInput(input);
    const state = beginMutation({
      requestId: normalized.request_id,
      operation: "context_revise",
      request: {
        context_id: normalized.context_id,
        actor: normalized.actor,
        expected_version: normalized.expected_version,
        supplied: normalized.supplied,
        reason: normalized.reason,
      },
    });
    if (state.status === "replay") return state.response;
    const timestamp = nowIso(clock);
    try {
      let response;
      db.transaction(() => {
        const current = getRow(normalized.context_id);
        if (current.version !== normalized.expected_version) {
          throw contextError("CONTEXT_VERSION_CONFLICT", "Context version is stale", 409, { current_version: current.version });
        }
        const next = {
          title: Object.hasOwn(normalized.supplied, "title") ? normalized.supplied.title : current.title,
          summary: Object.hasOwn(normalized.supplied, "summary") ? normalized.supplied.summary : current.summary,
          status: Object.hasOwn(normalized.supplied, "status") ? normalized.supplied.status : current.status,
        };
        const nextVersion = current.version + 1;
        db.prepare(`UPDATE office_contexts
          SET version = ?, title = ?, summary = ?, status = ?, updated_at = ?
          WHERE context_id = ? AND version = ?`)
          .run(nextVersion, next.title, next.summary, next.status, timestamp, normalized.context_id, current.version);
        const event = appendEvent({ contextId: normalized.context_id, version: nextVersion, eventType: "updated", actor: normalized.actor, reason: normalized.reason, timestamp });
        const auditEvent = recordAudit({
          eventType: "context_updated",
          contextId: normalized.context_id,
          actor: normalized.actor,
          payload: { version: nextVersion, status: next.status },
        });
        response = {
          context: contextDto(getRow(normalized.context_id)),
          event: eventDto(event),
          audit_event_id: auditEvent.event_id,
          request_id: normalized.request_id,
        };
        idempotency.complete(normalized.request_id, { response, resultId: normalized.context_id, resultType: "context" });
      })();
      return response;
    } catch (error) {
      abortMutation(normalized.request_id);
      throw error;
    }
  }

  function mutateLink(input, { operation, linking }) {
    const normalized = normalizeLinkInput(input, linking ? "CONTEXT_LINK_INPUT_INVALID" : "CONTEXT_UNLINK_INPUT_INVALID");
    const state = beginMutation({
      requestId: normalized.request_id,
      operation,
      request: {
        context_id: normalized.context_id,
        actor: normalized.actor,
        expected_version: normalized.expected_version,
        target: normalized.target,
        reason: normalized.reason,
      },
    });
    if (state.status === "replay") return state.response;
    const timestamp = nowIso(clock);
    try {
      let response;
      db.transaction(() => {
        const current = getRow(normalized.context_id);
        if (current.version !== normalized.expected_version) {
          throw contextError("CONTEXT_VERSION_CONFLICT", "Context version is stale", 409, { current_version: current.version });
        }
        const table = tableForTarget(normalized.target);
        const column = targetColumn(normalized.target);
        const linked = db.prepare(`SELECT 1 FROM ${table} WHERE context_id = ? AND ${column} = ?`).get(normalized.context_id, normalized.target.id);
        if (linking && !targetExists(db, normalized.target)) {
          throw contextError("CONTEXT_TARGET_NOT_FOUND", "Context target is not available", 404, { target_type: normalized.target.type });
        }
        if (linking && linked) throw contextError("CONTEXT_TARGET_ALREADY_LINKED", "Context target is already linked", 409);
        if (!linking && !linked) throw contextError("CONTEXT_TARGET_LINK_NOT_FOUND", "Context target link is not available", 404);
        const nextVersion = current.version + 1;
        if (linking) {
          db.prepare(`INSERT INTO ${table} (context_id, ${column}, created_at) VALUES (?, ?, ?)`)
            .run(normalized.context_id, normalized.target.id, timestamp);
        } else {
          db.prepare(`DELETE FROM ${table} WHERE context_id = ? AND ${column} = ?`)
            .run(normalized.context_id, normalized.target.id);
        }
        const updated = db.prepare("UPDATE office_contexts SET version = ?, updated_at = ? WHERE context_id = ? AND version = ?")
          .run(nextVersion, timestamp, normalized.context_id, current.version);
        if (updated.changes !== 1) throw contextError("CONTEXT_VERSION_CONFLICT", "Context version is stale", 409, { current_version: current.version });
        const action = linking ? "linked" : "unlinked";
        const eventType = normalized.target.type === "situation" ? `situation_${action}` : `knowledge_${action}`;
        const auditType = normalized.target.type === "situation" ? `context_situation_${action}` : `context_knowledge_${action}`;
        const event = appendEvent({ contextId: normalized.context_id, version: nextVersion, eventType, actor: normalized.actor, reason: normalized.reason, timestamp });
        const auditEvent = recordAudit({
          eventType: auditType,
          contextId: normalized.context_id,
          actor: normalized.actor,
          payload: { version: nextVersion, target_type: normalized.target.type, target_id: normalized.target.id },
        });
        response = {
          context: contextDto(getRow(normalized.context_id)),
          event: eventDto(event),
          audit_event_id: auditEvent.event_id,
          request_id: normalized.request_id,
        };
        idempotency.complete(normalized.request_id, { response, resultId: normalized.context_id, resultType: "context" });
      })();
      return response;
    } catch (error) {
      abortMutation(normalized.request_id);
      throw error;
    }
  }

  function link(input) {
    return mutateLink(input, { operation: "context_link", linking: true });
  }

  function unlink(input) {
    return mutateLink(input, { operation: "context_unlink", linking: false });
  }

  /**
   * What may actually be injected for this context, and what was held back.
   *
   * The linked list above is history and stays complete; this is the
   * execution view, and it is deliberately a different thing.
   */
  function injectKnowledge(input) {
    if (!isPlainObject(input)) throw contextError("CONTEXT_KNOWLEDGE_INPUT_INVALID", "Context knowledge input is invalid");
    assertKnownFields(
      input,
      ["context_id", "principal", "scope_id", "max_entries", "max_chars", "include_expired"],
      "CONTEXT_KNOWLEDGE_INPUT_INVALID",
    );
    const contextId = normalizeContextId(input.context_id);
    const row = getRow(contextId);
    const entryIds = db.prepare(
      "SELECT entry_id FROM context_knowledge WHERE context_id = ? ORDER BY entry_id ASC",
    ).all(contextId).map((item) => item.entry_id);
    return knowledgeInjection.inject({
      principal: input.principal,
      scope_id: input.scope_id,
      entry_ids: entryIds,
      max_entries: input.max_entries,
      max_chars: input.max_chars,
      include_expired: input.include_expired,
      context_id: row.context_id,
    });
  }

  return Object.freeze({ create, revise, link, unlink, get, list, timeline, injectKnowledge });
}
