/**
 * Durable record of how far one claimed delivery got.
 *
 * The point is not bookkeeping. It is that a process which dies between
 * "about to call the server" and "the server answered" leaves evidence that
 * the outcome is *unknown* rather than either "sent" or "not sent", and that
 * neither of those two may be assumed by a retry. `stage` is therefore
 * monotonic in the sense the database enforces, and a repeat of the same
 * `request_id` returns the same `delivery_id` instead of starting a second
 * send.
 *
 * No body, address list, credential or filesystem path is stored here: the row
 * has to be safe to log, to show in a UI, and to leave behind after a crash.
 */
import { WorkspaceError } from "../workspace/errors.js";
import { IDEMPOTENCY_KEY_PATTERN_SOURCE, isIdempotencyKey, isPublicId, newPublicId } from "../workspace/ids.js";
import { DELIVERY_STAGES } from "./mail-delivery-result.js";

// Re-exported so existing importers keep working, but defined once. Two lists
// that must agree are one list: a stage added to the vocabulary and forgotten
// here would be writable in one layer and rejected by the other.
export { DELIVERY_STAGES };

const RECOVERABLE_STAGES = new Set(["remote_started", "unknown"]);
const DEFAULT_LEASE_MS = 60_000;
const SAFE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/u;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f]/u;
const COLUMNS = `delivery_id, request_id, draft_id, revision_id, approval_request_id, content_hash,
       actor, stage, created_at, updated_at, owner_id, lease_expires_at,
       server_api_mid, server_rfc_message_id, safe_error_code, verification_json`;

// A trigger refusal is a domain invariant, not a storage failure. Letting it
// fall through to a generic 503 would tell the caller "retry" about something
// a retry can never fix, and would hide which rule was broken.
const TRIGGER_REFUSALS = new Map([
  ["DELIVERY_ATTEMPT_NOT_APPROVED", "DELIVERY_NOT_APPROVED"],
  ["DELIVERY_ATTEMPT_STAGE_TRANSITION_INVALID", "DELIVERY_STAGE_TRANSITION_INVALID"],
]);

function attemptError(code, message, status = 409, details) {
  return new WorkspaceError(code, message, { status, details });
}

