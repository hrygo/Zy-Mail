/**
 * Draft approval state machine — pure transition rules.
 *
 * The persisted mail draft approval lifecycle is:
 *
 *   draft | failed --preview--> awaiting_confirmation --confirm--> awaiting_confirmation
 *     --claimForSend--> sending --recordOutcome--> sent | sent_unverified | failed
 *   awaiting_confirmation | draft | failed --cancel--> cancelled
 *
 * Everything in this module is a pure predicate over already-loaded draft
 * fields. Persistence, locking, event inserts and credential minting stay in
 * the application use case; the rules that decide whether a transition is
 * legal live here so every surface (preview, approval, delivery, reconcile)
 * refuses with the same code and wording.
 */
import { WorkspaceError } from "../errors.js";

export const DRAFT_APPROVAL_STATUSES = Object.freeze([
  "draft",
  "awaiting_confirmation",
  "sending",
  "sent",
  "sent_unverified",
  "failed",
  "cancelled",
]);

export const DRAFT_APPROVAL_MODES = Object.freeze(["new", "reply", "threaded-forward"]);

/** Statuses a caller may (re)bind an approval request against. */
export const PREVIEWABLE_STATUSES = Object.freeze(new Set(["draft", "failed"]));

/** Statuses after which the draft never changes again. */
export const TERMINAL_STATUSES = Object.freeze(new Set(["sent", "sent_unverified", "cancelled"]));

/** Outcomes `recordOutcome` may persist. */
export const OUTCOME_STATUSES = Object.freeze(new Set(["sent", "sent_unverified", "failed"]));

export const SENDABLE_APPROVAL_STATUSES = Object.freeze(new Set(["awaiting_confirmation"]));

function stateError(code, message, status = 409) {
  return new WorkspaceError(code, message, { status });
}

/** Parse an approval timestamp; millisecond precision, fail closed on garbage. */
export function approvalTimestampMs(value, code = "DRAFT_APPROVAL_BINDING_INVALID") {
  if (typeof value !== "string") throw stateError(code, "Draft approval timestamp is invalid", 409);
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw stateError(code, "Draft approval timestamp is invalid", 409);
  return parsed;
}

/**
 * The approval binds the draft's current revision to its content hash and a
 * future expiry. `confirmed` additionally requires the human confirmation to
 * exist (and not be in the future); `confirmed: false` requires it to be absent.
 *
 * @returns {number} expiry timestamp in milliseconds
 */
export function assertApprovalBinding({
  currentRevisionId,
  approvedRevisionId,
  approvedContentHash,
  currentContentHash,
  approvalExpiresAt,
  approvalConfirmedAt,
}, nowMs, { confirmed = false } = {}) {
  if (currentRevisionId !== approvedRevisionId
    || !approvedRevisionId
    || approvedContentHash !== currentContentHash
    || !approvedContentHash
    || !approvalExpiresAt) {
    throw stateError("DRAFT_APPROVAL_BINDING_INVALID", "Draft approval binding is invalid");
  }
  const expiresAtMs = approvalTimestampMs(approvalExpiresAt);
  if (expiresAtMs <= nowMs) throw stateError("DRAFT_APPROVAL_EXPIRED", "Draft approval has expired");
  if (confirmed) {
    if (!approvalConfirmedAt) throw stateError("DRAFT_CLAIM_NOT_ALLOWED", "Draft approval has not been confirmed");
    const confirmedAtMs = approvalTimestampMs(approvalConfirmedAt);
    if (confirmedAtMs > nowMs) throw stateError("DRAFT_APPROVAL_BINDING_INVALID", "Draft approval binding is invalid");
  } else if (approvalConfirmedAt !== null && approvalConfirmedAt !== undefined) {
    throw stateError("DRAFT_APPROVAL_ALREADY_CONFIRMED", "Draft approval has already been confirmed");
  }
  return expiresAtMs;
}

/**
 * Preview (bind a new approval request) is legal from draft/failed, and a
 * fresh preview may replace an existing awaiting_confirmation only while its
 * binding still names the current revision.
 */
export function assertPreviewableState({ status, currentRevisionId, approvedRevisionId, approvalExpiresAt }) {
  if (TERMINAL_STATUSES.has(status) || status === "sending") {
    throw stateError("DRAFT_NOT_PREVIEWABLE", "Draft cannot be previewed in its current state");
  }
  if (status === "awaiting_confirmation") {
    if (!approvalExpiresAt) throw stateError("DRAFT_APPROVAL_BINDING_INVALID", "Draft approval binding is invalid");
    if (approvedRevisionId !== currentRevisionId) {
      throw stateError("DRAFT_APPROVAL_BINDING_INVALID", "Draft approval binding is invalid");
    }
    return;
  }
  if (!PREVIEWABLE_STATUSES.has(status)) {
    throw stateError("DRAFT_NOT_PREVIEWABLE", "Draft cannot be previewed in its current state");
  }
}

/** Confirmation only applies to a draft currently awaiting confirmation. */
export function assertConfirmableState({ status }) {
  if (status !== "awaiting_confirmation") {
    throw stateError("DRAFT_APPROVAL_NOT_PENDING", "Draft is not awaiting confirmation");
  }
}

/** Claim (start sending) requires a human-confirmed, still-current approval. */
export function assertClaimableState({ status, approvalConfirmedAt, expectedConfirmedAt = null }) {
  if (status !== "awaiting_confirmation" || !approvalConfirmedAt
    || (expectedConfirmedAt !== null && expectedConfirmedAt !== undefined
      && approvalConfirmedAt !== expectedConfirmedAt)) {
    throw stateError("DRAFT_CLAIM_NOT_ALLOWED", "Draft is not confirmed for sending");
  }
}

/**
 * `recordOutcome` normally only settles a `sending` draft. Reconciliation is
 * the single exception: a verified `sent` outcome may be re-applied to a draft
 * already settled against the same revision.
 */
export function assertOutcomeState({
  status,
  currentRevisionId,
  outcomeStatus,
  reconciledRevisionId = null,
}) {
  const mayReconcile = outcomeStatus === "sent" && Boolean(reconciledRevisionId)
    && currentRevisionId === reconciledRevisionId;
  if (status !== "sending" && !(mayReconcile && ["sent", "sent_unverified", "failed"].includes(status))) {
    throw stateError("DRAFT_OUTCOME_NOT_ALLOWED", "Draft is not currently sending");
  }
}
