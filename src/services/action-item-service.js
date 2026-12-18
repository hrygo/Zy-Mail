/**
 * Shared action-item query and state machine for CLI and WebUI.
 *
 * ISS-025 invariants:
 * - ONE transition dispatcher encodes the allowed `from -> to` edges; every
 *   state change (PATCH, compat /complete, CLI) flows through it.
 * - `version` is mandatory for update/complete writes; the conditional
 *   `UPDATE ... WHERE id = ? AND version = ?` with `changes === 1` is the only
 *   success signal (optimistic lock).
 * - Every successful transition bumps `version` and writes a minimal audit
 *   event in the same transaction. Audit JSON carries only description,
 *   deadline, priority, status, outcome and version — never email or Feishu fields.
 * - Hard delete writes an explicit `delete` event; `action_item_events` no
 *   longer cascades from `action_items` (migration 020), so history survives.
 */

import { bumpWebuiDataVersion, LEVEL_SUBQUERY } from "../db/index.js";
import { ACTION_ITEM_ORDER_SQL } from "./action-item-order.js";

function bumpDataVersionSafe(db) {
  try {
    bumpWebuiDataVersion(db);
  } catch {
    // Some lightweight test fixtures omit webui_meta; ignore when unavailable.
  }
}

function actionError(code, message, status = 400) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  error.statusCode = status;
  return error;
}

const STATUSES = Object.freeze(["pending", "done", "skipped"]);

/** Insert only actions admitted by a sealed daily v2 analysis. */
export function upsertDailyAdmittedActions(db, groups) {
  const lookup = db.prepare('SELECT id FROM emails WHERE message_id = ? LIMIT 1');
  const insert = db.prepare(`
    INSERT INTO action_items (email_id, description, deadline, priority, admission_key, outcome, status)
    VALUES (?, ?, ?, ?, ?, ?, 'pending')
    ON CONFLICT(email_id, admission_key) WHERE admission_key IS NOT NULL DO NOTHING
  `);
  return db.transaction(() => {
    let inserted = 0;
    for (const group of groups) {
      const mail = lookup.get(group.message_id);
      if (!mail) throw actionError('ACTION_DAILY_SOURCE_MISSING', 'An admitted daily action has no local mail');
      for (const item of group.items) {
        inserted += insert.run(mail.id, item.description.trim(), item.deadline,
          item.priority === 'high' ? 'high' : 'normal', item.admission_key, item.outcome).changes;
      }
    }
    return inserted;
  })();
}

/** Exact mail/thread links first, then a bounded current-subject query. */
export function dailyActionCandidates(db,{briefing,principal,query=''}) {
  if(!principal?.scopes?.includes('personal')||!principal.capabilities?.includes('knowledge_read'))throw actionError('READ_DENIED','Personal read scope required',403);
  const ids=briefing.emails.map(e=>e.mail_index??e.db_id).filter(Number.isSafeInteger);
  const threads=[...new Set(briefing.emails.map(e=>e.thread_id).filter(Boolean))];
  const exact=[ids.length?`ai.email_id IN (${ids.map(()=>'?').join(',')})`:'0',
    threads.length?`e.thread_id IN (${threads.map(()=>'?').join(',')})`:'0'].join(' OR ');
  const words=query.split(/\s+/).filter(Boolean).slice(0,8);
  const keyword=words.length?words.map(()=>"ai.description LIKE ? ESCAPE '\\'").join(' OR '):'0';
  const args=[...ids,...threads,...words.map(w=>`%${w.replace(/[\\%_]/g,'\\$&')}%`)];
  const rows=db.prepare(`SELECT ai.id AS action_id,ai.version,ai.status,ai.description,ai.deadline,ai.priority,
      ai.situation_id,ai.email_id,e.thread_id,CASE WHEN (${exact}) THEN 0 ELSE 1 END AS match_rank
    FROM action_items ai JOIN emails e ON e.id=ai.email_id
    WHERE (${exact}) OR (ai.status='pending' AND (${keyword}))
    ORDER BY match_rank,ai.id LIMIT 61`).all(...ids,...threads,...args);
  return {items:rows.slice(0,60).map(r=>({...r,source:'local_task',as_of:briefing.generated_at??null})),complete:rows.length<=60};
}

