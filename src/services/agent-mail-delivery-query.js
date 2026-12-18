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

const DRAFT_COLUMNS = `status, current_revision_id, sent_api_mid, sent_rfc_message_id,
       last_error_code, updated_at`;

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

  function attemptDto(attempt) {
    const draft = readDraft(attempt.draft_id);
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
      updated_at: attempt.updated_at,
    };
  }

  function legacyDto(draftId, draft) {
    return {
      source: "legacy_draft",
      delivery_id: null,
      request_id: null,
      draft_id: draftId,
      revision_id: draft.current_revision_id,
      stage: null,
      draft_status: draft.status,
      server_accepted: legacyServerAccepted(draft),
      server_api_mid: draft.sent_api_mid,
      server_rfc_message_id: draft.sent_rfc_message_id,
      safe_error_code: draft.last_error_code,
      verification: null,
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
