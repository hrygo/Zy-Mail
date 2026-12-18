/**
 * Recover expired pre-send claims and reconcile possible remote delivery.
 *
 * A prepared attempt can be closed only while its expired claim can still be
 * fenced in the transaction that releases the corresponding draft. Once an
 * attempt reaches the remote-write boundary, it needs server evidence.
 *
 * That asymmetry is the whole design. A process that crashed after calling
 * `sendMail` leaves no local evidence either way, and the server is the only
 * witness. If the witness is silent — network error, session expiry, a
 * conversation index that has not caught up — the honest answer is still
 * `unknown`, and the cost of being wrong in that direction is one extra
 * question for the user. Being wrong the other way is a duplicate mail to a
 * real person, which no metric in this project can pay for.
 *
 * Reconciliation never performs a remote write.
 */
import { ApiSession } from "../auth/api-session.js";
import { composeVerifiedStatus, persistObservedSentMessage, validateSentMessage } from "./send-verification.js";
import { createMailDeliveryAttemptsService, preparedDeliveryLeaseState } from "./mail-delivery-attempts.js";
import { createMailDraftApprovalService } from "./mail-draft-approval.js";
import { normalizeMessageId } from "./thread-resolver.js";
import { finalizeSentAttachments } from "./send-attachments.js";
import { newPublicId } from "../workspace/ids.js";
import { hashCanonical, stableStringify } from "../workspace/canonical.js";

