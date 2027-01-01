/**
 * The one bounded, read-only answer to "what happened to this send?".
 *
 * `zy-mail query delivery` resolves to this service and reports durable
 * evidence, rather than assuming that a completed read means a successful send.
 *
 * Three rules shape everything below.
 *
   1. Absence of a record is not evidence of absence of a send. A delivery
      whose request id is unknown reports `DELIVERY_NOT_FOUND` and says in
      plain words that this does not prove the message was not sent. The one
      reading that is never available here is "not sent".
   2. `server_accepted` is three-valued, and it is derived from the durable
      stage through the same table the send and replay paths use
      (`deliveryStageOutcome`). An unreadable stage reads as `unknown`, never
      as a pass and never as a failure.
   3. The projection is an allowlist, not a redaction pass. Actor, owner,
      lease, content hash, approval handles, bodies and real recipients are
      absent because they were never selected — a filter that can be forgotten
      is not a boundary. `verification` keeps the three fields an agent
      actually reasons about and drops the raw extension object, which
      carries matched message bodies and server response text.
 */
import { WorkspaceError } from "../workspace/errors.js";
import { isIdempotencyKey, isPublicId } from "../workspace/ids.js";
import { deliveryStageOutcome } from "./mail-delivery-result.js";
import { createMailDeliveryAttemptsService } from "./mail-delivery-attempts.js";

// A failure code is a short machine token. Anything else in `verification`
// is server- or filesystem-shaped and never reaches an agent.
const SAFE_FAILURE = /^[A-Za-z0-9_.:-]{1,120}$/u;
const SAFE_REASON = /^[A-Z][A-Z0-9_]{0,80}$/u;
const MODES = new Set(["new", "reply", "threaded-forward"]);

const DRAFT_COLUMNS = `status, current_revision_id, approved_revision_id, approval_confirmed_at,
       sent_api_mid, sent_rfc_message_id, last_error_code, updated_at`;

function queryError(code, message, status, details, retryable = false) {
  return new WorkspaceError(code, message, { status, retryable, details });
}

/**
 * "Not found" is a statement about this database, never about the server.
 *
 * The sentence is fixed and always present: an agent that reads only the
 * `code` still cannot conclude the message was not delivered, because the
 * human-readable half of the answer is in the message the wrapper prints.
 */
function notFound(selector, value) {
  return queryError(
    "DELIVERY_NOT_FOUND",
    "No delivery record matches this selector in the local mailbox. "
      + "A missing local record does not prove the message was not sent; "
      + "check the draft and the server before concluding anything.",
    404,
    { selector, value, evidence: "absent_local_record_is_not_proof_of_non_delivery" },
    false,
  );
}

function requirePublicId(value, prefix, field) {
  if (!isPublicId(value, prefix)) {
    throw queryError("DELIVERY_ID_INVALID", `${field} is invalid`, 400, { field }, false);
  }
  return value;
}

/**
 * Keep only the verification fields an agent can act on.
 *
 * The stored object is whatever the verifier produced, which includes matched
 * message bodies, server error text and API identifiers. Re-emitting it would
 * put mail content and provider internals into every read of a delivery, so
 * the projection is fixed to `{ok, attempts, failures}`.
 */
function publicVerification(verification) {
  if (!verification || typeof verification !== "object") return null;
  const failures = Array.isArray(verification.failures)
    ? verification.failures
      .filter((code) => typeof code === "string" && SAFE_FAILURE.test(code))
      .slice(0, 12)
    : [];
  return {
    ok: verification.ok === true,
    attempts: Number.isSafeInteger(verification.attempts) && verification.attempts >= 0
      ? verification.attempts
      : 0,
    failures,
  };
}

/**
 * Derive `server_accepted` for a draft that predates the attempts table.
 *
 * Only positive and provably-negative evidence may set this. A recorded
 * server identifier is positive evidence of acceptance; a draft still sitting
 * in a pre-send state is proof no send was attempted. Everything else —
 * `sending`, a bare `failed`, a `sent` with no identifier — is unknown, and
 * guessing `false` there is exactly the duplicate-send bug this module exists
 * to prevent.
 */
function legacyServerAccepted(draft) {
  if (draft.sent_api_mid || draft.sent_rfc_message_id) return true;
  if (["draft", "awaiting_confirmation", "cancelled"].includes(draft.status)) return false;
  return null;
}