/** Any earlier attempt other than a proven non-send blocks new delivery work. */
export function blockingDeliveryForDraft(db, draftId) {
  return db.prepare(`SELECT delivery_id, request_id, draft_id, stage
    FROM mail_delivery_attempts WHERE draft_id = ? AND stage <> 'not_sent'
    ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(draftId) ?? null;
}

export function assertNoBlockingDelivery(db, draftId) {
  const attempt = blockingDeliveryForDraft(db, draftId);
  if (attempt) {
    throw attemptError(
      "DRAFT_DELIVERY_ALREADY_ATTEMPTED",
      "This draft already has a delivery record. Read the original delivery before taking another action.",
      409,
      attempt,
    );
  }
}

function safeCode(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !SAFE_CODE.test(value)) {
    throw attemptError("DELIVERY_ERROR_CODE_INVALID", "Delivery error code is invalid", 400, { field: "safe_error_code" });
  }
  return value;
}

function publicId(value, prefix, field) {
  if (!isPublicId(value, prefix)) {
    throw attemptError("DELIVERY_ID_INVALID", `Delivery ${field} is invalid`, 400, { field });
  }
  return value;
}

/**
 * The two ids on an attempt that the *caller* chose.
 *
 * `request_id` is the delivery idempotency key the agent supplied, and
 * `approval_request_id` is the very value it minted when it opened the approval
 * request. Neither is minted here, so neither is held to the minted-id shape —
 * `delivery_id` and `owner_id`, which this module does mint, still are.
 */
function callerId(value, field) {
  if (!isIdempotencyKey(value, "req")) {
    throw attemptError(
      "DELIVERY_ID_INVALID",
      `Delivery ${field} must match ${IDEMPOTENCY_KEY_PATTERN_SOURCE} — "req_" followed by 8 to 128 letters, digits, hyphens or underscores.`,
      400,
      { field },
    );
  }
  return value;
}

function isoNow(clock) {
  const value = typeof clock === "function" ? clock() : Date.now();
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError("Invalid delivery clock value");
  return date;
}

export function preparedDeliveryLeaseState(attempt, now) {
  if (attempt.stage !== "prepared") return "stage_changed";
  const expiry = Date.parse(attempt.lease_expires_at);
  if (!isPublicId(attempt.owner_id, "req") || !Number.isFinite(expiry)
    || new Date(expiry).toISOString() !== attempt.lease_expires_at
    || attempt.server_api_mid !== null || attempt.server_rfc_message_id !== null
    || attempt.verification !== null) {
    return "prepared_binding_unavailable";
  }
  return expiry > now.getTime() ? "prepared_lease_active" : "prepared_lease_expired";
}

export function createMailDeliveryAttemptsService({ db, clock = () => Date.now(), leaseMs = DEFAULT_LEASE_MS } = {}) {
  if (!db || typeof db.prepare !== "function" || typeof db.transaction !== "function") {
    throw new TypeError("Mail delivery attempts service requires db");
  }
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1_000) {
    throw new TypeError("Mail delivery attempts service requires a sane lease");
  }

  function runTransaction(fn) {
    try {
      return db.transaction(fn)();
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      const triggerCode = TRIGGER_REFUSALS.get(String(error?.message || "").trim());
      if (triggerCode) {
        throw attemptError(triggerCode, "Delivery attempt violates a delivery invariant", 409, { rule: triggerCode });
      }
      throw attemptError("DELIVERY_STORE_WRITE_FAILED", "Delivery attempt could not be stored", 503);
    }
  }

  function attemptDto(row) {
    if (!row) throw attemptError("DELIVERY_NOT_FOUND", "Delivery attempt is not available", 404);
    let verification = null;
    if (row.verification_json) {
      try {
        verification = JSON.parse(row.verification_json);
      } catch {
        verification = null;
      }
    }
    return {
      delivery_id: row.delivery_id,
      request_id: row.request_id,
      draft_id: row.draft_id,
      revision_id: row.revision_id,
      approval_request_id: row.approval_request_id,
      content_hash: row.content_hash,
      actor: row.actor,
      stage: row.stage,
      created_at: row.created_at,
      updated_at: row.updated_at,
      owner_id: row.owner_id,
      lease_expires_at: row.lease_expires_at,
      server_api_mid: row.server_api_mid,
      server_rfc_message_id: row.server_rfc_message_id,
      safe_error_code: row.safe_error_code,
      verification,
    };
  }

  function readAttempt(deliveryId) {
    const row = db.prepare(`SELECT ${COLUMNS} FROM mail_delivery_attempts WHERE delivery_id = ?`).get(deliveryId);
    if (!row) {
      throw attemptError("DELIVERY_NOT_FOUND", "Delivery attempt is not available", 404, { delivery_id: deliveryId });
    }
    return row;
  }

  /**
   * Record that a delivery is prepared and take the write lease.
   *
   * Replaying the same `request_id` returns the same attempt. A different
   * request id for a draft that is already claimed fails in the domain layer
   * before it gets here, so reaching this function twice with one request id
   * means a retry, not a second send.
   */
  function beginAttempt(input = {}) {
    const requestId = callerId(input.request_id, "request_id");
    const draftId = publicId(input.draft_id, "dr", "draft_id");
    const revisionId = publicId(input.revision_id, "dv", "revision_id");
    const approvalRequestId = callerId(input.approval_request_id, "approval_request_id");
    if (typeof input.content_hash !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(input.content_hash)) {
      throw attemptError("DELIVERY_CONTENT_HASH_INVALID", "Delivery content hash is invalid", 400, { field: "content_hash" });
    }
    if (typeof input.actor !== "string" || input.actor.trim() === "" || input.actor.length > 128
      || CONTROL_CHARACTER_PATTERN.test(input.actor)) {
      throw attemptError("DELIVERY_ACTOR_INVALID", "Delivery actor is invalid", 400, { field: "actor" });
    }
    const ownerId = publicId(input.owner_id, "req", "owner_id");
    const now = isoNow(clock);
    return runTransaction(() => {
      const existing = db.prepare("SELECT delivery_id FROM mail_delivery_attempts WHERE request_id = ?").get(requestId);
      if (existing) {
        const row = readAttempt(existing.delivery_id);
        if (row.draft_id !== draftId || row.content_hash !== input.content_hash) {
          throw attemptError("DELIVERY_REQUEST_CONFLICT", "Delivery request ID was used for different content", 409, {
            request_id: requestId,
          });
        }
        return { ...attemptDto(row), replayed: true };
      }
      const deliveryId = newPublicId("req");
      const leaseExpiresAt = new Date(now.getTime() + leaseMs).toISOString();
      const at = now.toISOString();
      db.prepare(`INSERT INTO mail_delivery_attempts
        (delivery_id, request_id, draft_id, revision_id, approval_request_id, content_hash,
         actor, stage, created_at, updated_at, owner_id, lease_expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?, ?, ?)`).run(
        deliveryId,
        requestId,
        draftId,
        revisionId,
        approvalRequestId,
        input.content_hash,
        input.actor,
        at,
        at,
        ownerId,
        leaseExpiresAt,
      );
      return { ...attemptDto(readAttempt(deliveryId)), replayed: false };
    });
  }

  /**
   * Advance one attempt. The owner must match the lease except for the
   * recovery writes another process is allowed to make: resolving an unknown
   * outcome is a different job from sending, and must not be blocked by a
   * lease whose holder is gone.
   */
  function advance(input = {}) {
    const deliveryId = publicId(input.delivery_id, "req", "delivery_id");
    const stage = input.stage;
    if (!DELIVERY_STAGES.includes(stage)) {
      throw attemptError("DELIVERY_STAGE_INVALID", "Delivery stage is invalid", 400, { field: "stage" });
    }
    const now = isoNow(clock);
    return runTransaction(() => {
      const row = readAttempt(deliveryId);
      const sameStage = row.stage === stage;
      const ownerId = input.owner_id === undefined ? null : publicId(input.owner_id, "req", "owner_id");
      const recovery = stage === "unknown"
        || stage === "not_sent"
        || (row.stage === "unknown" && ["accepted", "verified"].includes(stage));
      if (!recovery && ownerId !== null && row.owner_id !== null && ownerId !== row.owner_id) {
        throw attemptError("DELIVERY_LEASE_HELD", "Delivery attempt is leased by another owner", 409, {
          delivery_id: deliveryId,
        });
      }
      if (ownerId !== null && (stage === "remote_started" || stage === "not_sent")) {
        if (row.stage !== "prepared" || row.owner_id !== ownerId
          || (stage === "remote_started" && preparedDeliveryLeaseState(attemptDto(row), now) !== "prepared_lease_active")) {
          throw attemptError("DELIVERY_PREPARED_FENCED", "The prepared delivery no longer has an active sending claim", 409, {
            delivery_id: deliveryId,
          });
        }
      }
      const apiMid = input.server_api_mid ?? row.server_api_mid;
      const rfcMessageId = input.server_rfc_message_id ?? row.server_rfc_message_id;
      const errorCode = sameStage && input.safe_error_code === undefined
        ? row.safe_error_code : safeCode(input.safe_error_code);
      const verification = input.verification == null
        ? row.verification_json
        : JSON.stringify({ ...attemptDto(row).verification, ...input.verification });
      if (sameStage && apiMid === row.server_api_mid && rfcMessageId === row.server_rfc_message_id
        && errorCode === row.safe_error_code && verification === row.verification_json) {
        return { ...attemptDto(row), replayed: true };
      }
      const changed = db.prepare(`UPDATE mail_delivery_attempts
        SET stage = ?, updated_at = ?, server_api_mid = ?,
            server_rfc_message_id = ?, safe_error_code = ?, verification_json = ?
        WHERE delivery_id = ? AND stage = ? AND owner_id IS ? AND lease_expires_at IS ?`).run(
        stage,
        now.toISOString(),
        apiMid,
        rfcMessageId,
        errorCode,
        verification,
        deliveryId,
        row.stage,
        row.owner_id,
        row.lease_expires_at,
      );
      if (Number(changed.changes) !== 1) {
        throw attemptError("DELIVERY_STAGE_CONFLICT", "Delivery stage changed concurrently", 409, {
          delivery_id: deliveryId,
        });
      }
      return { ...attemptDto(readAttempt(deliveryId)), replayed: false };
    });
  }

  function renewLease(input = {}) {
    const deliveryId = publicId(input.delivery_id, "req", "delivery_id");
    const ownerId = publicId(input.owner_id, "req", "owner_id");
    const now = isoNow(clock);
    return runTransaction(() => {
      const row = readAttempt(deliveryId);
      if (row.owner_id !== ownerId) {
        throw attemptError("DELIVERY_LEASE_HELD", "Delivery attempt is leased by another owner", 409, {
          delivery_id: deliveryId,
        });
      }
      if (preparedDeliveryLeaseState(attemptDto(row), now) !== "prepared_lease_active") {
        throw attemptError("DELIVERY_PREPARED_FENCED", "The prepared delivery no longer has an active sending claim", 409, {
          delivery_id: deliveryId,
        });
      }
      db.prepare("UPDATE mail_delivery_attempts SET lease_expires_at = ?, updated_at = ? WHERE delivery_id = ?")
        .run(new Date(now.getTime() + leaseMs).toISOString(), now.toISOString(), deliveryId);
      return attemptDto(readAttempt(deliveryId));
    });
  }

  function startPreparedHeartbeat(input) {
    const timer = setInterval(() => {
      try {
        renewLease(input);
      } catch (error) {
        if (error?.code !== "DELIVERY_STORE_WRITE_FAILED") clearInterval(timer);
      }
    }, Math.floor(leaseMs / 3));
    timer.unref();
    return () => clearInterval(timer);
  }

  function fenceExpiredPrepared(deliveryId) {
    return runTransaction(() => {
      const row = readAttempt(publicId(deliveryId, "req", "delivery_id"));
      const now = isoNow(clock);
      const state = preparedDeliveryLeaseState(attemptDto(row), now);
      if (state !== "prepared_lease_expired") return { delivery: attemptDto(row), replayed: true, reason: state };

      const changed = db.prepare(`UPDATE mail_delivery_attempts
        SET stage = 'not_sent', owner_id = NULL, lease_expires_at = NULL,
            safe_error_code = 'DELIVERY_PREPARED_EXPIRED', updated_at = ?
        WHERE delivery_id = ? AND stage = 'prepared' AND owner_id = ? AND lease_expires_at = ?
          AND server_api_mid IS NULL AND server_rfc_message_id IS NULL AND verification_json IS NULL`).run(
        now.toISOString(), deliveryId, row.owner_id, row.lease_expires_at,
      );
      const delivery = attemptDto(readAttempt(deliveryId));
      return Number(changed.changes) === 1
        ? { delivery, replayed: false }
        : { delivery, replayed: true, reason: "prepared_binding_unavailable" };
    });
  }

  /**
   * Attempts whose outcome a later process has to resolve.
   *
   * An expired lease on `remote_started` is reported but never auto-advanced
   * to "not sent": that process may have died after the server accepted the
   * message, and only reconciliation can tell the difference.
   */
  function listRecoveryPending() {
    return db.prepare(`SELECT ${COLUMNS} FROM mail_delivery_attempts ORDER BY created_at ASC, delivery_id ASC`)
      .all()
      .filter((row) => RECOVERABLE_STAGES.has(row.stage))
      .map(attemptDto);
  }

  function getAttempt(deliveryId) {
    return attemptDto(db.prepare(`SELECT ${COLUMNS} FROM mail_delivery_attempts WHERE delivery_id = ?`)
      .get(publicId(deliveryId, "req", "delivery_id")));
  }

  function findByRequestId(requestId) {
    const row = db.prepare("SELECT delivery_id FROM mail_delivery_attempts WHERE request_id = ?")
      .get(callerId(requestId, "request_id"));
    return row ? attemptDto(readAttempt(row.delivery_id)) : null;
  }

  /**
   * The most recent attempt for a draft, or null when it has none.
   *
   * A draft can be delivered more than once — a human approves, a send fails
   * in a way that is provably not-sent, the draft is approved again — so
   * "the delivery for this draft" is only meaningful with an explicit
   * ordering. `delivery_id DESC` is the tiebreaker so two attempts created in
   * the same millisecond still resolve deterministically instead of by
   * whatever the storage engine happened to return first.
   *
   * Returns null rather than throwing: a draft with no attempt is a normal
   * state (every draft ever created before the attempts table existed), and
   * the caller has to be able to say so without catching.
   */
  function latestForDraft(draftId) {
    const row = db.prepare(
      `SELECT delivery_id FROM mail_delivery_attempts
        WHERE draft_id = ?
        ORDER BY created_at DESC, delivery_id DESC
        LIMIT 1`,
    ).get(publicId(draftId, "dr", "draft_id"));
    return row ? attemptDto(readAttempt(row.delivery_id)) : null;
  }

  return Object.freeze({
    beginAttempt,
    advance,
    fenceExpiredPrepared,
    startPreparedHeartbeat,
    markRemoteStarted: (input) => advance({ ...input, stage: "remote_started" }),
    markAccepted: (input) => advance({ ...input, stage: "accepted" }),
    markVerified: (input) => advance({ ...input, stage: "verified" }),
    markNotSent: (input) => advance({ ...input, stage: "not_sent" }),
    markUnknown: (input) => advance({ ...input, stage: "unknown" }),
    renewLease,
    listRecoveryPending,
    getAttempt,
    findByRequestId,
    latestForDraft,
  });
}
