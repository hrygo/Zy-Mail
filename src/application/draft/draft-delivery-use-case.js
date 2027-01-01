import { hashCanonical, stableStringify } from "../../domain/canonical.js";
import { addThreadSubjectPrefix } from "../../domain/draft/thread-subject.js";
import { WorkspaceError } from "../../domain/errors.js";
import { isPublicId, newPublicId } from "../../domain/ids.js";
import { redactText } from "../../domain/redaction.js";

/**
 * Mail draft delivery use case (application layer).
 *
 * One confirmed, immutable delivery: confirm + claim the approval, stage the
 * pinned attachments, send once through Coremail, verify/read back, persist the
 * outcome and reconcile on unknown receipts. Every adapter (session factory,
 * verification, staging, attempts, result projection, advisory) is injected by
 * the legacy facade `src/services/mail-draft-delivery.js`.
 */

const INPUT_FIELDS = new Set(["draft_id", "actor", "approval_token", "approval_handle", "force"]);
const AUTHORIZED_INPUT_FIELDS = new Set([
  "request_id",
  "draft_id",
  "actor",
  "approval_request_id",
  "expected_revision_id",
]);

/**
 * Validate the authorized Agent send input.
 *
 * `force` is absent from the accepted set on purpose. Forcing a protected
 * recipient is a human decision made in the UI with the recipient list in
 * front of them; a model that could pass it here would be able to approve on
 * their behalf, which is the exact authority this design removes.
 */
function assertAuthorizedInputObject(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw deliveryError("DRAFT_DELIVERY_INPUT_INVALID", "Mail draft delivery input is invalid", 400);
  }
  for (const key of Object.keys(input)) {
    if (!AUTHORIZED_INPUT_FIELDS.has(key)) {
      throw deliveryError("DRAFT_DELIVERY_INPUT_INVALID", "Mail draft delivery input is invalid", 400);
    }
  }
  for (const key of ["request_id", "draft_id", "actor", "approval_request_id"]) {
    if (typeof input[key] !== "string" || input[key].trim() === "") {
      throw deliveryError("DRAFT_DELIVERY_INPUT_INVALID", "Mail draft delivery input is invalid", 400);
    }
  }
  if (input.expected_revision_id !== undefined && typeof input.expected_revision_id !== "string") {
    throw deliveryError("DRAFT_DELIVERY_INPUT_INVALID", "Mail draft delivery input is invalid", 400);
  }
}
const SAFE_IDENTIFIER = /^[A-Za-z0-9@._:+<>=-]{1,512}$/u;
const SAFE_FAILURE = /^[A-Za-z0-9_.:-]{1,120}$/u;
const REPLY_TARGET_FALLBACK_REASON = "DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE";
const REPLY_TARGET_FALLBACK_RETRY_HINT =
  '云端原邮件已删除或无法定位，已自动生成新邮件修订（mode: "new"），请重新预览并在 UI 确认后发送';
const FALLBACK_APPROVAL_STATUSES = new Set([
  "reconfirmation_required",
  "awaiting_confirmation",
  "approved",
  "confirmed_and_sent",
  "superseded_by_newer_revision",
]);

function deliveryError(code, message, status = 500, cause) {
  return new WorkspaceError(code, message, {
    status,
    cause,
    ...(cause === undefined ? {} : { details: causeDetails(cause) }),
  });
}

/**
 * A safe, structured summary of whatever was wrapped.
 *
 * The cause stays on `Error.cause` for a programmatic reader, but every
 * envelope in this codebase projects `toPublic()`, which carries `code`,
 * `message`, `details` and `retryable` — and nothing else. A wrapped
 * `WorkspaceError` whose code and message were only on the cause chain
 * therefore reached the agent as an unexplained failure. The message goes
 * through the same redaction as any user-facing delivery error, because a
 * storage refusal can quote a constraint name or a row value.
 */
function causeDetails(cause) {
  const error = cause instanceof Error ? cause : null;
  return {
    cause_code: typeof error?.code === "string" ? error.code : null,
    cause_message: deliveryMessage(error ?? cause),
  };
}

function assertInputObject(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw deliveryError("DRAFT_DELIVERY_INPUT_INVALID", "Mail draft delivery input is invalid", 400);
  }
  for (const key of Object.keys(input)) {
    if (!INPUT_FIELDS.has(key)) {
      throw deliveryError("DRAFT_DELIVERY_INPUT_INVALID", "Mail draft delivery input is invalid", 400);
    }
  }
  if (typeof input.draft_id !== "string" || typeof input.actor !== "string") {
    throw deliveryError("DRAFT_DELIVERY_INPUT_INVALID", "Mail draft delivery input is invalid", 400);
  }
  // Exactly one confirmation credential: the legacy plaintext token or the
  // Agent-facing handle that never leaves CLI-managed approval storage.
  const hasToken = typeof input.approval_token === "string";
  const hasHandle = typeof input.approval_handle === "string";
  if (hasToken === hasHandle) {
    throw deliveryError("DRAFT_DELIVERY_INPUT_INVALID", "Mail draft delivery input is invalid", 400);
  }
  if (input.force !== undefined && typeof input.force !== "boolean") {
    throw deliveryError("DRAFT_DELIVERY_INPUT_INVALID", "Mail draft delivery input is invalid", 400);
  }
}

function safeIdentifier(value) {
  return typeof value === "string" && SAFE_IDENTIFIER.test(value) ? value : null;
}

function safeFailureCodes(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(item => typeof item === "string" && SAFE_FAILURE.test(item)).slice(0, 12);
}

// Transient remote failures are recoverable; validation/blocked are not.
function classifyDeliveryFailure(error) {
  const cause = String(error instanceof Error ? error.message : error ?? "");
  const transient = /ECONN|ETIMEDOUT|EAI_AGAIN|ENET|ERR_CONNECTION|ERR_NETWORK|fetch failed|socket|503|502|504|session expired|session is expired|auth.*fail|refresh/i.test(cause);
  const recoverable = error?.retryable === true || (error instanceof WorkspaceError && error.retryable === true) || transient;
  return {
    recoverable,
    retryHint: recoverable
      ? "重新执行 draft send（相同 draft_id / actor / approval_token）"
      : "错误不可自动重试；读取 draft events 核实原因，必要时修改草稿后重新预览",
  };
}

function isTransientReplyTargetReadFailure(error) {
  if (!error) return false;
  if (error.retryable === true) return true;
  if (Number.isInteger(error.status) && error.status >= 500) return true;
  if (error.name === "SessionExpiredError") return true;
  if (classifyDeliveryFailure(error).recoverable) return true;
  const text = String(error instanceof Error ? error.message : error ?? "");
  return /429|rate.?limit|temporar|timeout|timed out|service unavailable|bad gateway|gateway timeout/i.test(text);
}

