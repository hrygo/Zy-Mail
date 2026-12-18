/**
 * The operation ledger: one key, one request, one honest answer.
 *
 * Everything an agent does that leaves the process -- a write, a delivery, an
 * export -- goes through here first, and the row this module creates is what
 * the agent is told when the connection drops mid-request. Three properties
 * make that answer worth anything.
 *
 * The fingerprint covers the whole request. That is R01: the old code hashed a
 * list of fields it remembered to include, `claim` was not on it, and the same
 * request id carrying a rewritten conclusion returned the first result as if
 * nothing had changed. Here the hash is `requestHash` over the entire command,
 * so a key that arrives with different input is a conflict rather than a
 * second run.
 *
 * Payload expiry never takes the identity with it. A response can age out --
 * it is large and nobody will read it again -- but the key, the fingerprint and
 * the status stay. Deleting the row with the payload would let that key run a
 * second time, which is the one thing an idempotency key exists to prevent.
 *
 * A lease is a token, not a deadline. A worker whose lease expired and was
 * taken over by somebody else still holds a perfectly plausible request to
 * write "done", and honouring it would overwrite the work actually done. So
 * every completion is conditional on the token that was issued, and a token
 * that no longer matches loses.
 *
 * And an unknown external effect stops. A delivery whose outcome nobody knows
 * is not a failure to retry -- retrying is how a second copy of a mail gets
 * sent. It becomes `needs_action` with nothing scheduled, and the only way out
 * is for a person to reconcile what actually happened.
 */
import { randomBytes as defaultRandomBytes } from "node:crypto";

import { requestHash } from "./canonical.js";
import { KNOWLEDGE_ERROR_CATALOG, KnowledgeError } from "./errors.js";
import { newKnowledgeId } from "./ids.js";
import { hasCapability } from "./policy.js";

const KINDS = Object.freeze([
  "knowledge_write", "resource_write", "context_write", "situation_write",
  "draft_write", "compose_write", "delivery", "export", "projection",
  "migration", "maintenance", "legacy_pending",
]);
const EFFECT_STATES = Object.freeze(["none", "prepared", "executing", "applied", "unknown"]);

const DEFAULT_LEASE_TTL_MS = 30_000;
const DEFAULT_RETAIN_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ATTEMPTS = 3;

function requireText(value, limit = 256) {
  if (typeof value !== "string" || value.trim() === "" || value.length > limit) {
    throw new KnowledgeError("INVALID_ARGUMENT");
  }
  return value;
}