export function createAgentMailDeliveryQueryService({ db, attemptsService } = {}) {
  if (!db || typeof db.prepare !== "function") {
    throw new TypeError("Agent mail delivery query service requires db");
  }
  const attempts = attemptsService ?? createMailDeliveryAttemptsService({ db });

  function readDraft(draftId) {
    return db.prepare(`SELECT ${DRAFT_COLUMNS} FROM mail_drafts WHERE draft_id = ?`).get(draftId) ?? null;
  }

  function deriveApprovalStatus(draftId, draft, fallbackRevisionId) {
    if (!draft) return "reconfirmation_required";
    if (draft.current_revision_id && draft.current_revision_id !== fallbackRevisionId) {
      return "superseded_by_newer_revision";
    }
    if ((draft.status === "sent" || draft.status === "sent_unverified")
      && draft.current_revision_id === fallbackRevisionId) {
      return "confirmed_and_sent";
    }
    if (draft.status === "awaiting_confirmation" && draft.approved_revision_id === fallbackRevisionId) {
      if (draft.approval_confirmed_at) return "approved";
      const approvedGrant = db.prepare(
        `SELECT 1 AS ok FROM mail_approval_requests
         WHERE draft_id = ? AND revision_id = ? AND status = 'approved' LIMIT 1`,
      ).get(draftId, fallbackRevisionId);
      return approvedGrant ? "approved" : "awaiting_confirmation";
    }
    return "reconfirmation_required";
  }

  function readFallback(draftId, draft, { previousRevisionId = null } = {}) {
    const rows = db.prepare(
      `SELECT revision_id, payload_json
       FROM mail_draft_events
       WHERE draft_id = ? AND event_type = 'revised'
       ORDER BY rowid DESC`,
    ).all(draftId);
    for (const row of rows) {
      let payload;
      try {
        payload = JSON.parse(row.payload_json || "{}");
      } catch {
        continue;
      }
      if (payload?.fallback_applied !== true) continue;
      if (previousRevisionId && payload?.previous_revision_id !== previousRevisionId) continue;
      const prevRev = typeof payload.previous_revision_id === "string" && isPublicId(payload.previous_revision_id, "dv")
        ? payload.previous_revision_id
        : null;
      const nextRevCandidate = typeof payload.revision_id === "string" ? payload.revision_id : row.revision_id;
      const nextRev = typeof nextRevCandidate === "string" && isPublicId(nextRevCandidate, "dv")
        ? nextRevCandidate
        : null;
      const revisionNo = Number(payload.revision_no);
      if (!prevRev || !nextRev || !Number.isSafeInteger(revisionNo) || revisionNo < 2) continue;
      const reason = typeof payload.fallback_reason === "string" && SAFE_REASON.test(payload.fallback_reason)
        ? payload.fallback_reason
        : "DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE";
      const previousMode = MODES.has(payload.previous_mode) ? payload.previous_mode : "reply";
      const nextMode = MODES.has(payload.next_mode) ? payload.next_mode : "new";
      return {
        applied: true,
        reason,
        previous_mode: previousMode,
        next_mode: nextMode,
        previous_revision_id: prevRev,
        revision_id: nextRev,
        revision_no: revisionNo,
        approval_status: deriveApprovalStatus(draftId, draft, nextRev),
      };
    }
    return null;
  }

  function attemptDto(attempt) {
    const draft = readDraft(attempt.draft_id);
    const fallback = attempt.stage === "not_sent"
      ? readFallback(attempt.draft_id, draft, { previousRevisionId: attempt.revision_id })
      : null;
    return {
      source: "attempt",
      delivery_id: attempt.delivery_id,
      request_id: attempt.request_id,
      draft_id: attempt.draft_id,
      revision_id: attempt.revision_id,
      stage: attempt.stage,
      draft_status: draft?.status ?? null,
      // Three-valued, from the one stage table every delivery surface shares.
      server_accepted: deliveryStageOutcome(attempt.stage).server_accepted,
      server_api_mid: attempt.server_api_mid,
      server_rfc_message_id: attempt.server_rfc_message_id,
      safe_error_code: attempt.safe_error_code,
      verification: publicVerification(attempt.verification),
      ...(fallback ? { fallback } : {}),
      updated_at: attempt.updated_at,
    };
  }

  function legacyDto(draftId, draft) {
    const serverAccepted = legacyServerAccepted(draft);
    const fallback = serverAccepted === true ? null : readFallback(draftId, draft);
    return {
      source: "legacy_draft",
      delivery_id: null,
      request_id: null,
      draft_id: draftId,
      revision_id: draft.current_revision_id,
      stage: null,
      draft_status: draft.status,
      server_accepted: serverAccepted,
      server_api_mid: draft.sent_api_mid,
      server_rfc_message_id: draft.sent_rfc_message_id,
      safe_error_code: draft.last_error_code,
      verification: null,
      ...(fallback ? { fallback } : {}),
      updated_at: draft.updated_at,
    };
  }

  /**
 * Resolve a delivery by its own id.
   *
   * The positional CLI argument is validated before the lookup.
   */
  function byDeliveryId(deliveryId) {
    requirePublicId(deliveryId, "req", "delivery_id");
    let attempt;
    try {
      attempt = attempts.getAttempt(deliveryId);
    } catch (error) {
      // The attempts service refuses an unknown id with its own 404. Replace
      // it with wording that says what a missing record does and does not prove.
      if (error?.code === "DELIVERY_NOT_FOUND") throw notFound("delivery_id", deliveryId);
      throw error;
    }
    return attemptDto(attempt);
  }

  /**
   * Resolve a delivery by the id the caller originally supplied.
   *
   * Delivery ids and request ids share the `req_` prefix, so this is never
   * inferred: an id that is not a recorded request id is not found, not
   * silently retried against the other table.
   */
  function byRequestId(requestId) {
    if (!isIdempotencyKey(requestId)) {
      throw queryError("DELIVERY_ID_INVALID", "request_id is not a valid delivery idempotency key", 400, { field: "request_id" });
    }
    const attempt = attempts.findByRequestId(requestId);
    if (!attempt) throw notFound("request_id", requestId);
    return attemptDto(attempt);
  }

  /**
   * Resolve the most recent delivery for a draft.
   *
   * A draft can be delivered more than once, so "the delivery for this draft"
   * means the latest one, ordered deterministically. A draft that has no
   * attempt at all is a normal state — every draft sent before the attempts
   * table existed — and returns a summary marked `legacy_draft` rather than
   * a not-found error, because "we never wrote an attempt" is not "it was
   * not sent".
   */
  function byDraftId(draftId) {
    requirePublicId(draftId, "dr", "draft_id");
    const attempt = attempts.latestForDraft(draftId);
    if (attempt) return attemptDto(attempt);
    const draft = readDraft(draftId);
    if (!draft) throw notFound("draft_id", draftId);
    return legacyDto(draftId, draft);
  }

  return Object.freeze({ byDeliveryId, byRequestId, byDraftId });
}