function lookupLocalReplyTarget(db, replyTo) {
  if (typeof replyTo !== "string" || replyTo.trim() === "") return null;
  try {
    const row = db.prepare(
      "SELECT id, subject FROM emails WHERE api_mid = ? ORDER BY id DESC LIMIT 1",
    ).get(replyTo.trim());
    if (!row || !Number.isSafeInteger(Number(row.id)) || Number(row.id) < 1) return null;
    return {
      id: Number(row.id),
      subject: typeof row.subject === "string" ? row.subject : "",
    };
  } catch {
    return null;
  }
}

function deliveryMessage(error) {
  return redactText(stripUnpersistableCharacters(error instanceof Error ? error.message : error ?? ""))
    .replace(/(^|[\s("'=])\/[^\s"'`,;)]*/g, "$1[path]")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[email]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_ERROR_DETAIL);
}

// `error_detail` is validated on its way into storage by `safeText`, which
// refuses any control character outside TAB/LF/CR. An error message carrying
// one — an ANSI colour sequence from a child process, a BEL, a NUL in a
// response body — would fail that check, so the outcome would not persist and
// the draft would be stranded in `sending` with no terminal event and no
// `sent`/`failed` row. The detail is the only casualty; the delivery outcome
// itself is the fact that must survive.
//
// Stripping happens *before* redaction rather than after, because a control
// character embedded in a keyword (`pass␛word=…`) also breaks the scrubber's
// word boundaries, so leaving them in would let a credential through
// unredacted as well as failing to persist.
const UNPERSISTABLE_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu;
const MAX_ERROR_DETAIL = 2000;
// Must match the bound `safeText` enforces on `retry_hint`.
const MAX_RETRY_HINT = 500;
const MAX_SUBJECT_LENGTH = 998;

function stripUnpersistableCharacters(value) {
  // A space rather than a deletion: control bytes carry nothing a reader
  // needs, and gluing the surrounding words together would corrupt them. The
  // existing whitespace collapse then normalises the result.
  return String(value ?? "").replace(UNPERSISTABLE_CHARACTERS, " ");
}

function maskReplyTargetMid(replyTo) {
  if (typeof replyTo !== "string") return null;
  const cleaned = redactText(stripUnpersistableCharacters(replyTo))
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[email]")
    .replace(/[\\/\s]+/g, "_")
    .trim();
  if (!cleaned) return null;
  if (cleaned.length <= 6) return `${cleaned.slice(0, 2)}***`;
  if (cleaned.length <= 10) return `${cleaned.slice(0, 3)}…${cleaned.slice(-2)}`;
  return `${cleaned.slice(0, 4)}…${cleaned.slice(-3)}`;
}

function sanitizeFallbackEventPayload(value) {
  if (Array.isArray(value)) return value.map(sanitizeFallbackEventPayload);
  if (!value || typeof value !== "object") return value;
  const forbidden = new Set([
    "absolute_path",
    "file_path",
    "object_key",
    "path",
    "staging_path",
    "temporary_path",
    "token",
    "approval_token",
    "password",
    "secret",
    "cookie",
    "sid",
  ]);
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !forbidden.has(key.toLowerCase()))
      .map(([key, child]) => [key, sanitizeFallbackEventPayload(child)]),
  );
}

function publicFallback(value) {
  if (!value || typeof value !== "object" || value.applied !== true) return null;
  if (typeof value.previous_revision_id !== "string" || !isPublicId(value.previous_revision_id, "dv")) return null;
  if (typeof value.revision_id !== "string" || !isPublicId(value.revision_id, "dv")) return null;
  if (!Number.isSafeInteger(value.revision_no) || value.revision_no < 2) return null;
  const approvalStatus = FALLBACK_APPROVAL_STATUSES.has(value.approval_status)
    ? value.approval_status
    : "reconfirmation_required";
  return {
    applied: true,
    reason: typeof value.reason === "string" && SAFE_FAILURE.test(value.reason)
      ? value.reason
      : REPLY_TARGET_FALLBACK_REASON,
    previous_mode: value.previous_mode === "threaded-forward" ? "threaded-forward" : "reply",
    next_mode: "new",
    previous_revision_id: value.previous_revision_id,
    revision_id: value.revision_id,
    revision_no: value.revision_no,
    approval_status: approvalStatus,
  };
}

function deriveFallbackSubject(existingSubject, cachedSubject) {
  const current = typeof existingSubject === "string"
    ? stripUnpersistableCharacters(existingSubject).replace(/[\r\n]+/g, " ").trim()
    : "";
  const cached = typeof cachedSubject === "string"
    ? stripUnpersistableCharacters(cachedSubject).replace(/[\r\n]+/g, " ").trim()
    : "";
  const source = current || cached;
  const prefixed = addThreadSubjectPrefix(source, "reply") || current || "Re:";
  return prefixed.slice(0, MAX_SUBJECT_LENGTH);
}

function deriveFallbackApprovalStatus(db, draftId, fallbackRevisionId) {
  try {
    const draft = db.prepare(
      `SELECT status, current_revision_id, approved_revision_id, approval_confirmed_at
       FROM mail_drafts WHERE draft_id = ?`,
    ).get(draftId);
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
  } catch {
    return "reconfirmation_required";
  }
}

function lookupPersistedFallback(db, draftId, previousRevisionId) {
  if (!isPublicId(draftId, "dr") || !isPublicId(previousRevisionId, "dv")) return null;
  try {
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
      if (payload?.fallback_applied !== true || payload?.previous_revision_id !== previousRevisionId) {
        continue;
      }
      const nextRevisionId = typeof payload.revision_id === "string" ? payload.revision_id : row.revision_id;
      return publicFallback({
        applied: true,
        reason: payload.fallback_reason || REPLY_TARGET_FALLBACK_REASON,
        previous_mode: payload.previous_mode || "reply",
        next_mode: payload.next_mode || "new",
        previous_revision_id: previousRevisionId,
        revision_id: nextRevisionId,
        revision_no: Number(payload.revision_no),
        approval_status: deriveFallbackApprovalStatus(db, draftId, nextRevisionId),
      });
    }
  } catch {
    // Non-fatal read fallback.
  }
  return null;
}

function parseRevisionAddressList(jsonText) {
  try {
    const parsed = JSON.parse(jsonText || "[]");
    return Array.isArray(parsed) && parsed.every((item) => typeof item === "string") ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Append an immutable `mode: "new"` fallback revision after a reply draft has
 * been provably settled as `failed` / `not_sent` due to a deleted cloud reply
 * target while the original message exists in the local mailbox cache.
 *
 * Never consumes or carries over the prior approval: `mail_drafts` resets to
 * `status = 'draft'` with cleared approval columns and a new canonical
 * `content_hash`, so sending still requires fresh preview + human confirmation
 * (including protected-recipient `force` confirmation).
 */
function appendReplyUnavailableFallbackRevision({
  db,
  draftId,
  expectedRevisionId,
  actor,
  localTarget,
  replyTo,
}) {
  if (!db || typeof db.transaction !== "function") return null;
  try {
    return db.transaction(() => {
      const draftRow = db.prepare(
        `SELECT draft_id, version, current_revision_id, status, updated_at
         FROM mail_drafts WHERE draft_id = ?`,
      ).get(draftId);
      if (!draftRow
        || draftRow.status !== "failed"
        || draftRow.current_revision_id !== expectedRevisionId
        || !Number.isSafeInteger(draftRow.version)) {
        return null;
      }
      const revisionRow = db.prepare(
        `SELECT revision_id, draft_id, revision_no, to_json, cc_json, bcc_json,
                subject, html_body, mode
         FROM mail_draft_revisions
         WHERE revision_id = ? AND draft_id = ?`,
      ).get(expectedRevisionId, draftId);
      if (!revisionRow || revisionRow.mode !== "reply" || typeof revisionRow.html_body !== "string") {
        return null;
      }
      const to = parseRevisionAddressList(revisionRow.to_json);
      const cc = parseRevisionAddressList(revisionRow.cc_json);
      const bcc = parseRevisionAddressList(revisionRow.bcc_json);
      if (!to || to.length === 0 || !cc || !bcc) return null;

      const attachments = db.prepare(
        `SELECT attachment_order, resource_id, filename, media_type, size, content_hash
         FROM mail_draft_revision_attachments
         WHERE revision_id = ?
         ORDER BY attachment_order ASC`,
      ).all(expectedRevisionId);

      const nextSubject = deriveFallbackSubject(revisionRow.subject, localTarget?.subject);
      const nextRevisionId = newPublicId("dv");
      const revisionNo = draftRow.version + 1;
      const createdAt = typeof draftRow.updated_at === "string" && draftRow.updated_at
        ? draftRow.updated_at
        : new Date().toISOString();

      const descriptor = {
        schema_version: 1,
        to,
        cc,
        bcc,
        subject: nextSubject,
        html_body: revisionRow.html_body,
        mode: "new",
        reply_to_api_mid: null,
        reply_target_rfc_message_id: null,
        attachments: attachments.map((attachment) => ({
          resource_id: attachment.resource_id,
          filename: attachment.filename,
          media_type: attachment.media_type,
          size: attachment.size,
          content_hash: attachment.content_hash,
        })),
      };
      const nextContentHash = hashCanonical("mail-draft-content", 1, descriptor);

      db.prepare(
        `INSERT INTO mail_draft_revisions
         (revision_id, draft_id, revision_no, content_hash, to_json, cc_json, bcc_json,
          subject, html_body, mode, reply_to_api_mid, reply_target_rfc_message_id, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', NULL, NULL, ?, ?)`,
      ).run(
        nextRevisionId,
        draftId,
        revisionNo,
        nextContentHash,
        stableStringify(to),
        stableStringify(cc),
        stableStringify(bcc),
        nextSubject,
        revisionRow.html_body,
        actor,
        createdAt,
      );

      for (const [index, attachment] of attachments.entries()) {
        db.prepare(
          `INSERT INTO mail_draft_revision_attachments
           (revision_id, attachment_order, resource_id, filename, media_type, size, content_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          nextRevisionId,
          index,
          attachment.resource_id,
          attachment.filename,
          attachment.media_type,
          attachment.size,
          attachment.content_hash,
        );
      }

      const updated = db.prepare(
        `UPDATE mail_drafts
         SET version = ?, current_revision_id = ?, status = 'draft',
             approved_revision_id = NULL, approved_content_hash = NULL,
             approval_expires_at = NULL, approval_confirmed_at = NULL,
             updated_at = ?
         WHERE draft_id = ? AND version = ? AND current_revision_id = ? AND status = 'failed'`,
      ).run(
        revisionNo,
        nextRevisionId,
        createdAt,
        draftId,
        draftRow.version,
        expectedRevisionId,
      );
      if (Number(updated.changes) !== 1) {
        throw new Error("Draft state changed while recording reply fallback revision");
      }

      const clue = maskReplyTargetMid(replyTo);
      const eventPayload = sanitizeFallbackEventPayload({
        previous_revision_id: expectedRevisionId,
        revision_id: nextRevisionId,
        revision_no: revisionNo,
        content_hash: nextContentHash,
        fallback_applied: true,
        fallback_reason: REPLY_TARGET_FALLBACK_REASON,
        previous_mode: "reply",
        next_mode: "new",
        approval_status: "reconfirmation_required",
        ...(clue ? { reply_target_clue: clue } : {}),
      });
      db.prepare(
        `INSERT INTO mail_draft_events
         (event_id, draft_id, revision_id, event_type, payload_hash, payload_json, actor, created_at)
         VALUES (?, ?, ?, 'revised', ?, ?, ?, ?)`,
      ).run(
        newPublicId("de"),
        draftId,
        nextRevisionId,
        hashCanonical("mail-draft-event", 1, eventPayload),
        stableStringify(eventPayload),
        actor,
        createdAt,
      );

      return publicFallback({
        applied: true,
        reason: REPLY_TARGET_FALLBACK_REASON,
        previous_mode: "reply",
        next_mode: "new",
        previous_revision_id: expectedRevisionId,
        revision_id: nextRevisionId,
        revision_no: revisionNo,
        approval_status: "reconfirmation_required",
      });
    })();
  } catch {
    return null;
  }
}

/**
 * Guarantee that a detail can actually be stored.
 *
 * `deliveryMessage` already produces a persistable string, and
 * `materializationDetail` is assembled from filtered reason codes and
 * integers. This is the boundary guard for both: a durable delivery outcome is
 * the fact the recovery path depends on, and it must not be lost because a
 * cosmetic detail string was unpersistable. Sanitising is lossy only for
 * control characters, which carry no information for whoever reads the draft
 * events.
 */
function persistableDetail(value, maxLength = MAX_ERROR_DETAIL) {
  if (typeof value !== "string") return null;
  const cleaned = stripUnpersistableCharacters(value)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
  return cleaned === "" ? null : cleaned;
}

function publicVerification(verification, verified) {
  return {
    ok: Boolean(verified),
    attempts: Number.isSafeInteger(verification?.attempts) && verification.attempts >= 0
      ? verification.attempts
      : 0,
    failures: safeFailureCodes(verification?.failures),
  };
}

function publicAttachmentMaterialization(value) {
  const materialization = value && typeof value === "object" ? value : {};
  const nonNegative = field => Number.isSafeInteger(materialization[field]) && materialization[field] >= 0
    ? materialization[field]
    : 0;
  return {
    status: materialization.status === "ready" ? "ready" : "pending",
    total: nonNegative("total"),
    materialized: nonNegative("materialized"),
    pending_count: Array.isArray(materialization.pending) ? materialization.pending.length : 0,
    error_count: Array.isArray(materialization.errors) ? materialization.errors.length : 0,
    reasons: Array.isArray(materialization.reason_codes) ? materialization.reason_codes.slice(0, 12) : [],
  };
}

function readyMaterialization() {
  return {
    status: "ready",
    total: 0,
    materialized: 0,
    pending: [],
    errors: [],
  };
}

function pendingMaterialization(total) {
  return {
    status: "pending",
    total,
    materialized: 0,
    pending: Array.from({ length: total }, () => ({})),
    errors: [],
  };
}

// The persisted event is the only evidence that outlives the command response,
// so an unverified send must record *why* it was unverified. Reason codes and
// counters are safe to persist: they carry no attachment names, paths, or
// message content. See ISS-048 C5/C11.
const MATERIALIZATION_REASON_PATTERN = /^[A-Z][A-Z0-9_]{0,40}$/;

function materializationDetail(materialization) {
  if (!materialization || typeof materialization !== "object") return null;
  const reasons = Array.isArray(materialization.reason_codes)
    ? materialization.reason_codes
      .filter((code) => typeof code === "string" && MATERIALIZATION_REASON_PATTERN.test(code))
      .slice(0, 12)
    : [];
  const errors = Array.isArray(materialization.errors) ? materialization.errors.length : 0;
  // A materialization that was never attempted (no reasons, no errors) says
  // nothing about attachments; only a real attempt failure is worth persisting.
  if (reasons.length === 0 && errors === 0) return null;
  const count = (field) => (Number.isSafeInteger(materialization[field]) && materialization[field] >= 0
    ? materialization[field]
    : 0);
  const pending = Array.isArray(materialization.pending) ? materialization.pending.length : 0;
  const summary = `attachment materialization incomplete: total=${count("total")} materialized=${count("materialized")} pending=${pending} errors=${errors}`;
  return (reasons.length === 0 ? summary : `${summary} reasons=${reasons.join(",")}`).slice(0, 400);
}

function hasCompleteUploadManifest(uploadedAttachments, count) {
  if (count === 0) return true;
  if (!Array.isArray(uploadedAttachments) || uploadedAttachments.length !== count) return false;
  const seen = new Set();
  for (const attachment of uploadedAttachments) {
    if (!attachment || !Number.isSafeInteger(attachment.sourceIndex)
      || attachment.sourceIndex < 0 || attachment.sourceIndex >= count) return false;
    seen.add(attachment.sourceIndex);
  }
  return seen.size === count;
}

function claimRequest(claim) {
  const request = claim?.send_request;
  if (!request || typeof request !== "object" || Array.isArray(request)
    || !Array.isArray(request.to) || !Array.isArray(request.cc) || !Array.isArray(request.bcc)
    || typeof request.subject !== "string" || typeof request.html !== "string"
    || !Array.isArray(request.attachments)) {
    throw deliveryError("DRAFT_DELIVERY_CLAIM_INVALID", "Mail draft claim is invalid", 409);
  }
  return request;
}

function replyTargetFor({ db, claim, request }) {
  const replyTo = request.replyTo;
  if (replyTo === undefined) return { replyTo: null, expectedMessageId: null };
  if (typeof replyTo !== "string" || replyTo.trim() === "") {
    throw deliveryError("DRAFT_DELIVERY_REPLY_TARGET_INVALID", "Mail draft reply target is invalid", 409);
  }
  const revision = db.prepare(`SELECT revision_id, reply_target_rfc_message_id
    FROM mail_draft_revisions WHERE revision_id = ?`).get(claim.revision_id);
  if (!revision || revision.revision_id !== claim.revision_id) {
    throw deliveryError("DRAFT_DELIVERY_CLAIM_INVALID", "Mail draft claim is invalid", 409);
  }
  return {
    replyTo: replyTo.trim(),
    expectedMessageId: typeof revision.reply_target_rfc_message_id === "string"
      ? revision.reply_target_rfc_message_id
      : null,
  };
}

function resultFor(outcome, { revisionId, verification, attachmentMaterialization, verified, serverAccepted = false, replyTarget = null }) {
  return {
    draft_id: outcome.draft_id,
    revision_id: revisionId,
    status: outcome.status,
    server_accepted: Boolean(serverAccepted),
    sent_api_mid: safeIdentifier(outcome.sent_api_mid),
    sent_rfc_message_id: safeIdentifier(outcome.sent_rfc_message_id),
    last_error_code: typeof outcome.last_error_code === "string" && SAFE_FAILURE.test(outcome.last_error_code)
      ? outcome.last_error_code
      : null,
    error_detail: typeof outcome.error_detail === "string" ? outcome.error_detail.slice(0, 2000) : null,
    recoverable: Boolean(outcome.recoverable),
    retry_hint: typeof outcome.retry_hint === "string" ? outcome.retry_hint.slice(0, 500) : null,
    // Delivery evidence is complete, but Coremail's own conversation index had
    // not listed the sent message yet when the send was settled.  Reported so
    // a later read-only check can confirm the thread; never a send failure.
    thread_index_pending: verification?.threadIndexPending === true,
    verification: publicVerification(verification, verified),
    attachment_materialization: publicAttachmentMaterialization(attachmentMaterialization),
    reply_target: publicReplyTarget(replyTarget),
  };
}

/**
 * The answered inbound row and its still-open work, if any.
 *
 * A reply settles the source mail's read/triage state but never its actions.
 * Reporting the leftover pending count here is what keeps "replied" from
 * hiding "not done": the caller sees the exact source email id and how many
 * of its actions still need an explicit done/skip decision.
 */
function publicReplyTarget(replyTarget) {
  if (!replyTarget || typeof replyTarget !== "object" || replyTarget.emailId === null || replyTarget.emailId === undefined) return null;
  const emailId = Number(replyTarget.emailId);
  if (!Number.isSafeInteger(emailId) || emailId < 1) return null;
  const relatedPendingCount = Number(replyTarget.relatedPendingCount || 0);
  return {
    email_id: emailId,
    related_pending_count: Number.isSafeInteger(relatedPendingCount) && relatedPendingCount >= 0 ? relatedPendingCount : 0,
    ambiguous: replyTarget.ambiguous === true,
  };
}

/**
 * Advisory warnings for a settled delivery result.
 *
 * A send is verified by the server acceptance plus the readback of its body,
 * headers and attachments.  Coremail's conversation index is a lagging cache
 * (observed to trail a real forward by more than 40 minutes on 2026-09-16), so
 * an unconfirmed index entry is surfaced as a warning that never degrades the
 * status or invites a resend.
 */
export function deliveryWarningsFor(result = {}, threadIndexWarning) {
  if (result?.status !== "sent") return [];
  return threadIndexWarning(result?.thread_index_pending === true);
}

function unpersistedAcceptedResult({
  draftId,
  revisionId,
  sentApiMid,
  sentRfcMessageId,
  verification,
  attachmentMaterialization,
}) {
  return {
    draft_id: draftId,
    revision_id: revisionId,
    status: "sent_unverified",
    server_accepted: true,
    sent_api_mid: safeIdentifier(sentApiMid),
    sent_rfc_message_id: safeIdentifier(sentRfcMessageId),
    last_error_code: "DRAFT_DELIVERY_OUTCOME_PERSIST_FAILED",
    verification: publicVerification(verification, false),
    attachment_materialization: publicAttachmentMaterialization(attachmentMaterialization),
  };
}

function outcomeIdentifiers(verification, sendResult) {
  return {
    sentApiMid: safeIdentifier(
      verification?.message?.mid
      || verification?.sentServerMid
      || verification?.sentMid
      || sendResult?.mid,
    ),
    sentRfcMessageId: safeIdentifier(verification?.message?.messageId || sendResult?.messageId),
  };
}

/**
 * Execute exactly one confirmed, immutable mail-draft delivery. A Coremail
 * acceptance is never retried here: any subsequent verification/persistence
 * failure settles the draft as sent_unverified.
 */
export function createMailDraftDeliveryUseCase({
  db,
  approvalService,
  objectStore,
  grantsService = null,
  attemptsService = null,
  // Injected collaborators (adapters). The legacy facade wires them.
  sessionFactory,
  verifyAndPersist,
  stageAttachments,
  cleanupStage,
  finalizeAttachments,
  composeVerifiedStatus,
  normalizeSentIdentity,
  threadIndexWarning,
  assertNoBlockingDelivery,
  deliveryResultForStage,
  replySubjectDrift,
  SUBJECT_BREAKS_THREAD,
  SUBJECT_BREAKS_THREAD_REFUSED,
} = {}) {
  if (!db || typeof db.prepare !== "function") throw new TypeError("Mail draft delivery service requires db");
  if (!approvalService || typeof approvalService.confirm !== "function"
    || typeof approvalService.claimForSend !== "function" || typeof approvalService.recordOutcome !== "function") {
    throw new TypeError("Mail draft delivery service requires approval service");
  }
  for (const [name, value] of Object.entries({
    sessionFactory,
    verifyAndPersist,
    stageAttachments,
    cleanupStage,
    finalizeAttachments,
    composeVerifiedStatus,
    normalizeSentIdentity,
    threadIndexWarning,
    assertNoBlockingDelivery,
    deliveryResultForStage,
    replySubjectDrift,
  })) {
    if (typeof value !== "function") {
      throw new TypeError(`MailDraftDeliveryUseCase requires the ${name} collaborator`);
    }
  }
  if (typeof SUBJECT_BREAKS_THREAD !== "string" || typeof SUBJECT_BREAKS_THREAD_REFUSED !== "string") {
    throw new TypeError("MailDraftDeliveryUseCase requires the thread-subject advisory codes");
  }

  function settle({ draftId, actor, revisionId, status, sentApiMid = null, sentRfcMessageId = null, errorCode = null, errorDetail = null, recoverable = false, retryHint = null, verification = null, attachmentMaterialization = null, verified = false, serverAccepted = false, replyTarget = null }) {
    let outcome;
    try {
      outcome = approvalService.recordOutcome({
        draft_id: draftId,
        actor,
        status,
        sent_api_mid: sentApiMid || undefined,
        sent_rfc_message_id: sentRfcMessageId || undefined,
        error_code: errorCode || undefined,
        verification_failures: Array.isArray(verification?.failures) && verification.failures.length > 0
          ? verification.failures
          : undefined,
        // Both fields are persisted through `safeText`, so both are made
        // persistable here rather than trusted: an unpersistable detail must
        // never be what strands a delivery in `sending`.
        error_detail: persistableDetail(errorDetail)
          ?? persistableDetail(materializationDetail(attachmentMaterialization))
          ?? undefined,
        recoverable: recoverable === true,
        retry_hint: persistableDetail(retryHint, MAX_RETRY_HINT) ?? undefined,
      });
    } catch (error) {
      if (serverAccepted) {
        return unpersistedAcceptedResult({
          draftId,
          revisionId,
          sentApiMid,
          sentRfcMessageId,
          verification,
          attachmentMaterialization,
        });
      }
      // The outcome really was not recorded, so the top-level code stays
      // accurate. Two things were still wrong with the previous message.
      //
      // The cause was reachable only through `error.cause`, which every
      // envelope on the way out drops, so a reader saw "could not be
      // persisted" and learned nothing about which refusal actually happened.
      //
      // And it said nothing about where the draft now is. The claim already
      // moved it to `sending`, and this write is the one that would have
      // settled it — so it is stuck in a state where `draft cancel` refuses
      // it and re-running the same call cannot fix a state-write refusal.
      // Stating that is what stops a reader from waiting on a send that is
      // not in progress, or re-sending on the assumption that nothing went
      // out.
      throw deliveryError(
        "DRAFT_DELIVERY_OUTCOME_PERSIST_FAILED",
        "Delivery outcome could not be recorded; the draft is left in \"sending\" "
        + "and must be reconciled, not resent",
        500,
        error,
      );
    }
    return resultFor(outcome, { revisionId, verification, attachmentMaterialization, verified, serverAccepted, replyTarget });
  }

  async function confirmAndSend(input = {}) {
    assertInputObject(input);
    const confirmation = {
      draft_id: input.draft_id,
      actor: input.actor,
      ...(typeof input.approval_handle === "string"
        ? { approval_handle: input.approval_handle }
        : { approval_token: input.approval_token }),
    };
    if (input.force !== undefined) confirmation.force = input.force;

    // Approval and atomic claiming happen before any session, attachment, or
    // remote work. Their errors remain actionable to the caller.
    approvalService.confirm(confirmation);
    let claim;
    try {
      claim = approvalService.claimForSend({ draft_id: input.draft_id, actor: input.actor });
    } catch (error) {
      throw deliveryError("DRAFT_DELIVERY_CLAIM_FAILED", "Mail draft could not be claimed for delivery", 409, error);
    }

    return deliverClaimedDraft(claim, input.actor, { onStage: input.onStage });
  }

  /**
   * Everything that happens after a draft is irreversibly claimed.
   *
   * The credential and persisted-approval callers differ only in how they
   * obtain the claim. What happens after the claim — session, reply
   * target, attachment staging, the remote call, verification, persistence —
   * must not have a second copy, because the crash windows around a send are
   * exactly where a divergence turns into a duplicate delivery.
   *
   * `onStage` is how a caller holding a durable delivery record learns which
   * step was entered. It is called before the first call that could have a
   * remote side effect, and again once the server has accepted the message.
   */
  async function deliverClaimedDraft(claim, actor, { onStage = null, settleBeforeRemote = null } = {}) {
    const draftId = claim.draft_id;
    // Whether any call that could have reached the server has been made. Every
    // early exit below happens while this is still false, and each of them has
    // positive evidence that nothing was sent — which is exactly the evidence
    // `not_sent` records and `unknown` refuses to claim.
    let remoteStarted = false;
    const markStage = async (name, payload) => {
      await onStage?.(name, payload);
      if (name === "remote_started") remoteStarted = true;
    };
    const finish = (outcome) => !remoteStarted && settleBeforeRemote
      ? settleBeforeRemote(outcome)
      : settle(outcome);
    const revisionId = typeof claim?.revision_id === "string" ? claim.revision_id : null;
    let request;
    try {
      request = claimRequest(claim);
    } catch (error) {
      return finish({
        draftId,
        actor: actor,
        revisionId,
        status: "failed",
        errorCode: "DRAFT_DELIVERY_CLAIM_INVALID",
        attachmentMaterialization: pendingMaterialization(0),
      });
    }
    let stage = null;
    let sendResult = null;
    let verification = null;
    let attachmentMaterialization = null;

    const settleReplyTargetUnavailable = ({ replyTo: targetMid, causeError = null }) => {
      if (isTransientReplyTargetReadFailure(causeError)) {
        const classified = classifyDeliveryFailure(causeError);
        return finish({
          draftId,
          actor: actor,
          revisionId,
          status: "failed",
          errorCode: "DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE",
          errorDetail: deliveryMessage(causeError),
          recoverable: true,
          retryHint: classified.retryHint,
          attachmentMaterialization: pendingMaterialization(request.attachments.length),
        });
      }
      const revisionRow = revisionId
        ? db.prepare("SELECT mode FROM mail_draft_revisions WHERE revision_id = ? AND draft_id = ?").get(revisionId, draftId)
        : null;
      const localTarget = !remoteStarted && revisionRow?.mode === "reply"
        ? lookupLocalReplyTarget(db, targetMid)
        : null;
      const canFallback = Boolean(!remoteStarted && revisionRow?.mode === "reply" && localTarget);
      const settled = finish({
        draftId,
        actor: actor,
        revisionId,
        status: "failed",
        errorCode: "DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE",
        ...(causeError ? { errorDetail: deliveryMessage(causeError) } : {}),
        recoverable: false,
        ...(canFallback ? { retryHint: REPLY_TARGET_FALLBACK_RETRY_HINT } : {}),
        attachmentMaterialization: pendingMaterialization(request.attachments.length),
      });
      if (!canFallback || settled.server_accepted) return settled;
      const fallback = appendReplyUnavailableFallbackRevision({
        db,
        draftId,
        expectedRevisionId: revisionId,
        actor,
        localTarget,
        replyTo: targetMid,
      });
      return fallback ? { ...settled, fallback } : settled;
    };

    try {
      let session;
      try {
        session = await sessionFactory();
        if (!session || typeof session.init !== "function" || typeof session.sendMail !== "function") {
          throw new Error("invalid session");
        }
        await session.init();
      } catch (error) {
        const classified = classifyDeliveryFailure(error);
        return finish({
          draftId,
          actor: actor,
          revisionId,
          status: "failed",
          errorCode: "DRAFT_DELIVERY_PREPARE_FAILED",
          errorDetail: deliveryMessage(error),
          recoverable: classified.recoverable,
          retryHint: classified.retryHint,
          attachmentMaterialization: pendingMaterialization(request.attachments.length),
        });
      }

      let replyTo = null;
      let targetMessage;
      try {
        const target = replyTargetFor({ db, claim, request });
        replyTo = target.replyTo;
        if (replyTo !== null) {
          targetMessage = await session.readMessage(replyTo, { includeEmlFallback: false });
          if (!targetMessage?.messageId) {
            return settleReplyTargetUnavailable({ replyTo });
          }
          if (target.expectedMessageId !== null && targetMessage.messageId !== target.expectedMessageId) {
            return finish({
              draftId,
              actor: actor,
              revisionId,
              status: "failed",
              errorCode: "DRAFT_DELIVERY_REPLY_TARGET_CHANGED",
              attachmentMaterialization: pendingMaterialization(request.attachments.length),
            });
          }
        }
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === "DRAFT_DELIVERY_REPLY_TARGET_INVALID") {
          return finish({
            draftId,
            actor: actor,
            revisionId,
            status: "failed",
            errorCode: "DRAFT_DELIVERY_REPLY_TARGET_INVALID",
            attachmentMaterialization: pendingMaterialization(request.attachments.length),
          });
        }
        return settleReplyTargetUnavailable({ replyTo, causeError: error });
      }

      // Refuse the irreversible step when the stored revision would leave the
      // target's conversation: drafts written before the creation-time refusal,
      // or by another surface, can still reach delivery with a retyped subject.
      // Thrown (not settled) so the actionable code survives and the draft stays
      // sendable once its subject is fixed.  See ISS-048 C17.
      const storedRevision = db.prepare(`SELECT subject, mode FROM mail_draft_revisions
        WHERE revision_id = ?`).get(revisionId);
      if (replySubjectDrift({
        db,
        mode: storedRevision?.mode,
        subject: storedRevision?.subject,
        replyTo,
        targetSubject: targetMessage?.subject,
      })) {
        throw deliveryError(SUBJECT_BREAKS_THREAD, SUBJECT_BREAKS_THREAD_REFUSED, 409);
      }

      try {
        if (request.attachments.length > 0) {
          stage = await stageAttachments({ db, attachments: request.attachments, objectStore });
        }
      } catch (error) {
        return finish({
          draftId,
          actor: actor,
          revisionId,
          status: "failed",
          errorCode: "DRAFT_DELIVERY_ATTACHMENT_STAGE_FAILED",
          attachmentMaterialization: pendingMaterialization(request.attachments.length),
        });
      }

      const sendOptions = {
        to: request.to,
        cc: request.cc,
        bcc: request.bcc,
        subject: request.subject,
        html: request.html,
        attachments: stage?.attachments || [],
      };
      if (replyTo !== null) sendOptions.replyTo = replyTo;
      // Recorded before the call, not after it. `sendMail` is a composite
      // remote flow — it can create a server-side draft and upload
      // attachments before the final submit — so a crash inside it leaves no
      // evidence at all unless the intent was written down first. Writing it
      // afterwards would report `prepared` for a send that may have happened.
      await markStage("remote_started", { sendOptions });
      try {
        sendResult = await session.sendMail(sendOptions);
      } catch (error) {
        const classified = classifyDeliveryFailure(error);
        // The call threw, so acceptance is unproven. `unknown`, not
        // `not_sent`: the transport may have delivered before the failure
        // surfaced, and guessing "not sent" is what invites a duplicate.
        await markStage("unknown", { error: classified });
        return settle({
          draftId,
          actor: actor,
          revisionId,
          status: "failed",
          errorCode: "DRAFT_DELIVERY_SEND_FAILED",
          errorDetail: deliveryMessage(error),
          recoverable: classified.recoverable,
          retryHint: classified.retryHint,
          attachmentMaterialization: pendingMaterialization(request.attachments.length),
        });
      }
      await markStage("accepted", { sendResult });

      let finalOutcome;
      try {
        verification = await verifyAndPersist({
          db,
          persistOnUnverified: true,
          session,
          sendResult,
          userHtml: request.html,
          replyTo,
          targetMessage,
          markReplyTarget: request.mode === "reply" || request.mode === "threaded-forward",
        });

        if (request.attachments.length === 0) {
          attachmentMaterialization = readyMaterialization();
        } else if (!verification?.message || !Number.isSafeInteger(verification?.persistence?.emailId)
          || !hasCompleteUploadManifest(sendResult?.uploadedAttachments, request.attachments.length)) {
          attachmentMaterialization = pendingMaterialization(request.attachments.length);
        } else {
          attachmentMaterialization = await finalizeAttachments({
            db,
            session,
            emailId: verification.persistence.emailId,
            apiMid: verification.message.mid || sendResult?.mid,
            messageId: verification.message.messageId,
            attachments: Array.isArray(verification.message.attachments) ? verification.message.attachments : [],
            sources: stage?.manifest || [],
            uploadedAttachments: sendResult.uploadedAttachments,
          });
        }

        const composed = composeVerifiedStatus({ verification, attachmentMaterialization });
        const identifiers = outcomeIdentifiers(verification, sendResult);
        const verified = composed.ok && identifiers.sentApiMid !== null && identifiers.sentRfcMessageId !== null;
        const errorCode = verified
          ? null
          : attachmentMaterialization?.status !== "ready"
            ? "DRAFT_DELIVERY_ATTACHMENTS_UNVERIFIED"
            : identifiers.sentApiMid === null || identifiers.sentRfcMessageId === null
              ? "DRAFT_DELIVERY_VERIFY_IDENTITY_MISSING"
              : "DRAFT_DELIVERY_VERIFY_FAILED";
        finalOutcome = {
          draftId,
          actor: actor,
          revisionId,
          status: verified ? "sent" : "sent_unverified",
          sentApiMid: identifiers.sentApiMid,
          sentRfcMessageId: identifiers.sentRfcMessageId,
          errorCode,
          verification,
          attachmentMaterialization,
          verified,
          replyTarget: verification?.persistence?.replyTarget ?? null,
        };
      } catch (error) {
        const identifiers = outcomeIdentifiers(verification, sendResult);
        finalOutcome = {
          draftId,
          actor: actor,
          revisionId,
          status: "sent_unverified",
          sentApiMid: identifiers.sentApiMid,
          sentRfcMessageId: identifiers.sentRfcMessageId,
          errorCode: "DRAFT_DELIVERY_VERIFY_FAILED",
          verification,
          attachmentMaterialization: attachmentMaterialization || pendingMaterialization(request.attachments.length),
          replyTarget: verification?.persistence?.replyTarget ?? null,
        };
      }
      return settle({ ...finalOutcome, serverAccepted: true });
    } finally {
      // A staged copy is only a transient send input. Its cleanup never changes
      // a server-accepted result and must never cause another send attempt.
      if (stage?.stageDir) {
        try {
          cleanupStage(stage.stageDir);
        } catch {
          // Best effort only; result persistence above remains authoritative.
        }
      }
    }
  }

  /**
   * The Agent send path: a persisted human approval instead of a credential.
   *
   * The ordering below is the whole point. Approval consumption, the draft
   * claim, and the `prepared` attempt record commit in one transaction, so
   * there is no window in which an approval is spent but nothing was claimed,
   * or a draft is claimed with no record of what authorised it. Everything
   * after that commit is `deliverClaimedDraft`, shared with the credential
   * path — a second send implementation is how a product ends up delivering
   * twice.
   *
   * `request_id` is checked first and checked outside the transaction as well:
   * a replay must return the original delivery rather than a second attempt at
   * the same send.
   */
  async function sendAuthorizedDraft(input = {}) {
    assertAuthorizedInputObject(input);
    if (!grantsService || !attemptsService) {
      throw deliveryError(
        "DRAFT_DELIVERY_AUTHORIZATION_UNAVAILABLE",
        "Persisted draft authorization is not available",
        503,
      );
    }
    const requestId = input.request_id;
    const replayFor = (replay) => {
      if (replay.draft_id !== input.draft_id) {
        throw deliveryError(
          "DRAFT_DELIVERY_REQUEST_CONFLICT",
          "Delivery request ID was used for a different draft",
          409,
        );
      }
      // A replay must describe the attempt the request already bound, not the
      // caller's current idea of it. Silently re-binding the request to a
      // different approval or actor would let a second, unrelated delivery
      // inherit the first one's "already sent" receipt.
      if (replay.actor !== input.actor) {
        throw deliveryError(
          "DRAFT_DELIVERY_REQUEST_CONFLICT",
          "Delivery request ID was used by a different actor",
          409,
        );
      }
      if (replay.approval_request_id !== input.approval_request_id) {
        throw deliveryError(
          "DRAFT_DELIVERY_REQUEST_CONFLICT",
          "Delivery request ID was used for a different approval request",
          409,
        );
      }
      if (input.expected_revision_id !== undefined
        && replay.revision_id !== input.expected_revision_id) {
        throw deliveryError(
          "DRAFT_DELIVERY_REQUEST_CONFLICT",
          "Delivery request ID was used for a different revision",
          409,
        );
      }
      return { ...replayResult(requestId, replay), delivery: replay, replayed: true };
    };
    const replay = attemptsService.findByRequestId(requestId);
    if (replay) return replayFor(replay);

    const ownerId = newPublicId("req");
    const claim = db.transaction(() => {
      const existing = attemptsService.findByRequestId(requestId);
      if (existing) return { replay: existing };
      assertNoBlockingDelivery(db, input.draft_id);
      const approval = grantsService.getRequest(input.approval_request_id);
      if (approval.draft_id !== input.draft_id) {
        throw deliveryError(
          "DRAFT_DELIVERY_APPROVAL_MISMATCH",
          "Approval request does not belong to this draft",
          409,
        );
      }
      if (approval.requested_actor !== input.actor) {
        // Holding the request ID is a locator, not a grant. Without this the
        // ID would be a bearer token anyone who saw it could replay.
        throw deliveryError(
          "DRAFT_DELIVERY_APPROVAL_ACTOR_MISMATCH",
          "Approval request was not issued for this sender",
          409,
        );
      }
      if (input.expected_revision_id !== undefined
        && approval.revision_id !== input.expected_revision_id) {
        throw deliveryError(
          "DRAFT_DELIVERY_REVISION_MISMATCH",
          "Approval request is for a different draft revision",
          409,
        );
      }
      // Checked before the claim, not after. `claimForSend` requires a
      // confirmed draft, so an unapproved request would fail there with a
      // state error that says nothing about the actual problem — and the
      // caller would have no way to tell "you need approval" from "this draft
      // is busy".
      if (approval.status !== "approved") {
        throw deliveryError(
          approval.status === "expired"
            ? "DRAFT_DELIVERY_APPROVAL_EXPIRED"
            : "DRAFT_DELIVERY_APPROVAL_REQUIRED",
          approval.status === "expired"
            ? "The human approval for this draft has expired; ask for a new one"
            : "A human must approve this draft in the Zy-Mail UI before it can be sent",
          409,
        );
      }

      const claimed = approvalService.claimForSend({
        draft_id: input.draft_id,
        actor: input.actor,
      }, { approvalRequestId: approval.approval_request_id, approvedAt: approval.approved_at });
      // Minted before the consume so the approval row can point at the exact
      // delivery that spent it; the surrounding transaction is what makes the
      // two writes atomic, not the order.
      const attempt = attemptsService.beginAttempt({
        request_id: requestId,
        draft_id: input.draft_id,
        revision_id: claimed.revision_id,
        approval_request_id: input.approval_request_id,
        content_hash: claimed.content_hash,
        actor: input.actor,
        owner_id: ownerId,
      });
      try {
        grantsService.consumeForDelivery({
          request_id: input.approval_request_id,
          draft_id: input.draft_id,
          revision_id: claimed.revision_id,
          content_hash: claimed.content_hash,
          delivery_id: attempt.delivery_id,
        });
      } catch (error) {
        if (error?.code === "APPROVAL_NOT_GRANTED") {
          throw deliveryError(
            "DRAFT_DELIVERY_APPROVAL_REQUIRED",
            "A human must approve this draft in the Zy-Mail UI before it can be sent",
            409,
            error,
          );
        }
        throw error;
      }
      return { claim: claimed, attempt, policyFingerprint: approval.policy_fingerprint };
    })();

    if (claim.replay) return replayFor(claim.replay);
    const deliveryId = claim.attempt.delivery_id;
    const lease = { delivery_id: deliveryId, owner_id: ownerId };
    const stopHeartbeat = attemptsService.startPreparedHeartbeat(lease);
    const onStage = (stage, payload = {}) => {
      if (stage === "remote_started") {
        const current = approvalService.currentPolicyBinding(input.draft_id);
        if (current.policy_fingerprint !== claim.policyFingerprint) {
          throw deliveryError("APPROVAL_POLICY_CHANGED", "Approval no longer matches the current recipient policy", 409);
        }
      }
      const write = {
        delivery_id: deliveryId,
        owner_id: ownerId,
        stage,
      };
      if (stage === "accepted" || stage === "verified") {
        write.server_api_mid = safeIdentifier(normalizeSentIdentity(payload.sendResult).readMid);
        write.server_rfc_message_id = safeIdentifier(payload.sendResult?.messageId);
      }
      if (stage === "unknown") {
        write.safe_error_code = "DRAFT_DELIVERY_SEND_FAILED";
      }
      attemptsService.advance(write);
      if (stage === "remote_started") stopHeartbeat();
    };

    const settleBeforeRemote = (outcome) => db.transaction(() => {
      attemptsService.markNotSent({ ...lease, safe_error_code: outcome.errorCode });
      return settle(outcome);
    })();
    let result;
    try {
      result = await deliverClaimedDraft(claim.claim, input.actor, { onStage, settleBeforeRemote });
    } catch (error) {
      // Policy and thread checks can throw before the remote-write fence. Close
      // the original attempt with its error while it still owns the claim.
      // A concurrent recovery may already have fenced it and released the draft.
      if (error?.code !== "DRAFT_DELIVERY_OUTCOME_PERSIST_FAILED"
        && attemptsService.getAttempt(deliveryId).stage === "prepared") {
        settleBeforeRemote({
          draftId: input.draft_id,
          actor: input.actor,
          revisionId: claim.claim.revision_id,
          status: "failed",
          errorCode: error?.code ?? "DRAFT_DELIVERY_PREPARE_FAILED",
          attachmentMaterialization: pendingMaterialization(0),
        });
      }
      throw error;
    } finally {
      stopHeartbeat();
    }

    const finalStage = result.status === "sent"
      ? "verified"
      : result.server_accepted
        ? "accepted"
        : "unknown";
    const current = attemptsService.getAttempt(deliveryId);
    if (current.stage === "verified") {
      // Reconciliation may finish while the original sender waits for
      // readback. Report the already-committed outcome without downgrading it.
      return {
        ...result,
        status: "sent",
        verified: true,
        sent_api_mid: current.server_api_mid,
        sent_rfc_message_id: current.server_rfc_message_id,
        last_error_code: null,
        error_detail: null,
        verification: current.verification,
        delivery: current,
      };
    }
    if (current.stage === "not_sent" || current.stage === "unknown") {
      // The stage hooks already reached a terminal, evidence-backed answer
      // during delivery. Overwriting it here would either be a no-op or, for
      // `not_sent`, an illegal transition that would erase the distinction
      // between "provably never sent" and "maybe sent".
      return { ...result, delivery: current };
    }
    const attempt = attemptsService.advance({
      delivery_id: deliveryId,
      owner_id: ownerId,
      stage: finalStage,
      server_api_mid: result.sent_api_mid ?? null,
      server_rfc_message_id: result.sent_rfc_message_id ?? null,
      safe_error_code: result.last_error_code,
      verification: {
        ...result.verification,
        attachment_materialization: result.attachment_materialization,
      },
    });
    return { ...result, delivery: attempt };
  }

  function replayResult(requestId, knownAttempt = null) {
    const attempt = knownAttempt ?? attemptsService.findByRequestId(requestId);
    const base = deliveryResultForStage(attempt?.stage ?? null, {
      delivery_id: attempt?.delivery_id ?? null,
      request_id: attempt?.request_id ?? requestId,
      draft_id: attempt?.draft_id ?? null,
      revision_id: attempt?.revision_id ?? null,
      replayed: true,
      safe_error_code: attempt?.safe_error_code ?? null,
      // The durable record already holds the verification the original send
      // produced. Dropping it here made a retry answer "yes, that one went
      // out" with no evidence, and the only way to get the evidence back was
      // for the agent to spend another round trip reading the same record it
      // had just been handed.
      verification: attempt?.verification ?? null,
    });
    if (attempt?.stage === "not_sent"
      && attempt?.safe_error_code === REPLY_TARGET_FALLBACK_REASON
      && attempt?.draft_id
      && attempt?.revision_id) {
      const fallback = lookupPersistedFallback(db, attempt.draft_id, attempt.revision_id);
      if (fallback) {
        return {
          ...base,
          retry_hint: REPLY_TARGET_FALLBACK_RETRY_HINT,
          fallback,
        };
      }
    }
    return base;
  }

  return Object.freeze({
    confirmAndSend,
    sendAuthorizedDraft,
    // Reconciliation needs the same session implementation the send used, so
    // it reads through the same auth and refresh rules. Exposed as a factory
    // rather than a session: a session is stateful and long-lived, and a
    // reconcile that reused the send's session would inherit its cookies.
    sessionFactory,
  });
}