/** The single authoritative transition table (ISS-025 acceptance rubric). */
const ACTION_ITEM_TRANSITIONS = Object.freeze({
  pending: Object.freeze(["done", "skipped"]),
  done: Object.freeze(["pending"]),
  skipped: Object.freeze(["pending"]),
});

/** Target status -> audit event_type for an actual state transition. */
const TRANSITION_EVENT_TYPES = Object.freeze({
  done: "complete",
  skipped: "skip",
  pending: "reopen",
});

export function assertActionItemTransition(from, to) {
  if (!Object.hasOwn(ACTION_ITEM_TRANSITIONS, from) || !ACTION_ITEM_TRANSITIONS[from].includes(to)) {
    throw actionError("INVALID_TRANSITION", `Action item transition ${from} -> ${to} is not allowed`, 400);
  }
}

function versionConflictError(current) {
  const err = actionError("VERSION_CONFLICT", "数据已被其他页面修改，请刷新后重试", 409);
  // `item` is the raw current row for local callers only; WebUI routes must
  // project it through their public shape before serializing an error response.
  err.details = { current_version: current?.version ?? 0, item: current ?? null };
  return err;
}

function normalizeRequiredVersion(value) {
  if (value === undefined || value === null || value === "") {
    throw actionError("MISSING_VERSION", "version is required for action item updates", 400);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw actionError("INVALID_VERSION", "version must be a non-negative integer", 400);
  }
  return parsed;
}

/** Minimal audit projection: never leak email or Feishu internal fields into events. */
function auditSnapshot(item) {
  if (!item) return null;
  return JSON.stringify({
    description: item.description ?? null,
    deadline: item.deadline ?? null,
    priority: item.priority ?? null,
    status: item.status ?? null,
    outcome: item.outcome ?? null,
    version: item.version ?? null,
  });
}

const EXPLICIT_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

function validatePlannedFor(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw actionError("INVALID_DATE", "planned_for must be a valid YYYY-MM-DD date", 400);
  }
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
    throw actionError("INVALID_DATE", "planned_for must be a valid calendar date", 400);
  }
  return value;
}

function validateSnoozedUntil(value) {
  if (value === null || value === undefined || value === "") return null;
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!EXPLICIT_TIMESTAMP.test(trimmed) || !Number.isFinite(Date.parse(trimmed))) {
    throw actionError("INVALID_TIMESTAMP", "snoozed_until must be an ISO timestamp with explicit timezone offset", 400);
  }
  return trimmed;
}

function validateSituationAttachment(db, situationId) {
  if (situationId === null || situationId === undefined || situationId === "") return null;
  const sit = db.prepare("SELECT situation_id, status FROM situations WHERE situation_id = ?").get(situationId);
  if (!sit) {
    throw actionError("SITUATION_NOT_FOUND", "Situation not found", 404);
  }
  if (["completed", "ignored"].includes(sit.status)) {
    throw actionError("SITUATION_INACTIVE", "Cannot attach action to closed or ignored situation", 409);
  }
  return situationId;
}

function normalizeFilter(value, allowed, fallback) {
  return allowed.has(value) ? value : fallback;
}

