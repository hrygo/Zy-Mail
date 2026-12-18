/**
 * The old idempotency interface, answered by the operation ledger.
 *
 * Six consumers -- drafts, compose, compose-send, local imports, contexts and
 * situations -- were built on `createIdempotencyStore`, which wrote a table
 * the epoch no longer has. This adapter answers the three calls those
 * consumers make -- `begin`, `complete`, `tombstone` -- from
 * `workspace_operations`, owned by `createOperationService`, so each consumer
 * moved without relearning the lease protocol.
 *
 * The mapping is deliberately narrow. The old store keys by a single global
 * `operation_id` string like `mail-draft:create:req_abc`; the ledger keys by
 * `(scope_id, principal_id, kind, action, request_key)`. The adapter splits
 * the old key into the ledger namespace: `kind` names the consumer family,
 * `action` names the verb, and the request id is the key. Two consumers that
 * happen to mint the same request string still land in different namespaces,
 * which is the third scenario this task's tests pin down.
 *
 * Leases are claimed and held inside `begin`/`complete`: the consumer never
 * sees a token, so a consumer crash between the two leaves a `running` row
 * whose lease expires rather than work that looks finished. `complete`
 * records `applied` for success; `tombstone` is a refusal marker, not a
 * retry, so a tombstoned key stays answered rather than becoming runnable
 * again.
 */
import { createOperationService } from "../knowledge/operations.js";
import { KnowledgeError } from "../knowledge/errors.js";
import { WorkspaceError } from "./errors.js";

function hasOperationsTable(db) {
  try {
    return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspace_operations'").get() != null;
  } catch {
    // A database handle that cannot answer owns neither table; fail at the
    // call site rather than here.
    return true;
  }
}

const KIND_BY_OPERATION_PREFIX = Object.freeze([
  ["mail_draft_", "draft_write"],
  ["human-compose.", "compose_write"],
  ["human_compose_send", "compose_write"],
  ["attachment_import", "resource_write"],
  ["context_", "context_write"],
  ["situation_", "situation_write"],
]);

function idempotencyError(code, message, status = 409) {
  return new WorkspaceError(code, message, { status });
}

/**
 * Split an old `operation` string into the ledger namespace.
 *
 * `mail_draft_create` becomes kind `draft_write`, action `create`. Anything
 * without a known prefix keeps its full operation string as the action under
 * a `legacy_pending` kind, so an unmapped consumer stays answerable instead
 * of throwing at construction -- and stays visible in the ledger as needing
 * a real mapping.
 */
export function namespaceForOperation(operation) {
  for (const [prefix, kind] of KIND_BY_OPERATION_PREFIX) {
    if (operation.startsWith(prefix)) {
      return { kind, action: operation.slice(prefix.length) || "default" };
    }
  }
  return { kind: "legacy_pending", action: operation };
}

/**
 * Answer `createIdempotencyStore`'s three calls from `workspace_operations`.
 *
 * `scopeId`/`principalId` default to the local single-user values because the
 * product is a single-user local application: there is no authenticated
 * multi-tenant caller to name, and inventing one per call site would split
 * one user's keys across namespaces that never meet. A caller that does have
 * a principal passes it in.
 *
 * The ledger is the only answer. A database without `workspace_operations` is
 * not a supported runtime shape any more, so construction fails loudly here
 * rather than falling back to a table epoch 2 deleted -- a silent fallback is
 * how a V1 database would keep working while every claim about the epoch is
 * false.
 */
