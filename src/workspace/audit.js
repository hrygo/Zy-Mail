import { hashCanonical, stableStringify } from "./canonical.js";
import { WorkspaceError } from "./errors.js";
import { newPublicId } from "./ids.js";

const PRIVATE_KEYS = /^(?:absolute_)?path$|^body$|^content$|^cookie$|^html$|^password$|^secret$|^sid$|^text$|^token$/i;
const CONTEXT_AUDIT_EVENT_TYPES = new Set([
  "context_created",
  "context_updated",
  "context_situation_linked",
  "context_situation_unlinked",
  "context_knowledge_linked",
  "context_knowledge_unlinked",
]);
const MAX_AUDIT_LIMIT = 201;

function assertSafe(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number") return;
  if (Array.isArray(value)) return value.forEach(assertSafe);
  if (!value || typeof value !== "object") throw new WorkspaceError("AUDIT_PAYLOAD_INVALID", "Audit payload must be JSON", { status: 422 });
  for (const [key, child] of Object.entries(value)) {
    if (PRIVATE_KEYS.test(key)) throw new WorkspaceError("AUDIT_PAYLOAD_INVALID", "Audit payload contains a private field", { status: 422 });
    assertSafe(child);
  }
}

function iso(clock) {
  return new Date(typeof clock === "function" ? clock() : Date.now()).toISOString();
}

function tableExists(db, table) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

function contextAuditUnavailable() {
  return new WorkspaceError("AUDIT_CONTEXT_STORAGE_UNAVAILABLE", "Context audit storage is unavailable", {
    status: 503,
    retryable: true,
    details: { table: "context_audit_events" },
  });
}

function normalizeAfter(after) {
  if (after === undefined || after === null) return null;
  if (!after || typeof after !== "object" || Array.isArray(after)
    || typeof after.created_at !== "string" || !after.created_at
    || typeof after.event_id !== "string" || !after.event_id) {
    throw new WorkspaceError("AUDIT_CURSOR_INVALID", "Audit cursor is invalid", { status: 400 });
  }
  return { created_at: after.created_at, event_id: after.event_id };
}

function contextAuditTable(db) {
  if (!tableExists(db, "context_audit_events")) throw contextAuditUnavailable();
  return "context_audit_events";
}

function auditColumns() {
  return "event_id, event_type, aggregate_type, aggregate_id, payload_hash, actor, created_at";
}

export function createAuditService({ db, clock = () => Date.now() } = {}) {
  if (!db) throw new TypeError("Audit service requires db");

  function record({ eventType, aggregateType, aggregateId, payload = {}, actor = "system" } = {}) {
    if (typeof eventType !== "string" || typeof aggregateType !== "string" || typeof aggregateId !== "string" || typeof actor !== "string") throw new WorkspaceError("AUDIT_INPUT_INVALID", "Audit event identity is invalid", { status: 400 });
    assertSafe(payload);
    const isContextAudit = aggregateType === "context";
    const table = isContextAudit ? contextAuditTable(db) : "workspace_events";
    if (isContextAudit && !CONTEXT_AUDIT_EVENT_TYPES.has(eventType)) {
      throw new WorkspaceError("AUDIT_CONTEXT_EVENT_INVALID", "Context audit event type is invalid", { status: 400 });
    }
    const eventId = newPublicId("evt");
    const now = iso(clock);
    db.prepare(`INSERT INTO ${table}
      (event_id, event_type, aggregate_type, aggregate_id, payload_hash, payload_json, actor, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(eventId, eventType, aggregateType, aggregateId, hashCanonical("audit-payload", 1, payload), stableStringify(payload), actor, now);
    // The generation counter is a monotonic "something was audited" stamp that
    // page tokens compare against. It lives in `webui_meta` because epoch 2 has
    // no general workspace key/value table, and it is deliberately bumped by
    // the same statement that appends the event so a reader can never see one
    // without the other.
    db.prepare(`
      INSERT INTO webui_meta (key, value, updated_at) VALUES ('workspace_generation', '1', ?)
      ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1, updated_at = excluded.updated_at
    `).run(now);
    return { event_id: eventId, event_type: eventType, aggregate_type: aggregateType, aggregate_id: aggregateId, created_at: now };
  }

  function list({ aggregateType, aggregateId, limit = 200, after = null } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_AUDIT_LIMIT) throw new WorkspaceError("AUDIT_LIMIT_INVALID", "Audit limit is invalid", { status: 400 });
    const cursor = normalizeAfter(after);
    const values = [];
    const clauses = [];
    if (aggregateType !== undefined && aggregateType !== null) {
      if (typeof aggregateType !== "string" || !aggregateType) throw new WorkspaceError("AUDIT_INPUT_INVALID", "Audit aggregate type is invalid", { status: 400 });
      if (aggregateType === "context") contextAuditTable(db);
      clauses.push("aggregate_type = ?");
      values.push(aggregateType);
    }
    if (aggregateId !== undefined && aggregateId !== null) {
      if (typeof aggregateId !== "string" || !aggregateId) throw new WorkspaceError("AUDIT_INPUT_INVALID", "Audit aggregate ID is invalid", { status: 400 });
      clauses.push("aggregate_id = ?");
      values.push(aggregateId);
    }
    if (cursor) {
      clauses.push("(created_at < ? OR (created_at = ? AND event_id < ?))");
      values.push(cursor.created_at, cursor.created_at, cursor.event_id);
    }
    if (aggregateType === "context") {
      const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
      return db.prepare(`SELECT ${auditColumns()} FROM context_audit_events${where} ORDER BY created_at DESC, event_id DESC LIMIT ?`).all(...values, limit);
    }
    if (aggregateType !== undefined && aggregateType !== null) {
      const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
      return db.prepare(`SELECT ${auditColumns()} FROM workspace_events${where} ORDER BY created_at DESC, event_id DESC LIMIT ?`).all(...values, limit);
    }

    const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
    if (!tableExists(db, "context_audit_events")) {
      return db.prepare(`SELECT ${auditColumns()} FROM workspace_events${where} ORDER BY created_at DESC, event_id DESC LIMIT ?`).all(...values, limit);
    }
    return db.prepare(`SELECT ${auditColumns()} FROM (
      SELECT ${auditColumns()} FROM workspace_events
      UNION ALL
      SELECT ${auditColumns()} FROM context_audit_events
    ) AS audit_events${where} ORDER BY created_at DESC, event_id DESC LIMIT ?`).all(...values, limit);
  }

  return Object.freeze({ record, list });
}