function parseJson(value) {
  if (value === null || value === undefined) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function responseFrom(row) {
  return parseJson(row?.response_json);
}

/**
 * What a caller who presents an existing key is told.
 *
 * `replay` means there is an answer to hand back. `in_progress` means somebody
 * is working on it. `existing` means the work reached a terminal or
 * unreconciled state and that state is the answer -- most importantly a
 * `needs_action` row, where the honest response is that a person has to look.
 */
function outcomeFor(row) {
  if (row.status === "succeeded") return "replay";
  if (row.status === "pending" || row.status === "running") return "in_progress";
  return "existing";
}

// Only knowledge writes whose domain changes and receipt commit together
// can use an expired lease as proof that taking over is safe.
export function knowledgeWriteRetryAt(row) {
  if (row?.kind !== "knowledge_write" || row.effect_state !== "none") return null;
  if (row.status === "running") return row.lease_expires_at ?? row.updated_at;
  if (row.status === "pending") return row.next_run_at ?? row.updated_at;
  return null;
}

export function createOperationService({
  db,
  clock = () => new Date(),
  randomBytes = defaultRandomBytes,
  leaseTtlMs = DEFAULT_LEASE_TTL_MS,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
} = {}) {
  if (!db) throw new TypeError("operation service needs a database");

  const nowMs = () => {
    const value = typeof clock === "function" ? clock() : clock;
    const ms = value instanceof Date ? value.getTime() : (typeof value === "number" ? value : Date.parse(value));
    if (!Number.isFinite(ms)) throw new TypeError("operation clock returned an unusable value");
    return ms;
  };
  const nowIso = () => new Date(nowMs()).toISOString();

  function get(operationId) {
    return db.prepare("SELECT * FROM workspace_operations WHERE operation_id = ?").get(operationId) ?? null;
  }

  function findByKey({ scopeId, principalId, kind, action, requestKey }) {
    return db.prepare(
      `SELECT * FROM workspace_operations
        WHERE scope_id = ? AND principal_id = ? AND kind = ? AND action = ? AND request_key = ?`,
    ).get(scopeId, principalId, kind, action, requestKey) ?? null;
  }

  /**
   * Take the key, or explain which request already holds it.
   *
   * The lookup is by namespace and key only. A different fingerprint under the
   * same key is a conflict, never a new operation: the caller has reused an id
   * that already answers a different question, and the only safe reading is
   * that two requests became one.
   */
  function begin({
    scope_id: scopeId,
    principal_id: principalId,
    kind,
    action,
    request_key: requestKey,
    request,
    // Both are optional bookkeeping columns: `parent_operation_id` is how a
    // consumer links a child row to the operation that owns it (delivery
    // receipts to their run), and `target_id` names the row the work is about.
    // Neither participates in the key, so omitting them changes nothing.
    parent_operation_id: parentOperationId = null,
    target_id: targetId = null,
    retain_ms: retainMs = DEFAULT_RETAIN_MS,
  } = {}) {
    requireText(scopeId);
    requireText(principalId);
    requireText(action);
    requireText(requestKey, 512);
    if (parentOperationId !== null) requireText(parentOperationId, 128);
    if (targetId !== null) requireText(targetId, 512);
    if (!KINDS.includes(kind)) throw new KnowledgeError("INVALID_ARGUMENT");
    if (!Number.isSafeInteger(retainMs) || retainMs < 0) throw new KnowledgeError("INVALID_ARGUMENT");

    // Scope and principal come from the authorized context, not the body, so a
    // request cannot present itself as arriving from somewhere else.
    const hash = requestHash(request, { scopeId, principalId });
    const existing = findByKey({ scopeId, principalId, kind, action, requestKey });
    if (existing) {
      if (existing.request_hash !== hash) {
        throw new KnowledgeError("IDEMPOTENCY_CONFLICT", { details: { operation_id: existing.operation_id } });
      }
      return { status: outcomeFor(existing), operation: existing, response: responseFrom(existing) };
    }

    const operationId = newKnowledgeId("op", randomBytes);
    const at = nowIso();
    db.prepare(
      `INSERT INTO workspace_operations
         (operation_id, parent_operation_id, scope_id, principal_id, kind, action, request_key, request_hash,
          target_id,
          status, effect_state, request_json, attempt, max_attempts, retain_until,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'none', ?, 0, ?, ?, ?, ?)`,
    ).run(
      operationId,
      parentOperationId,
      scopeId,
      principalId,
      kind,
      action,
      requestKey,
      hash,
      targetId,
      JSON.stringify(request),
      maxAttempts,
      new Date(nowMs() + retainMs).toISOString(),
      at,
      at,
    );
    return { status: "new", operation: get(operationId), response: null };
  }

  /**
   * Take the work, and hand back the token that proves it is still ours.
   *
   * A row whose effect is unknown cannot be claimed at all. Claiming it is how
   * an unconfirmed delivery becomes a second delivery, and no amount of lease
   * bookkeeping makes an unknown outcome safe to try again.
   */
  function claimLease(operationId, { lease_ttl_ms: leaseTtlOverride } = {}) {
    const ttl = leaseTtlOverride ?? leaseTtlMs;
    const row = get(operationId);
    if (!row) throw new KnowledgeError("OBJECT_NOT_AVAILABLE", { details: { operation_id: operationId } });
    if (row.status === "needs_action" || row.effect_state === "unknown") {
      throw new KnowledgeError("UNKNOWN_EXTERNAL_EFFECT", { details: { operation_id: operationId } });
    }
    if (row.status !== "pending" && row.status !== "running") {
      throw new KnowledgeError("IDEMPOTENCY_IN_PROGRESS", { details: { operation_id: operationId } });
    }
    const at = nowIso();
    if (row.status === "running" && row.lease_expires_at && row.lease_expires_at > at) {
      throw new KnowledgeError("IDEMPOTENCY_IN_PROGRESS", { details: { operation_id: operationId } });
    }
    if (row.attempt >= row.max_attempts) {
      throw new KnowledgeError("IDEMPOTENCY_IN_PROGRESS", { details: { operation_id: operationId } });
    }

    const leaseToken = newKnowledgeId("lease", randomBytes);
    const expiresAt = new Date(nowMs() + ttl).toISOString();
    // `attempt` in the WHERE clause is the fence: two workers reading the same
    // row both compute attempt = n, and only the first UPDATE lands.
    const updated = db.prepare(
      `UPDATE workspace_operations
          SET status = 'running', lease_token = ?, lease_expires_at = ?,
              attempt = attempt + 1, updated_at = ?
        WHERE operation_id = ? AND attempt = ?
          AND (lease_token IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)`,
    ).run(leaseToken, expiresAt, at, operationId, row.attempt, at);
    if (!updated.changes) {
      throw new KnowledgeError("IDEMPOTENCY_IN_PROGRESS", { details: { operation_id: operationId } });
    }
    const claimed = get(operationId);
    return Object.freeze({
      operation_id: operationId,
      lease_token: leaseToken,
      lease_expires_at: claimed.lease_expires_at,
      attempt: claimed.attempt,
      max_attempts: claimed.max_attempts,
    });
  }

  /** Record the result, only for the worker still holding the lease. */
  function succeed(operationId, leaseToken, { result = null, effect_state: effectState = "applied" } = {}) {
    if (!EFFECT_STATES.includes(effectState)) throw new KnowledgeError("INVALID_ARGUMENT");
    const updated = db.prepare(
      `UPDATE workspace_operations
          SET status = 'succeeded', effect_state = ?, response_json = ?, error_code = NULL,
              lease_token = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE operation_id = ? AND lease_token = ? AND status = 'running'`,
    ).run(effectState, JSON.stringify(result ?? {}), nowIso(), operationId, leaseToken);
    if (!updated.changes) {
      throw new KnowledgeError("OPERATION_FENCED", { details: { operation_id: operationId } });
    }
    return get(operationId);
  }

  /**
   * Record a failure, and decide from the effect whether it may happen again.
   *
   * An unknown effect is the branch that matters: no retry is scheduled, the
   * row becomes `needs_action`, and the catalog entry tells the caller the only
   * next move is to reconcile. Every other failure retries until the attempt
   * budget runs out, because a failure whose effect is known leaves nothing
   * behind to duplicate.
   */
  function fail(operationId, leaseToken, {
    code,
    retryable = KNOWLEDGE_ERROR_CATALOG[code]?.retryable ?? false,
    effect_state: effectState = "none",
    retry_after_ms: retryAfterMs = 0,
  } = {}) {
    if (!EFFECT_STATES.includes(effectState)) throw new KnowledgeError("INVALID_ARGUMENT");
    if (!Object.hasOwn(KNOWLEDGE_ERROR_CATALOG, code)) throw new KnowledgeError("INVALID_ARGUMENT");
    if (!Number.isSafeInteger(retryAfterMs) || retryAfterMs < 0) throw new KnowledgeError("INVALID_ARGUMENT");
    const row = get(operationId);
    if (!row) throw new KnowledgeError("OBJECT_NOT_AVAILABLE", { details: { operation_id: operationId } });

    const unknown = effectState === "unknown";
    // A refusal is not a retry. Scheduling another attempt at a permission
    // denial or a stale revision only turns one clear failure into a queue of
    // identical ones.
    const mayRetry = !unknown && retryable && row.attempt < row.max_attempts;
    const at = nowMs();
    const status = unknown ? "needs_action" : (mayRetry ? "pending" : "failed");
    const nextRunAt = mayRetry ? new Date(at + retryAfterMs).toISOString() : null;

    const updated = db.prepare(
      `UPDATE workspace_operations
          SET status = ?, effect_state = ?, error_code = ?, next_run_at = ?,
              lease_token = NULL, lease_expires_at = NULL, updated_at = ?
        WHERE operation_id = ? AND lease_token = ? AND status = 'running'`,
    ).run(status, effectState, code, nextRunAt, new Date(at).toISOString(), operationId, leaseToken);
    if (!updated.changes) {
      throw new KnowledgeError("OPERATION_FENCED", { details: { operation_id: operationId } });
    }
    return get(operationId);
  }

  /**
   * Drop response payloads that have outlived their usefulness.
   *
   * Only the payload goes. The key, the fingerprint and the status stay, so a
   * request id that comes back is still recognised -- as a replay when it
   * matches and as a conflict when it does not. An operation is a record of
   * something that happened, not a cache entry with a TTL.
   */
  function releasePayloads({ now = null } = {}) {
    const at = now === null ? nowIso() : new Date(now).toISOString();
    return db.prepare(
      `UPDATE workspace_operations
          SET response_json = NULL, updated_at = ?
        WHERE retain_until <= ? AND response_json IS NOT NULL`,
    ).run(at, at).changes;
  }

  /** A leased projection records submission/acceptance without claiming completion. */
  function projectionProgress(operationId, leaseToken, {result, effect_state: effectState = "executing", keep_running = false} = {}) {
    if (!["prepared", "executing", "unknown"].includes(effectState) || (keep_running && effectState === "unknown")) throw new KnowledgeError("INVALID_ARGUMENT");
    const status = keep_running ? "running" : effectState === "unknown" ? "needs_action" : "pending";
    const updated = db.prepare(`UPDATE workspace_operations SET status=?,effect_state=?,response_json=?,updated_at=?,
      lease_token=CASE WHEN ? THEN lease_token ELSE NULL END,lease_expires_at=CASE WHEN ? THEN lease_expires_at ELSE NULL END
      WHERE operation_id=? AND lease_token=? AND status='running' AND kind='projection'`)
      .run(status,effectState,JSON.stringify(result??{}),nowIso(),keep_running?1:0,keep_running?1:0,operationId,leaseToken);
    if(!updated.changes) throw new KnowledgeError("OPERATION_FENCED");
    return get(operationId);
  }

  /** Readback can settle an executing/unknown projection; it never grants a send lease. */
  function reconcileProjection(snapshot, {result, verified = false, accepted = false} = {}) {
    if(!snapshot || snapshot.kind!=="projection" || !["executing","unknown"].includes(snapshot.effect_state)) throw new KnowledgeError("INVALID_ARGUMENT");
    if(snapshot.status==='running' && snapshot.lease_expires_at>nowIso()) return false;
    const status=verified?'succeeded':accepted?'pending':'needs_action';
    const effect=verified?'applied':accepted?'executing':'unknown';
    return Boolean(db.prepare(`UPDATE workspace_operations SET status=?,effect_state=?,response_json=?,updated_at=?,lease_token=NULL,lease_expires_at=NULL
      WHERE operation_id=? AND kind='projection' AND status=? AND effect_state=? AND updated_at=? AND response_json IS ?
        AND (lease_token IS NULL OR lease_expires_at<=?)`).run(status,effect,JSON.stringify(result??{}),nowIso(),snapshot.operation_id,
      snapshot.status,snapshot.effect_state,snapshot.updated_at,snapshot.response_json,nowIso()).changes);
  }

  /** Work that is due now and still has attempts left. Never an unknown effect. */
  function listDue({ limit = 50 } = {}) {
    return db.prepare(
      `SELECT * FROM workspace_operations
        WHERE status = 'pending' AND effect_state <> 'unknown'
          AND (next_run_at IS NULL OR next_run_at <= ?)
          AND attempt < max_attempts
        ORDER BY created_at ASC, operation_id ASC
        LIMIT ?`,
    ).all(nowIso(), limit);
  }

  /** The caller-facing receipt, in the shape `operation-result.schema.json` fixes. */
  function operationResult(operationId) {
    const row = get(operationId);
    if (!row) throw new KnowledgeError("OBJECT_NOT_AVAILABLE", { details: { operation_id: operationId } });
    return projectOperationResult(row);
  }

  function knowledgeWriteResultByRequest({ principal, scopeId, action, requestId }) {
    if (!principal || !hasCapability(principal, "knowledge_read") || !principal.scopes.includes(scopeId)) {
      throw new KnowledgeError("OBJECT_NOT_AVAILABLE");
    }
    const row = findByKey({ scopeId, principalId: principal.principal_id, kind: "knowledge_write", action, requestKey: requestId });
    if (!row) throw new KnowledgeError("OBJECT_NOT_AVAILABLE");
    return projectOperationResult(row);
  }

  function projectOperationResult(row) {
    const entry = row.error_code ? KNOWLEDGE_ERROR_CATALOG[row.error_code] : null;
    const retryAt = knowledgeWriteRetryAt(row) ?? row.next_run_at;
    const retryAfterMs = retryAt ? Math.max(0, Date.parse(retryAt) - nowMs()) : null;
    return Object.freeze({
      schema_version: 2,
      operation_id: row.operation_id,
      status: row.status,
      effect_state: row.effect_state,
      retry_after_ms: retryAfterMs,
      result: row.status === "succeeded" ? responseFrom(row) : null,
      error: entry
        ? {
          code: row.error_code,
          message: entry.message,
          retryable: entry.retryable,
          next_action: entry.next_action,
          details: {
            operation_id: row.operation_id,
            ...(retryAfterMs === null ? {} : { retry_after_ms: retryAfterMs }),
          },
        }
        : null,
    });
  }

  return Object.freeze({ begin, claimLease, succeed, fail, releasePayloads, listDue, operationResult, knowledgeWriteResultByRequest, get, projectionProgress, reconcileProjection });
}