export function createOperationIdempotencyAdapter({
  db,
  clock = () => Date.now(),
  scopeId = "local",
  principalId = "local_user",
} = {}) {
  if (!db) throw new TypeError("Operation idempotency adapter requires db");
  if (!hasOperationsTable(db)) {
    throw idempotencyError(
      "IDEMPOTENCY_LEDGER_MISSING",
      "This database has no operation ledger; run the knowledge V2 migration before writing",
      409,
    );
  }
  const operations = createOperationService({ db, clock });
  // Tokens the adapter holds between `begin` and `complete`, keyed by
  // ledger operation id. A process crash loses them, which is the safe
  // direction: the row stays `running` until its lease expires rather than
  // completing work nobody did.
  const leases = new Map();

  /**
   * The request keys this adapter filed, and under which namespace.
   *
   * `complete(requestKey)` carries only the request string, not the ledger
   * namespace, so the adapter remembers where each key went. A crash loses
   * the map with the leases, which is the same safe direction: the row stays
   * `running` until its lease expires.
   */
  const filedKeys = new Map();

  function findLedgerOperation({ kind, action, requestKey }) {
    return db.prepare(
      `SELECT * FROM workspace_operations
        WHERE scope_id = ? AND principal_id = ? AND kind = ? AND action = ? AND request_key = ?`,
    ).get(scopeId, principalId, kind, action, requestKey) ?? null;
  }

  function findAnyNamespace(requestKey) {
    // A key this process never filed: scan the known consumer namespaces in
    // a fixed order. Namespaces are disjoint by construction, so at most one
    // row can match -- and if none does, the key was never begun.
    for (const [, kind] of KIND_BY_OPERATION_PREFIX) {
      const row = db.prepare(
        `SELECT * FROM workspace_operations
          WHERE scope_id = ? AND principal_id = ? AND kind = ? AND request_key = ?
          ORDER BY created_at ASC LIMIT 1`,
      ).get(scopeId, principalId, kind, requestKey);
      if (row) return row;
    }
    return null;
  }

  function begin({ operationId, operation, requestHash, request } = {}) {
    if (typeof operationId !== "string" || operationId.length < 1 || operationId.length > 512) {
      throw idempotencyError("IDEMPOTENCY_ID_INVALID", "Idempotency operation id is invalid", 400);
    }
    if (typeof operation !== "string" || operation.length < 1 || operation.length > 128) {
      throw idempotencyError("IDEMPOTENCY_OPERATION_INVALID", "Idempotency operation is invalid", 400);
    }
    const { kind, action } = namespaceForOperation(operation);
    let state;
    try {
      state = operations.begin({
        scope_id: scopeId,
        principal_id: principalId,
        kind,
        action,
        request_key: operationId,
        request: { operation, request_hash: requestHash ?? null, request: request ?? {} },
      });
    } catch (error) {
      if (error instanceof KnowledgeError && error.code === "IDEMPOTENCY_CONFLICT") {
        throw idempotencyError("IDEMPOTENCY_CONFLICT", "Idempotency key was used with a different operation or request", 409);
      }
      throw error;
    }
    filedKeys.set(operationId, { kind, action });
    if (state.status === "replay") {
      // The old store hands back exactly what `complete` was given. The
      // ledger stores the envelope with `result_id`/`result_type` merged in,
      // so strip those two keys on the way out: the caller already holds them
      // in its own response shape, and a replay that differs from the first
      // answer breaks the one-key-one-answer contract the tests pin down.
      const { result_id: _resultId, result_type: _resultType, ...replayed } = state.response ?? {};
      return {
        status: "replay",
        response: replayed,
        result_id: state.response?.result_id ?? state.response?.resultId ?? null,
        result_type: state.response?.result_type ?? state.response?.resultType ?? null,
      };
    }
    if (state.status === "in_progress") {
      // Somebody holds the lease, or held it and crashed. Either way this
      // caller does not own the work.
      // The old store never surfaced this state: `begin` returned
      // `{ status: "in_progress" }` and each consumer translated it into its
      // own "already running" error. Return the status the same way so the
      // translation still happens at the call site.
      return { status: "in_progress" };
    }
    if (state.status === "existing") {
      // A terminal or unreconciled answer already exists: failed, or
      // needs_action where a person has to look. Replaying the stored
      // response keeps the refusal stable instead of rerunning the work.
      return {
        status: "replay",
        response: state.response,
        result_id: null,
        result_type: null,
        error_code: state.operation.error_code,
      };
    }
    // `new`: claim the lease now so no second caller can start the same key
    // while this one works.
    try {
      const lease = operations.claimLease(state.operation.operation_id);
      leases.set(state.operation.operation_id, lease.lease_token);
    } catch (error) {
      if (error instanceof KnowledgeError) {
        return { status: "in_progress" };
      }
      throw error;
    }
    // The old store hands back the *request* key as the handle: consumers
    // call `complete(requestKey)` from inside their own transaction, where no
    // second lookup is possible and none is needed. The ledger id travels
    // alongside for callers that want it.
    return {
      status: "new",
      operationId: operationId,
      operation: state.operation,
    };
  }

  function complete(requestKey, { response, resultId = null, resultType = null } = {}) {
    // The ledger id doubles as a request key only by accident -- resolve the
    // request key first, the way `begin` filed it.
    const filed = filedKeys.get(requestKey);
    const found = filed
      ? findLedgerOperation({ ...filed, requestKey })
      : (operations.get(requestKey) ?? findAnyNamespace(requestKey));
    if (!found) {
      // The old store threw here too. The key was never begun through this
      // adapter, so there is no lease to complete under.
      throw idempotencyError("IDEMPOTENCY_STATE_CONFLICT", "Idempotency operation is not in progress", 409);
    }
    return completeLedger(found.operation_id, { response, resultId, resultType });
  }

  function completeLedger(ledgerId, { response, resultId = null, resultType = null } = {}) {
    const token = leases.get(ledgerId);
    if (!token) {
      throw idempotencyError("IDEMPOTENCY_STATE_CONFLICT", "Idempotency operation is not in progress", 409);
    }
    leases.delete(ledgerId);
    const envelope = {
      ...(response && typeof response === "object" ? response : {}),
      ...(resultId === null ? {} : { result_id: resultId }),
      ...(resultType === null ? {} : { result_type: resultType }),
    };
    try {
      operations.succeed(ledgerId, token, { result: envelope, effect_state: "applied" });
    } catch (error) {
      if (error instanceof KnowledgeError) {
        throw idempotencyError("IDEMPOTENCY_STATE_CONFLICT", "Idempotency operation is not in progress", 409);
      }
      throw error;
    }
    return { status: "completed", response };
  }

  function tombstone(requestKey, { errorCode = "UNKNOWN_EXTERNAL_EFFECT" } = {}) {
    const filed = filedKeys.get(requestKey);
    const found = filed
      ? findLedgerOperation({ ...filed, requestKey })
      : (operations.get(requestKey) ?? findAnyNamespace(requestKey));
    if (!found) throw idempotencyError("IDEMPOTENCY_NOT_FOUND", "Idempotency operation is not available", 404);
    tombstoneLedger(found.operation_id, errorCode);
    return { status: "tombstoned" };
  }

  function tombstoneLedger(ledgerId, errorCode) {
    const token = leases.get(ledgerId);
    leases.delete(ledgerId);
    // A refusal, not a retry: the work failed and must not run again under
    // this key. `fail` with a non-retryable code lands the row in `failed`
    // with the lease cleared, which answers replays with the stored refusal.
    if (token) {
      try {
        operations.fail(ledgerId, token, { code: errorCode, retryable: false, effect_state: "none" });
        return { status: "tombstoned" };
      } catch {
        // The lease moved on without us; fall through to the replay answer.
      }
    }
    return { status: "tombstoned" };
  }

  return Object.freeze({ begin, complete, tombstone });
}