export class DeliveryReconcileError extends Error {
  constructor(message, { code, status = 400, details = null } = {}) {
    super(message);
    this.name = "DeliveryReconcileError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function fail(code, message, status = 400, details = null) {
  throw new DeliveryReconcileError(message, { code, status, details });
}

function requireDeliveryId(value) {
  if (typeof value !== "string" || !/^req_[A-Za-z0-9]{8,}$/u.test(value)) {
    fail("DELIVERY_ID_INVALID", "delivery_id is invalid");
  }
  return value;
}

/**
 * Stages where a remote read could still change the answer.
 *
 * A prepared attempt has yet to start the remote call. A terminal not-sent
 * attempt has positive evidence of non-delivery. A historical verified
 * attempt can still need local settlement.
 */
const RECONCILABLE = new Set(["unknown", "remote_started", "accepted", "verified"]);

function messageIdOf(message) {
  const raw = message?.messageId ?? message?.message_id ?? message?.rfcMessageId ?? null;
  return normalizeMessageId(raw);
}

function midOf(message) {
  const raw = message?.mid ?? message?.api_mid ?? null;
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;
}

/** Compare the readback with the identifiers already attached to this attempt. */
function identityMatches(attempt, message) {
  const sentMid = midOf(message);
  const sentMessageId = messageIdOf(message);
  return sentMid === attempt.server_api_mid
    && (!attempt.server_rfc_message_id || sentMessageId === normalizeMessageId(attempt.server_rfc_message_id));
}

function localDeliveryBinding(db, attempt) {
  return db.prepare(`
    SELECT d.status, d.sent_api_mid, d.sent_rfc_message_id, r.html_body, r.mode, r.reply_to_api_mid,
           r.reply_target_rfc_message_id,
           (SELECT COUNT(*) FROM mail_draft_revision_attachments a WHERE a.revision_id = r.revision_id) AS attachment_count
      FROM mail_drafts d
      JOIN mail_draft_revisions r ON r.revision_id = d.current_revision_id AND r.draft_id = d.draft_id
     WHERE d.draft_id = ? AND r.revision_id = ? AND r.content_hash = ?
       AND NOT EXISTS (SELECT 1 FROM mail_delivery_attempts other
         WHERE other.draft_id = d.draft_id AND other.delivery_id <> ? AND other.stage <> 'not_sent')
  `).get(attempt.draft_id, attempt.revision_id, attempt.content_hash, attempt.delivery_id);
}

function localProjection(db, messageId) {
  return messageId
    ? db.prepare("SELECT direction, api_mid FROM emails WHERE message_id = ? LIMIT 1").get(messageId)
    : null;
}

function draftIdentityMatches(draft, mid, messageId) {
  return (!draft.sent_api_mid || draft.sent_api_mid === mid)
    && (!draft.sent_rfc_message_id || normalizeMessageId(draft.sent_rfc_message_id) === messageId);
}

function locallySettled(db, attempt, draft) {
  if (attempt.stage !== "verified" || draft?.status !== "sent"
    || !draft.sent_api_mid || !draft.sent_rfc_message_id
    || !draftIdentityMatches(draft, attempt.server_api_mid, normalizeMessageId(attempt.server_rfc_message_id))) {
    return false;
  }
  const projected = localProjection(db, normalizeMessageId(attempt.server_rfc_message_id));
  return projected?.direction === "outbound" && projected.api_mid === attempt.server_api_mid;
}

function hasAttachmentEvidence(db, attempt, draft, message) {
  if (draft.attachment_count === 0) return true;
  const materialization = attempt.verification?.attachment_materialization;
  return materialization?.status === "ready"
    && materialization.total === draft.attachment_count
    && materialization.pending_count === 0
    && Array.isArray(message.attachments)
    && message.attachments.length >= draft.attachment_count
    && localProjection(db, message.messageId)?.direction === "outbound";
}

function settleVerifiedDelivery(db, original, message, verification) {
  return db.transaction(() => {
    const attempts = createMailDeliveryAttemptsService({ db });
    const current = attempts.getAttempt(original.delivery_id);
    const draft = localDeliveryBinding(db, current);
    if (!draft || !RECONCILABLE.has(current.stage) || !identityMatches(current, message)
      || current.request_id !== original.request_id || current.draft_id !== original.draft_id
      || current.revision_id !== original.revision_id || current.content_hash !== original.content_hash) {
      return { delivery: current, replayed: true, reason: "delivery_binding_changed" };
    }
    if (locallySettled(db, current, draft)) return { delivery: current, replayed: true };
    if (!hasAttachmentEvidence(db, current, draft, message)) {
      return { delivery: current, replayed: true, reason: "found_on_server_unverified", detail: "attachment_localization_pending" };
    }

    const mid = message.mid;
    const messageId = message.messageId;
    const projection = localProjection(db, messageId);
    if (!["sending", "failed", "sent_unverified", "sent"].includes(draft.status)
      || !draftIdentityMatches(draft, mid, messageId)
      || (projection?.api_mid && projection.api_mid !== mid)) {
      return { delivery: current, replayed: true, reason: "local_identity_mismatch" };
    }

    persistObservedSentMessage(db, {
      message,
      replyTo: draft.reply_to_api_mid,
      markReplyTarget: ["reply", "threaded-forward"].includes(draft.mode),
    });
    if (draft.status !== "sent" || !draft.sent_api_mid || !draft.sent_rfc_message_id) {
      createMailDraftApprovalService({ db }).recordOutcome({
        draft_id: current.draft_id,
        actor: current.actor,
        status: "sent",
        sent_api_mid: mid,
        sent_rfc_message_id: messageId,
      }, { reconciledRevision: current.revision_id });
    }
    if (current.stage === "remote_started") attempts.markAccepted({ delivery_id: current.delivery_id });
    const delivery = attempts.markVerified({
      delivery_id: current.delivery_id,
      server_api_mid: mid,
      server_rfc_message_id: messageId,
      safe_error_code: null,
      verification: { ...verification, attempts: 1 },
    });
    return { delivery, replayed: false };
  })();
}

function recoverPreparedDelivery(db, id, clock) {
  return db.transaction(() => {
    const attempts = createMailDeliveryAttemptsService({ db, clock });
    const attempt = attempts.getAttempt(id);
    const state = preparedDeliveryLeaseState(attempt, new Date(clock()));
    if (state !== "prepared_lease_expired") return { delivery: attempt, replayed: true, reason: state };

    const revision = localDeliveryBinding(db, attempt);
    const approval = db.prepare(`SELECT 1 FROM mail_approval_requests
      WHERE request_id = ? AND status = 'consumed' AND consumed_delivery_id = ?
        AND draft_id = ? AND revision_id = ? AND content_hash = ? AND requested_actor = ?`).get(
      attempt.approval_request_id, id, attempt.draft_id, attempt.revision_id, attempt.content_hash, attempt.actor,
    );
    if (!approval || !["sending", "failed"].includes(revision?.status)
      || revision.sent_api_mid !== null || revision.sent_rfc_message_id !== null) {
      return { delivery: attempt, replayed: true, reason: "prepared_binding_unavailable" };
    }

    const fenced = attempts.fenceExpiredPrepared(id);
    if (fenced.replayed) return fenced;
    if (revision.status === "sending") {
      createMailDraftApprovalService({ db, clock }).recordOutcome({
        draft_id: attempt.draft_id,
        actor: attempt.actor,
        status: "failed",
        error_code: "DELIVERY_PREPARED_EXPIRED",
      });
    }
    return { ...fenced, reason: "prepared_attempt_recovered" };
  })();
}

export async function reconcileDelivery({
  db,
  attemptsService,
  deliveryId,
  sessionFactory = () => new ApiSession(),
  withWritableDb = (finish) => finish(db),
  clock = () => Date.now(),
} = {}) {
  if (!db) fail("DELIVERY_RECONCILE_DB_REQUIRED", "A database handle is required", 500);
  if (!attemptsService || typeof attemptsService.getAttempt !== "function") {
    fail("DELIVERY_RECONCILE_UNAVAILABLE", "Delivery attempts service is not available", 503);
  }
  const id = requireDeliveryId(deliveryId);
  const attempt = attemptsService.getAttempt(id);

  if (attempt.stage === "prepared") {
    const state = preparedDeliveryLeaseState(attempt, new Date(clock()));
    if (state !== "prepared_lease_expired") {
      return { delivery: attempt, reconciled: false, reason: state };
    }
    const result = withWritableDb((writable) => recoverPreparedDelivery(writable, id, clock));
    return { delivery: result.delivery, reconciled: !result.replayed, reason: result.reason };
  }

  if (!RECONCILABLE.has(attempt.stage)) {
    return {
      delivery: attempt,
      reconciled: false,
      reason: `stage_${attempt.stage}_needs_no_reconciliation`,
    };
  }

  const mid = attempt.server_api_mid ?? null;
  if (!mid) {
    // Without an exact server identifier there is no safe remote query. Do not
    // initialize a session (which can contact the server) just to say so.
    return {
      delivery: attempt,
      reconciled: false,
      reason: "no_server_identifier_recorded",
    };
  }

  const revision = localDeliveryBinding(db, attempt);
  if (!revision) {
    return { delivery: attempt, reconciled: false, reason: "revision_binding_unavailable" };
  }
  if (locallySettled(db, attempt, revision)) {
    return { delivery: attempt, reconciled: false, reason: "stage_verified_needs_no_reconciliation" };
  }
  const threaded = revision.mode === "reply" || revision.mode === "threaded-forward";

  let message = null;
  let readError = null;
  try {
    const session = await sessionFactory();
    if (!session || typeof session.init !== "function" || typeof session.readMessage !== "function") {
      fail("DELIVERY_RECONCILE_UNAVAILABLE", "Mail session is not available", 503);
    }
    await session.init();
    message = await session.readMessage(mid, { includeEmlFallback: threaded });
  } catch (error) {
    if (error instanceof DeliveryReconcileError) throw error;
    readError = "coremail_read_failed";
  }

  if (readError !== null || !message) {
    return {
      delivery: attemptsService.getAttempt(id),
      reconciled: false,
      reason: "server_read_failed",
      detail: readError,
      // Said out loud because the alternative reading — "not found, so not
      // sent" — is the exact inference this tool must not invite.
      note: "The server could not be read. This does not mean the message was not sent.",
    };
  }

  if (!identityMatches(attempt, message)) {
    return {
      delivery: attemptsService.getAttempt(id),
      reconciled: false,
      reason: "server_identity_mismatch",
      note: "The message found on the server does not match the identifiers recorded for this send.",
    };
  }

  if (threaded && (!revision.reply_to_api_mid || !revision.reply_target_rfc_message_id)) {
    return {
      delivery: attemptsService.getAttempt(id),
      reconciled: false,
      reason: "found_on_server_unverified",
      detail: "reply_target_message_id_missing",
    };
  }
  const observed = { ...message, mid: midOf(message), messageId: messageIdOf(message) };
  const verification = validateSentMessage({
    message: observed,
    userHtml: revision.html_body,
    targetMessageId: threaded ? revision.reply_target_rfc_message_id : null,
    requireQuote: threaded,
  });
  // Readback can confirm the body and RFC headers. For files, require the
  // original upload and materialization's recorded completion as well.
  const outcome = composeVerifiedStatus({
    verification,
    attachmentMaterialization: { status: hasAttachmentEvidence(db, attempt, revision, observed) ? "ready" : "pending" },
  });
  if (!outcome.ok) {
    return {
      delivery: attemptsService.getAttempt(id),
      reconciled: false,
      reason: "found_on_server_unverified",
      detail: outcome.failures.join(", "),
    };
  }

  const updated = withWritableDb((writable) => settleVerifiedDelivery(writable, attempt, observed, verification));
  return {
    delivery: updated.delivery,
    reconciled: !updated.replayed,
    reason: updated.reason ?? (updated.replayed ? "stage_verified_needs_no_reconciliation" : "verified_on_server"),
    ...(updated.detail ? { detail: updated.detail } : {}),
  };
}

function emptyAttachmentMaterialization(total, status = "ready") {
  return {
    status,
    total,
    materialized: status === "ready" ? total : 0,
    pending_count: status === "ready" ? 0 : total,
    error_count: 0,
    reasons: [],
  };
}

function unverifiedDraftResult(draft, {
  sentApiMid = draft.sent_api_mid ?? null,
  sentRfcMessageId = draft.sent_rfc_message_id ?? null,
  lastErrorCode = draft.last_error_code ?? null,
  attempts = 0,
  failures = [],
  attachmentMaterialization = null,
} = {}) {
  const total = Number(draft.attachment_count ?? 0);
  return {
    draft_id: draft.draft_id,
    revision_id: draft.current_revision_id,
    status: "sent_unverified",
    server_accepted: true,
    sent_api_mid: sentApiMid,
    sent_rfc_message_id: sentRfcMessageId,
    last_error_code: lastErrorCode,
    verification: { ok: false, attempts, failures },
    attachment_materialization: attachmentMaterialization
      || emptyAttachmentMaterialization(total, total === 0 ? "ready" : "pending"),
  };
}

/**
 * Reconcile a `sent_unverified` mail draft in strictly read-only mode against
 * the Coremail server (readback + attachment materialization). Never resends.
 */
export async function reconcileDraftDelivery({
  db,
  draftId,
  sessionFactory = () => new ApiSession(),
  attachmentRoot,
  withWritableDb = (finish) => finish(db),
  clock = () => Date.now(),
} = {}) {
  if (!db) fail("DELIVERY_RECONCILE_DB_REQUIRED", "A database handle is required", 500);
  if (typeof draftId !== "string" || draftId.trim() === "") {
    fail("DRAFT_ID_INVALID", "draft_id is invalid", 400);
  }

  const draft = db.prepare(`
    SELECT d.draft_id, d.status, d.current_revision_id, d.sent_api_mid, d.sent_rfc_message_id,
           d.last_error_code, r.revision_id, r.content_hash, r.html_body, r.mode,
           r.reply_to_api_mid, r.reply_target_rfc_message_id,
           (SELECT COUNT(*) FROM mail_draft_revision_attachments a WHERE a.revision_id = r.revision_id) AS attachment_count
      FROM mail_drafts d
      LEFT JOIN mail_draft_revisions r ON r.revision_id = d.current_revision_id AND r.draft_id = d.draft_id
     WHERE d.draft_id = ?
  `).get(draftId);

  if (!draft) {
    fail("DRAFT_NOT_FOUND", "Mail draft was not found", 404);
  }

  const totalAttachments = Number(draft.attachment_count ?? 0);
  if (draft.status === "sent") {
    return {
      draft_id: draft.draft_id,
      revision_id: draft.current_revision_id,
      status: "sent",
      server_accepted: Boolean(draft.sent_api_mid),
      sent_api_mid: draft.sent_api_mid ?? null,
      sent_rfc_message_id: draft.sent_rfc_message_id ?? null,
      last_error_code: draft.last_error_code ?? null,
      verification: { ok: true, attempts: 0, failures: [] },
      attachment_materialization: emptyAttachmentMaterialization(totalAttachments, "ready"),
    };
  }

  if (draft.status !== "sent_unverified") {
    fail("DRAFT_VERIFY_INVALID_STATE", "Only sent_unverified drafts can be verified", 409);
  }

  const attemptRow = db.prepare(`
    SELECT delivery_id, stage, server_api_mid, server_rfc_message_id
      FROM mail_delivery_attempts
     WHERE draft_id = ? AND revision_id = ? AND content_hash = ? AND stage <> 'not_sent'
     ORDER BY created_at DESC LIMIT 1
  `).get(draft.draft_id, draft.current_revision_id, draft.content_hash);

  const expectedMid = draft.sent_api_mid || attemptRow?.server_api_mid || null;
  const expectedRfcId = draft.sent_rfc_message_id || attemptRow?.server_rfc_message_id || null;
  if (!expectedMid) {
    return unverifiedDraftResult(draft, {
      failures: ["server_identifier_missing"],
      attachmentMaterialization: {
        ...emptyAttachmentMaterialization(totalAttachments, totalAttachments === 0 ? "ready" : "pending"),
        ...(totalAttachments > 0 ? { reasons: ["SERVER_IDENTIFIER_MISSING"] } : {}),
      },
    });
  }

  const threaded = draft.mode === "reply" || draft.mode === "threaded-forward";
  if (threaded && (!draft.reply_to_api_mid || !draft.reply_target_rfc_message_id)) {
    return unverifiedDraftResult(draft, {
      sentApiMid: expectedMid,
      sentRfcMessageId: expectedRfcId,
      failures: ["reply_target_message_id_missing"],
    });
  }

  let session = null;
  let message = null;
  let readError = null;
  try {
    session = await sessionFactory();
    if (!session || typeof session.init !== "function" || typeof session.readMessage !== "function") {
      fail("DELIVERY_RECONCILE_UNAVAILABLE", "Mail session is not available", 503);
    }
    await session.init();
    message = await session.readMessage(expectedMid, { includeEmlFallback: threaded });
  } catch (error) {
    if (error instanceof DeliveryReconcileError) throw error;
    readError = "coremail_read_failed";
  }

  if (readError !== null || !message) {
    return unverifiedDraftResult(draft, {
      sentApiMid: expectedMid,
      sentRfcMessageId: expectedRfcId,
      lastErrorCode: draft.last_error_code ?? "COREMAIL_READ_FAILED",
      attempts: 1,
      failures: [readError || "server_read_failed"],
    });
  }

  const observedMid = midOf(message);
  const observedMessageId = messageIdOf(message);
  if (!observedMid || !observedMessageId
    || observedMid !== expectedMid
    || (expectedRfcId && normalizeMessageId(expectedRfcId) !== observedMessageId)) {
    return unverifiedDraftResult(draft, {
      sentApiMid: expectedMid,
      sentRfcMessageId: expectedRfcId,
      lastErrorCode: draft.last_error_code ?? "SERVER_IDENTITY_MISMATCH",
      attempts: 1,
      failures: ["server_identity_mismatch"],
    });
  }

  const observed = { ...message, mid: observedMid, messageId: observedMessageId };
  const verification = validateSentMessage({
    message: observed,
    userHtml: draft.html_body,
    targetMessageId: threaded ? draft.reply_target_rfc_message_id : null,
    requireQuote: threaded,
  });

  const persisted = withWritableDb((writable) => writable.transaction(() => persistObservedSentMessage(writable, {
    message: observed,
    replyTo: draft.reply_to_api_mid,
    markReplyTarget: threaded,
  }))());
  const emailId = persisted?.emailId ?? null;

  let attachmentMaterialization = emptyAttachmentMaterialization(totalAttachments, "ready");
  if (totalAttachments > 0) {
    const observedAttachments = Array.isArray(observed.attachments) ? observed.attachments : [];
    const mat = await finalizeSentAttachments({
      db,
      session,
      emailId,
      apiMid: observedMid,
      messageId: observedMessageId,
      attachments: observedAttachments,
      sources: [],
      uploadedAttachments: [],
      ...(attachmentRoot ? { root: attachmentRoot } : {}),
    });
    const readbackMissingCount = Math.max(0, totalAttachments - observedAttachments.length);
    const pendingCount = (Array.isArray(mat.pending) ? mat.pending.length : 0) + readbackMissingCount;
    const errorCount = Array.isArray(mat.errors) ? mat.errors.length : 0;
    const reasons = Array.isArray(mat.reason_codes) ? [...mat.reason_codes] : [];
    if (readbackMissingCount > 0 && !reasons.includes("SERVER_READBACK_MISSING")) {
      reasons.push("SERVER_READBACK_MISSING");
    }
    const ready = mat.status === "ready" && readbackMissingCount === 0 && pendingCount === 0;
    attachmentMaterialization = {
      status: ready ? "ready" : "pending",
      total: totalAttachments,
      materialized: Math.max(0, totalAttachments - pendingCount),
      pending_count: pendingCount,
      error_count: errorCount,
      reasons,
    };
  }

  const outcome = composeVerifiedStatus({
    verification,
    attachmentMaterialization: { status: attachmentMaterialization.status },
  });
  if (!outcome.ok) {
    return unverifiedDraftResult(draft, {
      sentApiMid: observedMid,
      sentRfcMessageId: observedMessageId,
      attempts: 1,
      failures: outcome.failures,
      attachmentMaterialization,
    });
  }

  const settled = withWritableDb((writable) => writable.transaction(() => {
    const current = writable.prepare(`
      SELECT d.draft_id, d.status, d.current_revision_id, d.sent_api_mid, d.sent_rfc_message_id,
             r.content_hash
        FROM mail_drafts d
        JOIN mail_draft_revisions r ON r.revision_id = d.current_revision_id AND r.draft_id = d.draft_id
       WHERE d.draft_id = ?
    `).get(draft.draft_id);
    if (!current) fail("DRAFT_NOT_FOUND", "Mail draft was not found", 404);
    if (current.status === "sent") {
      return {
        status: "sent",
        sent_api_mid: current.sent_api_mid,
        sent_rfc_message_id: current.sent_rfc_message_id,
      };
    }
    if (current.status !== "sent_unverified" || current.current_revision_id !== draft.current_revision_id) {
      fail("DRAFT_VERIFY_INVALID_STATE", "Draft state changed during verification", 409);
    }

    const approval = createMailDraftApprovalService({ db: writable, clock });
    const recorded = approval.recordOutcome({
      draft_id: current.draft_id,
      actor: "local_user",
      status: "sent",
      sent_api_mid: observedMid,
      sent_rfc_message_id: observedMessageId,
    }, { reconciledRevision: current.current_revision_id });

    const attempts = createMailDeliveryAttemptsService({ db: writable, clock });
    const latestAttempt = writable.prepare(`
      SELECT delivery_id, stage
        FROM mail_delivery_attempts
       WHERE draft_id = ? AND revision_id = ? AND content_hash = ? AND stage <> 'not_sent'
       ORDER BY created_at DESC LIMIT 1
    `).get(current.draft_id, current.current_revision_id, current.content_hash);
    if (latestAttempt && RECONCILABLE.has(latestAttempt.stage)) {
      if (latestAttempt.stage === "remote_started") {
        attempts.markAccepted({ delivery_id: latestAttempt.delivery_id });
      }
      attempts.markVerified({
        delivery_id: latestAttempt.delivery_id,
        server_api_mid: observedMid,
        server_rfc_message_id: observedMessageId,
        safe_error_code: null,
        verification: { ...verification, attempts: 1, attachment_materialization: attachmentMaterialization },
      });
    }

    return recorded;
  })());

  return {
    draft_id: draft.draft_id,
    revision_id: draft.current_revision_id,
    status: settled.status,
    server_accepted: true,
    sent_api_mid: settled.sent_api_mid ?? observedMid,
    sent_rfc_message_id: settled.sent_rfc_message_id ?? observedMessageId,
    last_error_code: null,
    verification: { ok: true, attempts: 1, failures: [] },
    attachment_materialization: attachmentMaterialization,
  };
}

const UNVERIFIED_RESOLUTIONS = new Map([
  ["confirm_sent", { status: "sent", eventType: "sent", errorCode: null }],
  ["mark_failed", { status: "failed", eventType: "failed", errorCode: "MANUAL_MARKED_FAILED" }],
  ["dismiss", { status: "cancelled", eventType: "cancelled", errorCode: null }],
]);

/**
 * Manually resolve a `sent_unverified` draft when automatic readback cannot
 * settle it (for example missing server MID, purged sent copy, or attachment
 * mismatch). Never calls sendMail; records an explicit human audit event.
 */
export function resolveUnverifiedDraft({
  db,
  draftId,
  resolution,
  withWritableDb = (finish) => finish(db),
  clock = () => Date.now(),
} = {}) {
  if (!db) fail("DELIVERY_RECONCILE_DB_REQUIRED", "A database handle is required", 500);
  if (typeof draftId !== "string" || draftId.trim() === "") {
    fail("DRAFT_ID_INVALID", "draft_id is invalid", 400);
  }
  const spec = UNVERIFIED_RESOLUTIONS.get(resolution);
  if (!spec) {
    fail("DRAFT_RESOLUTION_INVALID", "resolution must be confirm_sent, mark_failed, or dismiss", 400);
  }

  return withWritableDb((writable) => writable.transaction(() => {
    const draft = writable.prepare(`
      SELECT d.draft_id, d.version, d.status, d.current_revision_id, d.sent_api_mid, d.sent_rfc_message_id,
             (SELECT COUNT(*) FROM mail_draft_revision_attachments a WHERE a.revision_id = d.current_revision_id) AS attachment_count
        FROM mail_drafts d
       WHERE d.draft_id = ?
    `).get(draftId);
    if (!draft) fail("DRAFT_NOT_FOUND", "Mail draft was not found", 404);
    if (draft.status !== "sent_unverified") {
      fail("DRAFT_VERIFY_INVALID_STATE", "Only sent_unverified drafts can be resolved", 409);
    }

    const nowIso = new Date(clock()).toISOString();
    const errorAt = spec.errorCode === null ? null : nowIso;
    const changed = writable.prepare(`
      UPDATE mail_drafts
         SET status = ?,
             last_error_code = ?,
             last_error_at = ?,
             approved_revision_id = NULL,
             approved_content_hash = NULL,
             approval_expires_at = NULL,
             approval_confirmed_at = NULL,
             updated_at = ?
       WHERE draft_id = ? AND version = ? AND status = 'sent_unverified'
    `).run(spec.status, spec.errorCode, errorAt, nowIso, draft.draft_id, draft.version);
    if (Number(changed.changes) !== 1) {
      fail("DRAFT_STATE_CONFLICT", "Draft state changed during resolution", 409);
    }

    const payload = { manual_resolution: resolution };
    writable.prepare(`
      INSERT INTO mail_draft_events
        (event_id, draft_id, revision_id, event_type, payload_hash, payload_json, actor, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      newPublicId("de"),
      draft.draft_id,
      draft.current_revision_id,
      spec.eventType,
      hashCanonical("mail-draft-event", 1, payload),
      stableStringify(payload),
      "local_user",
      nowIso,
    );

    const total = Number(draft.attachment_count ?? 0);
    return {
      draft_id: draft.draft_id,
      revision_id: draft.current_revision_id,
      status: spec.status,
      server_accepted: spec.status === "sent",
      sent_api_mid: draft.sent_api_mid ?? null,
      sent_rfc_message_id: draft.sent_rfc_message_id ?? null,
      last_error_code: spec.errorCode,
      verification: { ok: spec.status === "sent", attempts: 0, failures: [] },
      attachment_materialization: emptyAttachmentMaterialization(total, spec.status === "sent" ? "ready" : "pending"),
    };
  })());
}