export function listActionItems(db, filters = {}) {
  const status = normalizeFilter(filters.status || "pending", new Set(["pending", "done", "skipped", "all"]), "pending");
  const priority = normalizeFilter(filters.priority || "all", new Set(["high", "normal", "all"]), "all");
  const clauses = [];
  const params = [];
  if (status !== "all") { clauses.push("ai.status = ?"); params.push(status); }
  if (priority !== "all") { clauses.push("ai.priority = ?"); params.push(priority); }
  if (filters.emailId !== undefined) {
    const emailId = Number(filters.emailId);
    if (!Number.isSafeInteger(emailId) || emailId < 1) throw actionError("INVALID_ID", "Invalid email ID");
    clauses.push("ai.email_id = ?"); params.push(emailId);
  }
  if (filters.sourceTriage === "handled") {
    clauses.push("EXISTS (SELECT 1 FROM email_triage et WHERE et.email_id = ai.email_id AND et.state = 'handled')");
  } else if (filters.sourceTriage !== undefined && filters.sourceTriage !== "all") {
    throw actionError("INVALID_FILTER", "Invalid source triage filter");
  }
  if (filters.repliedOnly === true) {
    // "Replied but still open": the source inbound mail has a settled
    // handled state AND a locally observed outbound reply in the same
    // thread. Triage alone is not enough — a mail can be handled without
    // any reply — and an outbound row alone is not enough either, because
    // the source may still be open. Both together identify the unclosed
    // loop this closure flow is designed to surface.
    clauses.push(`EXISTS (SELECT 1 FROM email_triage et WHERE et.email_id = ai.email_id AND et.state = 'handled')`);
    clauses.push(`EXISTS (
      SELECT 1 FROM emails src
      JOIN emails sent ON sent.thread_id = src.thread_id
        AND sent.direction = 'outbound'
        AND sent.thread_id IS NOT NULL
      WHERE src.id = ai.email_id AND src.direction = 'inbound'
    )`);
  } else if (filters.repliedOnly !== undefined && filters.repliedOnly !== false) {
    throw actionError("INVALID_FILTER", "Invalid replied filter");
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  return db.prepare(`
    SELECT
      ai.id, ai.email_id, ai.description, ai.outcome, ai.deadline, ai.priority, ai.status,
      ai.feishu_task_id, ai.situation_id, ai.planned_for, ai.snoozed_until,
      ai.version, ai.created_at, ai.updated_at,
      e.subject, e.from_name, e.from_addr, e.date,
      c.level
    FROM action_items ai
    JOIN emails e ON e.id = ai.email_id
    LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    ${where}
    ORDER BY ${ACTION_ITEM_ORDER_SQL}
  `).all(...params);
}

export function readActionItem(db, id) {
  return db.prepare(`
    SELECT
      ai.id, ai.email_id, ai.description, ai.outcome, ai.deadline, ai.priority, ai.status,
      ai.feishu_task_id, ai.situation_id, ai.planned_for, ai.snoozed_until,
      ai.version, ai.created_at, ai.updated_at,
      e.subject, e.from_name, e.from_addr, e.date,
      c.level
    FROM action_items ai
    JOIN emails e ON e.id = ai.email_id
    LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    WHERE ai.id = ?
  `).get(id);
}

export function createActionItem(db, {
  emailId,
  description,
  deadline = null,
  priority = "normal",
  situation_id = null,
  planned_for = null,
  snoozed_until = null,
  actor = "local_user",
}) {
  const id = Number(emailId);
  if (!Number.isSafeInteger(id) || id < 1) throw actionError("INVALID_ID", "Invalid email ID");
  const desc = String(description || "").trim();
  if (!desc) throw actionError("INVALID_DESCRIPTION", "Action item description is required");

  const validatedSituationId = validateSituationAttachment(db, situation_id);
  const validatedPlannedFor = validatePlannedFor(planned_for);
  const validatedSnoozedUntil = validateSnoozedUntil(snoozed_until);

  let createdItem = null;
  db.transaction(() => {
    const res = db.prepare(`
      INSERT INTO action_items (
        email_id, description, deadline, priority, status,
        situation_id, planned_for, snoozed_until,
        version, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, 0, datetime('now'), datetime('now'))
    `).run(id, desc, deadline, priority, validatedSituationId, validatedPlannedFor, validatedSnoozedUntil);

    createdItem = readActionItem(db, res.lastInsertRowid);

    db.prepare(`
      INSERT INTO action_item_events (action_item_id, email_id, event_type, before_json, after_json, actor, created_at)
      VALUES (?, ?, 'create', NULL, ?, ?, datetime('now'))
    `).run(createdItem.id, id, auditSnapshot(createdItem), actor);
    bumpDataVersionSafe(db);
  })();

  return createdItem;
}

/**
 * Generic update. Content-only edits keep the current status; any status
 * change must pass the shared transition dispatcher. `version` is mandatory
 * and the conditional UPDATE is the only success signal.
 */
export function updateActionItem(db, id, {
  description,
  deadline,
  priority,
  status,
  situation_id,
  planned_for,
  snoozed_until,
  version,
  actor = "local_user",
}) {
  const itemId = Number(id);
  if (!Number.isSafeInteger(itemId) || itemId < 1) throw actionError("INVALID_ID", "Invalid action item ID");

  const expectedVersion = normalizeRequiredVersion(version);

  const existing = readActionItem(db, itemId);
  if (!existing) throw actionError("NOT_FOUND", "Action item not found", 404);

  if (expectedVersion !== Number(existing.version || 0)) {
    throw versionConflictError(existing);
  }

  const newDesc = description !== undefined ? String(description).trim() : existing.description;
  const newDeadline = deadline !== undefined ? deadline : existing.deadline;
  const newPriority = priority !== undefined ? priority : existing.priority;
  const newStatus = status !== undefined ? status : existing.status;

  if (!STATUSES.includes(newStatus)) {
    throw actionError("INVALID_STATUS", `Invalid status: ${newStatus}`);
  }

  const statusChanged = existing.status !== newStatus;
  if (statusChanged) {
    assertActionItemTransition(existing.status, newStatus);
  }

  let newSituationId = existing.situation_id;
  if (situation_id !== undefined) {
    newSituationId = validateSituationAttachment(db, situation_id);
  }

  let newPlannedFor = existing.planned_for;
  if (planned_for !== undefined) {
    newPlannedFor = validatePlannedFor(planned_for);
  }

  let newSnoozedUntil = existing.snoozed_until;
  if (snoozed_until !== undefined) {
    newSnoozedUntil = validateSnoozedUntil(snoozed_until);
  }

  const eventType = statusChanged ? TRANSITION_EVENT_TYPES[newStatus] : "update";

  let updatedItem = null;
  db.transaction(() => {
    const updateResult = db.prepare(`
      UPDATE action_items
      SET description = ?, deadline = ?, priority = ?, status = ?,
          situation_id = ?, planned_for = ?, snoozed_until = ?,
          version = version + 1, updated_at = datetime('now')
      WHERE id = ? AND version = ?
    `).run(newDesc, newDeadline, newPriority, newStatus, newSituationId, newPlannedFor, newSnoozedUntil, itemId, expectedVersion);

    if (Number(updateResult?.changes || 0) !== 1) {
      throw versionConflictError(readActionItem(db, itemId));
    }

    updatedItem = readActionItem(db, itemId);

    db.prepare(`
      INSERT INTO action_item_events (action_item_id, email_id, event_type, before_json, after_json, actor, created_at)
      VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
    `).run(itemId, existing.email_id, eventType, auditSnapshot(existing), auditSnapshot(updatedItem), actor);
    bumpDataVersionSafe(db);
  })();

  return updatedItem;
}

/**
 * Hard delete. Writes an explicit `delete` audit event in the same
 * transaction; events survive the delete because action_item_events no
 * longer cascades from action_items (migration 020).
 */
export function deleteActionItem(db, id, { version, actor = "local_user" } = {}) {
  const itemId = Number(id);
  if (!Number.isSafeInteger(itemId) || itemId < 1) throw actionError("INVALID_ID", "Invalid action item ID");

  const existing = readActionItem(db, itemId);
  if (!existing) throw actionError("NOT_FOUND", "Action item not found", 404);

  const expectedVersion = version !== undefined && version !== null && version !== ""
    ? normalizeRequiredVersion(version)
    : Number(existing.version || 0);
  if (expectedVersion !== Number(existing.version || 0)) {
    throw versionConflictError(existing);
  }

  db.transaction(() => {
    const res = db.prepare("DELETE FROM action_items WHERE id = ? AND version = ?").run(itemId, expectedVersion);
    if (Number(res?.changes || 0) !== 1) {
      throw versionConflictError(readActionItem(db, itemId));
    }

    db.prepare(`
      INSERT INTO action_item_events (action_item_id, email_id, event_type, before_json, after_json, actor, created_at)
      VALUES (?, ?, 'delete', ?, NULL, ?, datetime('now'))
    `).run(itemId, existing.email_id, auditSnapshot(existing), actor);
    bumpDataVersionSafe(db);
  })();

  return { success: true, id: itemId };
}

/**
 * Complete one action item (compat entry point). Delegates the pending -> done
 * edge to the shared dispatcher so version bump and audit event are identical
 * to a PATCH `{status: "done"}`. SQLite is the source of truth; the optional
 * external callback runs only after the local transaction commits. Callers
 * such as WebUI can set syncLinkedTask=false to make completion local-only.
 */
export function completeActionItem(db, id, {
  completeLinkedTask,
  version,
  actor = "local_user",
  syncLinkedTask = true,
  outcome = null,
} = {}) {
  const expectedVersion = normalizeRequiredVersion(version);
  // A completed item with no stated result is useless as precedent: the next
  // call on the same kind of mail cannot tell what was actually done. Store
  // what the caller said, and keep any outcome already recorded.
  const recordedOutcome = typeof outcome === "string" && outcome.trim() ? outcome.trim() : null;

  const existing = readActionItem(db, id);
  if (!existing) throw actionError("NOT_FOUND", "Action item not found", 404);

  if (expectedVersion !== Number(existing.version || 0)) {
    throw versionConflictError(existing);
  }

  if (existing.status === "done") {
    return {
      actionItem: existing,
      // Local completion does not record whether a prior Feishu call succeeded.
      // An idempotent replay must not claim external success or call it again.
      feishu: existing.feishu_task_id ? "not_attempted" : "not_linked",
      warning: null,
    };
  }

  assertActionItemTransition(existing.status, "done");

  let transitioned = false;
  let afterItem = null;

  db.transaction(() => {
    const current = readActionItem(db, id);
    if (!current) throw actionError("NOT_FOUND", "Action item not found", 404);
    if (expectedVersion !== Number(current.version || 0)) {
      throw versionConflictError(current);
    }
    if (current.status !== "done") {
      assertActionItemTransition(current.status, "done");
      const update = db.prepare(`
        UPDATE action_items
        SET status = 'done', outcome = COALESCE(?, outcome), version = version + 1, updated_at = datetime('now')
        WHERE id = ? AND status = 'pending' AND version = ?
      `).run(recordedOutcome, id, expectedVersion);

      if (Number(update?.changes || 0) !== 1) {
        throw versionConflictError(readActionItem(db, id));
      }
      transitioned = true;
      afterItem = readActionItem(db, id);
      db.prepare(`
        INSERT INTO action_item_events (action_item_id, email_id, event_type, before_json, after_json, actor, created_at)
        VALUES (?, ?, 'complete', ?, ?, ?, datetime('now'))
      `).run(id, current.email_id, auditSnapshot(current), auditSnapshot(afterItem), actor);
      bumpDataVersionSafe(db);
    }
  })();

  const actionItem = afterItem || readActionItem(db, id);
  if (!transitioned) {
    return {
      actionItem,
      feishu: actionItem.feishu_task_id ? "not_attempted" : "not_linked",
      warning: null,
    };
  }
  if (!actionItem.feishu_task_id) {
    return { actionItem, feishu: "not_linked", warning: null };
  }
  if (!syncLinkedTask) {
    return { actionItem, feishu: "not_attempted", warning: null };
  }

  if (typeof completeLinkedTask !== "function") {
    return {
      actionItem,
      feishu: "failed",
      warning: "本地已完成，但飞书未同步；请手动核实并处理关联 Feishu 任务。",
    };
  }

  try {
    const result = completeLinkedTask(actionItem.feishu_task_id);
    if (result === false) throw new Error("Feishu completion returned false");
    return { actionItem, feishu: "completed", warning: null };
  } catch (error) {
    return {
      actionItem,
      feishu: "failed",
      warning: `本地已完成，但飞书同步失败；请手动核实并处理关联 Feishu 任务。${error?.message ? ` (${String(error.message).slice(0, 120)})` : ""}`,
    };
  }
}

export { ACTION_ITEM_TRANSITIONS, STATUSES };
