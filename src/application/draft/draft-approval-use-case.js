import { hashCanonical, stableStringify } from "../../domain/canonical.js";
import { WorkspaceError } from "../../domain/errors.js";
import { isPublicId, assertPublicId, newPublicId } from "../../domain/ids.js";
import {
  TOKEN_PATTERN as APPROVAL_TOKEN_PATTERN,
  HANDLE_PATTERN as APPROVAL_HANDLE_PATTERN,
} from "../../domain/approval-patterns.js";
import {
  approvalTimestampMs,
  assertApprovalBinding,
  assertClaimableState,
  assertConfirmableState,
  assertOutcomeState,
  assertPreviewableState,
} from "../../domain/draft/approval-state-machine.js";
import { draftPolicyFingerprint } from "../../domain/draft/policy-binding.js";

/**
 * Draft approval use case (application layer).
 *
 * The persisted approval state machine is driven here; the pure transition
 * rules live in `src/domain/draft/approval-state-machine.js` and the policy
 * fingerprint in `src/domain/draft/policy-binding.js`. Every collaborator that
 * touches storage, credentials, policy files or the mailbox is injected by the
 * legacy facade `src/services/mail-draft-approval.js` (or another composition
 * root), so this module imports only domain code and pure Node built-ins.
 */

const MAX_ACTOR_LENGTH = 128;
const MAX_IDENTIFIER_LENGTH = 998;
const MAX_ERROR_CODE_LENGTH = 128;
const MAX_ERROR_DETAIL = 2000;
const MAX_RETRY_HINT = 500;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TTL_MS = 10 * 60 * 1000;
const MAX_FILENAME_LENGTH = 255;
const MAX_MEDIA_TYPE_LENGTH = 255;
const CONTENT_HASH_PATTERN = /^sha256:[a-f0-9]{64}$/u;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;
const PATH_CHARACTER_PATTERN = /[\\/]/u;
const MODES = new Set(["new", "reply", "threaded-forward"]);
const PREVIEWABLE_STATUSES = new Set(["draft", "failed"]);
const TERMINAL_STATUSES = new Set(["sent", "sent_unverified", "cancelled"]);
const APPROVAL_ERROR_CODES = new Set([
  "APPROVAL_TOKEN_INVALID",
  "APPROVAL_TOKEN_EXPIRED",
  "APPROVAL_CONTENT_MISMATCH",
  "APPROVAL_FORCE_REQUIRED",
  "APPROVAL_STORE_INVALID",
  "APPROVAL_STORE_WRITE_FAILED",
  "APPROVAL_STORE_BUSY",
  "APPROVAL_STORE_LOCK_FAILED",
  "INPUT_INVALID",
]);

function approvalError(code, message, status = 400, retryable = false, details = undefined, cause = undefined) {
  return new WorkspaceError(code, message, { status, retryable, details, cause });
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertInputObject(value) {
  if (!isPlainObject(value)) throw approvalError("DRAFT_INPUT_INVALID", "Draft approval input must be an object");
}

function rejectUnknownFields(input, allowed) {
  if (Object.keys(input).some((key) => !allowed.has(key))) {
    throw approvalError("DRAFT_INPUT_INVALID", "Draft approval input contains unknown fields");
  }
}

function normalizeActor(value) {
  if (typeof value !== "string"
    || value.trim() === ""
    || value.length > MAX_ACTOR_LENGTH
    || CONTROL_CHARACTER_PATTERN.test(value)) {
    throw approvalError("DRAFT_ACTOR_INVALID", "Draft approval actor is invalid");
  }
  return value.trim();
}

function normalizeDraftId(value) {
  try {
    return assertPublicId(value, "dr");
  } catch {
    throw approvalError("DRAFT_ID_INVALID", "Draft ID is invalid");
  }
}

function normalizeTtl(value) {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_TTL_MS) {
    throw approvalError("DRAFT_TTL_INVALID", "Draft approval lifetime is invalid");
  }
  return value;
}

function normalizePreviewInput(input) {
  assertInputObject(input);
  rejectUnknownFields(input, new Set(["draft_id", "actor", "ttl_ms"]));
  return {
    draftId: normalizeDraftId(input.draft_id),
    actor: normalizeActor(input.actor),
    ttlMs: normalizeTtl(input.ttl_ms),
  };
}

function normalizeConfirmInput(input) {
  assertInputObject(input);
  rejectUnknownFields(input, new Set(["draft_id", "actor", "approval_token", "approval_handle", "force"]));
  if (input.force !== undefined && typeof input.force !== "boolean") {
    throw approvalError("DRAFT_INPUT_INVALID", "Draft approval force must be boolean");
  }
  const hasToken = input.approval_token !== undefined;
  const hasHandle = input.approval_handle !== undefined;
  if (hasToken === hasHandle) {
    throw approvalError("DRAFT_APPROVAL_TOKEN_INVALID", "Provide exactly one of approval_token or approval_handle");
  }
  if (hasHandle && (typeof input.approval_handle !== "string" || !APPROVAL_HANDLE_PATTERN.test(input.approval_handle))) {
    throw approvalError("DRAFT_APPROVAL_TOKEN_INVALID", "Approval handle is invalid");
  }
  if (hasToken && (typeof input.approval_token !== "string" || !APPROVAL_TOKEN_PATTERN.test(input.approval_token))) {
    throw approvalError("DRAFT_APPROVAL_TOKEN_INVALID", "Approval token is invalid");
  }
  return {
    draftId: normalizeDraftId(input.draft_id),
    actor: normalizeActor(input.actor),
    approvalToken: hasToken ? input.approval_token : null,
    approvalHandle: hasHandle ? input.approval_handle : null,
    force: input.force === true,
  };
}

function normalizeSafeIdentifier(value, field) {
  if (value === undefined) return null;
  if (typeof value !== "string"
    || value.trim() === ""
    || value.length > MAX_IDENTIFIER_LENGTH
    || CONTROL_CHARACTER_PATTERN.test(value)
    || PATH_CHARACTER_PATTERN.test(value)) {
    throw approvalError(`DRAFT_${field.toUpperCase()}_INVALID`, `${field} is invalid`);
  }
  return value.trim();
}

function normalizeErrorCode(value) {
  if (value === undefined) return null;
  if (typeof value !== "string"
    || value.length === 0
    || value.length > MAX_ERROR_CODE_LENGTH
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value)) {
    throw approvalError("DRAFT_ERROR_CODE_INVALID", "Delivery error code is invalid");
  }
  return value;
}

function normalizeVerificationFailures(value) {
  if (!Array.isArray(value)) return [];
  const failures = [];
  for (const item of value.slice(0, 12)) {
    if (typeof item !== "string") continue;
    const code = item.trim();
    if (/^[a-z][a-z0-9_]{0,63}$/u.test(code) && !failures.includes(code)) failures.push(code);
  }
  return failures;
}

function normalizeOutcomeInput(input) {
  assertInputObject(input);
  rejectUnknownFields(input, new Set([
    "draft_id",
    "actor",
    "status",
    "sent_api_mid",
    "sent_rfc_message_id",
    "error_code",
    "error_detail",
    "verification_failures",
    "recoverable",
    "retry_hint",
  ]));
  const allowedStatuses = new Set(["sent", "sent_unverified", "failed"]);
  if (typeof input.status !== "string" || !allowedStatuses.has(input.status)) {
    throw approvalError("DRAFT_OUTCOME_STATUS_INVALID", "Delivery outcome status is invalid");
  }
  const sentApiMid = normalizeSafeIdentifier(input.sent_api_mid, "sent_api_mid");
  const sentRfcMessageId = normalizeSafeIdentifier(input.sent_rfc_message_id, "sent_rfc_message_id");
  const errorCode = normalizeErrorCode(input.error_code);
  const errorDetail = typeof input.error_detail === "string" && input.error_detail.trim() !== ""
    ? safeText(input.error_detail, "error_detail", MAX_ERROR_DETAIL)
    : null;
  const recoverable = input.recoverable === true;
  const retryHint = typeof input.retry_hint === "string" && input.retry_hint.trim() !== ""
    ? safeText(input.retry_hint, "retry_hint", MAX_RETRY_HINT)
    : null;
  if (input.status === "failed" && (sentApiMid !== null || sentRfcMessageId !== null)) {
    throw approvalError("DRAFT_OUTCOME_FIELDS_INVALID", "Failed delivery cannot include sent identifiers");
  }
  if (input.status === "sent" && errorCode !== null) {
    throw approvalError("DRAFT_OUTCOME_FIELDS_INVALID", "Sent delivery cannot include an error code");
  }
  if (input.status === "sent" && (sentApiMid === null || sentRfcMessageId === null)) {
    throw approvalError(
      "DRAFT_OUTCOME_FIELDS_INVALID",
      "Sent delivery requires verified server identifiers",
    );
  }
  return {
    draftId: normalizeDraftId(input.draft_id),
    actor: normalizeActor(input.actor),
    status: input.status,
    sentApiMid,
    sentRfcMessageId,
    errorCode,
    errorDetail,
    verificationFailures: normalizeVerificationFailures(input.verification_failures),
    recoverable,
    retryHint,
  };
}

function dateFromClock(clock) {
  let value;
  try {
    value = clock();
  } catch {
    throw approvalError("DRAFT_CLOCK_INVALID", "Draft approval clock is invalid", 500);
  }
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw approvalError("DRAFT_CLOCK_INVALID", "Draft approval clock is invalid", 500);
  }
  return date;
}

function isoTime(date) {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
    throw approvalError("DRAFT_TIME_INVALID", "Draft approval time is invalid", 500);
  }
  return date.toISOString();
}

const timestampMs = approvalTimestampMs;

function sanitizeFilename(value, fallback) {
  if (typeof value !== "string") return fallback;
  const parts = value.replace(CONTROL_CHARACTER_PATTERN, "").split(/[\\/]/u);
  const candidate = parts.at(-1)?.trim() || fallback;
  if (candidate === "." || candidate === "..") return fallback;
  return candidate.slice(0, MAX_FILENAME_LENGTH) || fallback;
}

function normalizeJsonArray(value, field) {
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw approvalError("DRAFT_REVISION_INVALID", "Draft revision data is invalid", 409);
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    throw approvalError("DRAFT_REVISION_INVALID", "Draft revision data is invalid", 409);
  }
  if (field === "to" && parsed.length === 0) {
    throw approvalError("DRAFT_REVISION_INVALID", "Draft revision data is invalid", 409);
  }
  return parsed;
}

function safeText(value, field, maxLength = MAX_IDENTIFIER_LENGTH) {
  if (typeof value !== "string"
    || value.length === 0
    || value.length > maxLength
    || CONTROL_CHARACTER_PATTERN.test(value)) {
    throw approvalError("DRAFT_REVISION_INVALID", `Draft revision ${field} is invalid`, 409);
  }
  return value;
}

function safeMediaType(value) {
  if (value === null || value === undefined || value === "") return "application/octet-stream";
  return safeText(value, "media type", MAX_MEDIA_TYPE_LENGTH);
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function publicEventPayload(value) {
  if (Array.isArray(value)) return value.map(publicEventPayload);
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
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !forbidden.has(key.toLowerCase()))
    .map(([key, child]) => [key, publicEventPayload(child)]));
}

function approvalFailure(error, { confirm = false } = {}) {
  if (error instanceof WorkspaceError) return error;
  const code = typeof error?.code === "string" && APPROVAL_ERROR_CODES.has(error.code)
    ? error.code
    : (confirm ? "DRAFT_APPROVAL_CONFIRM_FAILED" : "DRAFT_APPROVAL_PREVIEW_FAILED");
  const status = code === "APPROVAL_STORE_BUSY"
    || code === "APPROVAL_STORE_WRITE_FAILED"
    || code === "APPROVAL_STORE_LOCK_FAILED"
    ? 503
    : code === "INPUT_INVALID"
      ? 400
      : 409;
  const retryable = code === "APPROVAL_STORE_BUSY"
    || code === "APPROVAL_STORE_WRITE_FAILED"
    || code === "APPROVAL_STORE_LOCK_FAILED";
  const messages = {
    APPROVAL_TOKEN_INVALID: "Approval token is invalid",
    APPROVAL_TOKEN_EXPIRED: "Approval token has expired",
    APPROVAL_CONTENT_MISMATCH: "Approval token does not match the current draft",
    APPROVAL_FORCE_REQUIRED: "Explicit force confirmation is required",
    APPROVAL_STORE_INVALID: "Approval store is invalid",
    APPROVAL_STORE_WRITE_FAILED: "Approval store could not be updated",
    APPROVAL_STORE_BUSY: "Approval store is busy",
    APPROVAL_STORE_LOCK_FAILED: "Approval store could not be locked",
    INPUT_INVALID: "Approval request is invalid",
  };
  // An unrecognised code is flattened to a generic failure, which is right for
  // the caller and useless for whoever has to work out why. The original text
  // is kept in `details` so the cause survives the flattening: without it every
  // approval failure looks identical, and the first one cost a probe to trace.
  const flattened = messages[code] || "Draft approval could not be completed";
  const details = messages[code]
    ? undefined
    : { cause_code: error?.code ?? null, cause_message: String(error?.message || error).slice(0, 200) };
  return approvalError(code, flattened, status, retryable, details);
}

export function createMailDraftApprovalUseCase({
  db,
  clock = () => Date.now(),
  approvalStorePath,
  // Injected collaborators (ports / adapters). The legacy facade wires them.
  contentDigest,
  describeSendPreview,
  normalizeSendRequest,
  previewSendRequest,
  consumeApprovalToken,
  assertRecipientPolicyAvailable,
  assertNoBlockingDelivery,
  blockingDeliveryForDraft,
  resolveManagedResource,
  resourceReaderFor,
  lookupTargetSubject,
} = {}) {
  for (const [name, value] of Object.entries({
    contentDigest,
    describeSendPreview,
    normalizeSendRequest,
    previewSendRequest,
    consumeApprovalToken,
    assertRecipientPolicyAvailable,
    assertNoBlockingDelivery,
    blockingDeliveryForDraft,
    resolveManagedResource,
    resourceReaderFor,
    lookupTargetSubject,
  })) {
    if (typeof value !== "function") {
      throw new TypeError(`MailDraftApprovalUseCase requires the ${name} collaborator`);
    }
  }
  if (!db || typeof db.prepare !== "function" || typeof db.transaction !== "function") {
    throw new TypeError("Mail draft approval service requires db");
  }
  if (typeof clock !== "function") throw new TypeError("Mail draft approval service requires a clock function");
  if (approvalStorePath !== undefined
    && (typeof approvalStorePath !== "string" || approvalStorePath.trim() === "" || CONTROL_CHARACTER_PATTERN.test(approvalStorePath))) {
    throw new TypeError("Mail draft approval service approvalStorePath is invalid");
  }

  /**
   * Built on first use.
   *
   * This service is constructed during `buildWebuiServer` assembly, and until
   * T23 the product still initialises a V1 database where
   * `workspace_resources` has different columns. Reading lazily keeps the
   * changeover on the same footing as the T16 fix.
   */
  let resourcesForDb = null;
  function resources() {
    if (!resourcesForDb) resourcesForDb = resourceReaderFor(db);
    return resourcesForDb;
  }

  function readDraftRow(draftId) {
    const row = db.prepare(`SELECT draft_id, version, current_revision_id, status,
        approved_revision_id, approved_content_hash, approval_expires_at, approval_confirmed_at,
        sent_api_mid, sent_rfc_message_id, last_error_code, last_error_at, created_at, updated_at
      FROM mail_drafts WHERE draft_id = ?`).get(draftId);
    if (!row) throw approvalError("DRAFT_NOT_FOUND", "Draft is not available", 404);
    if (!isPublicId(row.draft_id, "dr")) throw approvalError("DRAFT_STATE_INVALID", "Draft state is invalid", 409);
    return row;
  }

  function readRevisionRow(draftId, revisionId) {
    if (!revisionId || !isPublicId(revisionId, "dv")) {
      throw approvalError("DRAFT_REVISION_INVALID", "Draft revision is invalid", 409);
    }
    const row = db.prepare(`SELECT revision_id, draft_id, revision_no, content_hash,
        to_json, cc_json, bcc_json, subject, html_body, mode,
        reply_to_api_mid, reply_target_rfc_message_id, created_by, created_at
      FROM mail_draft_revisions WHERE revision_id = ? AND draft_id = ?`).get(revisionId, draftId);
    if (!row) throw approvalError("DRAFT_REVISION_NOT_FOUND", "Draft revision is not available", 404);
    if (!Number.isSafeInteger(row.revision_no) || row.revision_no < 1 || !CONTENT_HASH_PATTERN.test(row.content_hash || "")) {
      throw approvalError("DRAFT_REVISION_INVALID", "Draft revision is invalid", 409);
    }
    return row;
  }

  function readCurrentRequest(row) {
    if (!row.current_revision_id) throw approvalError("DRAFT_REVISION_INVALID", "Draft has no current revision", 409);
    const revision = readRevisionRow(row.draft_id, row.current_revision_id);
    const to = normalizeJsonArray(revision.to_json, "to");
    const cc = normalizeJsonArray(revision.cc_json, "cc");
    const bcc = normalizeJsonArray(revision.bcc_json, "bcc");
    const subject = safeText(revision.subject, "subject");
    const htmlBody = safeText(revision.html_body, "html body", 1_000_000);
    if (!MODES.has(revision.mode)) throw approvalError("DRAFT_REVISION_INVALID", "Draft mode is invalid", 409);
    if (revision.mode === "new" && (revision.reply_to_api_mid || revision.reply_target_rfc_message_id)) {
      throw approvalError("DRAFT_REVISION_INVALID", "Draft reply target is invalid", 409);
    }
    if (revision.mode !== "new" && (typeof revision.reply_to_api_mid !== "string" || revision.reply_to_api_mid.trim() === "")) {
      throw approvalError("DRAFT_REVISION_INVALID", "Draft reply target is invalid", 409);
    }
    if (revision.reply_to_api_mid !== null && revision.reply_to_api_mid !== undefined) {
      safeText(revision.reply_to_api_mid, "reply target");
    }
    if (revision.reply_target_rfc_message_id !== null && revision.reply_target_rfc_message_id !== undefined) {
      safeText(revision.reply_target_rfc_message_id, "reply target");
    }

    const rows = db.prepare(`SELECT attachment_order, resource_id, filename, media_type, size, content_hash
      FROM mail_draft_revision_attachments WHERE revision_id = ? ORDER BY attachment_order ASC`).all(revision.revision_id);
    const attachments = rows.map((attachment, index) => {
      if (attachment.attachment_order !== index
        || !isPublicId(attachment.resource_id, "rs")
        || !CONTENT_HASH_PATTERN.test(attachment.content_hash || "")
        || !Number.isSafeInteger(attachment.size)
        || attachment.size < 0) {
        throw approvalError("DRAFT_ATTACHMENT_INVALID", "Draft attachment metadata is invalid", 409);
      }
      // The revision pinned a hash and a size at approval time. If the resource
      // no longer resolves, or resolves to different bytes, what would go out is
      // not what was approved -- so this refuses rather than sending the nearest
      // available thing.
      const resource = resolveManagedResource(resources(), attachment.resource_id);
      if (!resource.ok) {
        throw approvalError(
          "DRAFT_ATTACHMENT_UNAVAILABLE",
          "Draft attachment resource is not available",
          409,
          false,
          { reason: resource.reason, next_action: resource.next_action, resource_id: attachment.resource_id },
        );
      }
      if (resource.object_hash !== attachment.content_hash
        || !CONTENT_HASH_PATTERN.test(resource.object_hash || "")
        || resource.size_bytes !== attachment.size
        || !Number.isSafeInteger(resource.size_bytes)
        || resource.size_bytes < 0) {
        throw approvalError(
          "DRAFT_ATTACHMENT_SNAPSHOT_MISMATCH",
          "Draft attachment no longer matches the approved revision",
          409,
        );
      }
      const filename = sanitizeFilename(attachment.filename, attachment.resource_id);
      const mediaType = safeMediaType(attachment.media_type || resource.media_type);
      return {
        attachment_order: index,
        resource_id: attachment.resource_id,
        filename,
        media_type: mediaType,
        size: attachment.size,
        content_hash: attachment.content_hash,
      };
    });

    const sendRequest = {
      to,
      cc,
      bcc,
      subject,
      html: htmlBody,
      mode: revision.mode,
      attachments: attachments.map((attachment) => stableAttachmentReference(attachment)),
    };
    if (revision.reply_to_api_mid) sendRequest.replyTo = revision.reply_to_api_mid.trim();

    const publicRequest = {
      to: [...to],
      cc: [...cc],
      bcc: [...bcc],
      subject,
      html: htmlBody,
      mode: revision.mode,
      attachments: attachments.map(({ attachment_order: _order, ...attachment }) => ({ ...attachment })),
    };
    if (revision.reply_to_api_mid) publicRequest.replyTo = revision.reply_to_api_mid.trim();

    return {
      revision,
      attachments,
      sendRequest,
      publicRequest: deepFreeze(publicRequest),
    };
  }

  function stableAttachmentReference(attachment) {
    const value = stableStringify({
      schema_version: 1,
      resource_id: attachment.resource_id,
      content_hash: attachment.content_hash,
      filename: attachment.filename,
      media_type: attachment.media_type,
      size: attachment.size,
      attachment_order: attachment.attachment_order,
    });
    return `zymail-attachment-v1.${Buffer.from(value, "utf8").toString("base64url")}`;
  }

  function insertEvent({ draftId, revisionId, eventType, payload, actor, createdAt }) {
    const safePayload = publicEventPayload(payload);
    const eventId = newPublicId("de");
    db.prepare(`INSERT INTO mail_draft_events
      (event_id, draft_id, revision_id, event_type, payload_hash, payload_json, actor, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      eventId,
      draftId,
      revisionId,
      eventType,
      hashCanonical("mail-draft-event", 1, safePayload),
      stableStringify(safePayload),
      actor,
      createdAt,
    );
    return eventId;
  }

  function runTransaction(fn) {
    try {
      return db.transaction(fn)();
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      // The cause travels with the refusal. Without it a storage fault and a
      // rejected write are the same opaque 500, which is how a schema mismatch
      // in this file went unnoticed until the fixtures were moved to V2.
      throw approvalError("DRAFT_STORAGE_ERROR", "Draft approval state could not be updated", 500, true, undefined, error);
    }
  }

  function approvalBinding(row, current, now, { confirmed }) {
    return assertApprovalBinding({
      currentRevisionId: row.current_revision_id,
      approvedRevisionId: row.approved_revision_id,
      approvedContentHash: row.approved_content_hash,
      currentContentHash: current.revision.content_hash,
      approvalExpiresAt: row.approval_expires_at,
      approvalConfirmedAt: row.approval_confirmed_at,
    }, now.getTime(), { confirmed });
  }

  function latestApprovalRequestId(draftId) {
    const event = db.prepare(`SELECT json_extract(payload_json, '$.approval_request_id') AS request_id
      FROM mail_draft_events WHERE draft_id = ? AND event_type = 'approval_requested'
      ORDER BY rowid DESC LIMIT 1`).get(draftId);
    return event?.request_id ?? null;
  }

  function assertActiveApprovalRequest(draftId, approvalRequestId) {
    if (approvalRequestId && latestApprovalRequestId(draftId) !== approvalRequestId) {
      throw approvalError("APPROVAL_REQUEST_SUPERSEDED", "A newer preview replaced this approval request", 409);
    }
  }

  function preview(input = {}) {
    const normalized = normalizePreviewInput(input);
    const bound = bindPreview(normalized);
    let approval;
    try {
      approval = previewSendRequest(bound.current.sendRequest, {
        now: bound.now,
        policy: bound.policy,
        ...(bound.ttlMs === undefined ? {} : { ttlMs: bound.ttlMs }),
        ...(approvalStorePath === undefined ? {} : { storePath: approvalStorePath }),
      });
    } catch (error) {
      throw approvalFailure(error);
    }
    const token = approval?.data?.approval_token;
    const handle = approval?.data?.approval_handle;
    if (typeof token !== "string" || typeof handle !== "string") {
      throw approvalError("DRAFT_APPROVAL_PREVIEW_FAILED", "Draft approval preview is invalid", 500);
    }
    return deepFreeze({
      draft_id: normalized.draftId,
      status: "awaiting_confirmation",
      revision_id: bound.revisionId,
      content_hash: bound.contentHash,
      content_digest: bound.contentDigest,
      approval_token: token,
      approval_handle: handle,
      expires_at: bound.expiresAt,
      approval_expires_at: bound.expiresAt,
      force_required: bound.forceRequired,
      preview: bound.safePreview,
    });
  }

  /**
   * The half of preview every approval surface shares: decide the draft is
   * previewable, compute the immutable content binding and the expiry, and
   * record the pending approval on the draft.
   *
   * It mints no credential. `preview` mints one on top of this for the legacy
   * credential path; the Agent UI-approval path binds a request instead. Keeping
   * the two apart is what stops a surface that only needs to describe content
   * from holding a token it never meant to use.
   */
  function bindPreview(normalized, { ttlMs, approvalRequestId } = {}) {
    const now = dateFromClock(clock);
    const effectiveTtl = ttlMs === undefined ? normalized.ttlMs : ttlMs;
    return runTransaction(() => {
      assertNoBlockingDelivery(db, normalized.draftId);
      const row = readDraftRow(normalized.draftId);
      assertPreviewableState({
        status: row.status,
        currentRevisionId: row.current_revision_id,
        approvedRevisionId: row.approved_revision_id,
        approvalExpiresAt: row.approval_expires_at,
      });

      const current = readCurrentRequest(row);
      const { policy, digest, forceRequired, policyFingerprint } = sendBinding(current);
      const lifetime = effectiveTtl === undefined ? DEFAULT_TTL_MS : effectiveTtl;
      const expiresAt = isoTime(new Date(now.getTime() + lifetime));
      if (timestampMs(expiresAt) > now.getTime() + MAX_TTL_MS) {
        throw approvalError("DRAFT_TTL_INVALID", "Draft approval lifetime is invalid", 400);
      }
      const createdAt = isoTime(now);
      const changed = db.prepare(`UPDATE mail_drafts SET status = 'awaiting_confirmation',
          approved_revision_id = ?, approved_content_hash = ?, approval_expires_at = ?,
          approval_confirmed_at = NULL, updated_at = ?
        WHERE draft_id = ? AND version = ? AND current_revision_id = ?
          AND status IN ('draft', 'failed', 'awaiting_confirmation')`).run(
        current.revision.revision_id,
        current.revision.content_hash,
        expiresAt,
        createdAt,
        normalized.draftId,
        row.version,
        row.current_revision_id,
      );
      if (Number(changed.changes) !== 1) throw approvalError("DRAFT_STATE_CONFLICT", "Draft state changed", 409);
      insertEvent({
        draftId: normalized.draftId,
        revisionId: current.revision.revision_id,
        eventType: "approval_requested",
        payload: {
          revision_id: current.revision.revision_id,
          content_hash: current.revision.content_hash,
          expires_at: expiresAt,
          force_required: forceRequired,
          preview_mode: approvalRequestId ? "grant_request" : "direct",
          ...(approvalRequestId ? { approval_request_id: approvalRequestId } : {}),
        },
        actor: normalized.actor,
        createdAt,
      });
      return {
        now,
        ttlMs: effectiveTtl,
        expiresAt,
        forceRequired,
        contentDigest: digest,
        contentHash: current.revision.content_hash,
        revisionId: current.revision.revision_id,
        policy,
        policyFingerprint,
        current,
        safePreview: buildPreview(current, policy),
      };
    });
  }

  /**
   * Read-only description of the draft's current binding.
   *
   * The approval page has to show a human exactly what an approval request
   * names. `bindPreview` cannot answer that: it writes approval state and
   * starts a fresh window, so calling it to *render* a page would silently
   * move the draft. This derives the same facts without touching the database.
   */
  /**
   * What can be said about a reply or forward target, for the approval page.
   *
   * A new message has no target, so it gets nothing. A reply or forward gets
   * one fact: whether the mid resolves against this machine's mailbox. That is
   * the only evidence available that the agent read the message it is
   * answering — nothing in the draft itself distinguishes a remembered mid from
   * an invented one, and the approver is looking at an opaque string.
   *
   * This states the fact rather than acting on it. Deriving the subject from
   * the target already refuses an unknown one; supplying the subject skips
   * that lookup, which is the case worth showing.
   */
  function replyTargetStanding(current) {
    const mid = typeof current?.revision?.reply_to_api_mid === "string"
      ? current.revision.reply_to_api_mid.trim()
      : "";
    if (!mid) return {};
    const resolved = Boolean(lookupTargetSubject(db, mid));
    return {
      reply_target_resolved: resolved,
      reply_target_standing: resolved
        ? "local_mailbox"
        : "unverified: this machine holds no local copy of the reply target, so nothing on this page confirms the message exists",
    };
  }

  /**
   * The one preview every surface shows.
   *
   * These were built in two places and drifted, which is the failure this
   * closes: only the human review page stated whether the reply target
   * resolves against this machine. That is backwards. The agent is who chose
   * the mid, so it is the one still able to act on being told the mid is
   * unverifiable — by asking the user before a human is asked to approve. The
   * review page learns it at the moment of approval, when the agent can no
   * longer do anything with the information, and the agent never learned it at
   * all despite being the party that put an opaque string in the request.
   *
   * `bindPreview` cannot be reused for the read-only path: it writes approval
   * state and starts a fresh window, so rendering a page through it would
   * silently move the draft. Hence one builder over the facts both derive
   * independently, rather than one of them calling the other.
   */
  function buildPreview(current, policy) {
    let base;
    try {
      base = describeSendPreview(current.sendRequest, { policy });
    } catch (error) {
      throw approvalFailure(error);
    }
    return deepFreeze({
      ...base,
      // Whether the reply target is one this machine can actually vouch for.
      // The preview already carries `reply_to`, but an opaque mid gives an
      // approver nothing to judge: a real one and a fabricated one look
      // identical. Deriving the subject from the target already refuses an
      // unknown one; supplying the subject skips that lookup entirely, so the
      // fact is stated rather than inferred from the fact that a subject was
      // provided.
      ...replyTargetStanding(current),
      attachments: current.attachments.map((attachment) => ({
        filename: attachment.filename,
        size: attachment.size,
        media_type: attachment.media_type,
      })),
    });
  }

  function sendBinding(current) {
    try {
      const policy = assertRecipientPolicyAvailable();
      const normalizedRequest = normalizeSendRequest(current.sendRequest, { policy });
      const digest = contentDigest(current.sendRequest, { policy });
      const forceRequired = Boolean(normalizedRequest.force_required);
      const policyFingerprint = draftPolicyFingerprint({
        revisionId: current.revision.revision_id,
        contentHash: current.revision.content_hash,
        contentDigest: digest,
        forceRequired,
      });
      return { policy, digest, forceRequired, policyFingerprint };
    } catch (error) {
      throw approvalFailure(error);
    }
  }

  function describeCurrentBinding(draftId) {
    const row = readDraftRow(normalizeDraftId(draftId));
    const current = readCurrentRequest(row);
    const { policy, digest, forceRequired, policyFingerprint } = sendBinding(current);
    const blockingDelivery = blockingDeliveryForDraft(db, row.draft_id);
    const approvalRequestId = latestApprovalRequestId(row.draft_id);
    let approvalCurrent = false;
    if (!blockingDelivery && row.status === "awaiting_confirmation" && approvalRequestId) {
      try {
        approvalBinding(row, current, dateFromClock(clock), { confirmed: Boolean(row.approval_confirmed_at) });
        approvalCurrent = true;
      } catch (error) {
        if (!(error instanceof WorkspaceError)) throw error;
      }
    }
    return deepFreeze({
      draft_id: row.draft_id,
      status: row.status,
      blocking_delivery: blockingDelivery,
      approval_request_id: approvalCurrent ? approvalRequestId : null,
      approval_confirmed_at: approvalCurrent ? row.approval_confirmed_at : null,
      revision_id: current.revision.revision_id,
      content_hash: current.revision.content_hash,
      content_digest: digest,
      force_required: forceRequired,
      policy_fingerprint: policyFingerprint,
      preview: buildPreview(current, policy),
    });
  }

  function confirm(input = {}) {
    const normalized = normalizeConfirmInput(input);
    const confirmed = confirmBinding(normalized, { verifiedByCredential: true });
    return confirmed;
  }

  /**
   * The half of confirm every approval surface shares: re-check that the
   * pending approval still matches the current revision, then record that a
   * human confirmed it.
   *
   * `confirm` establishes the human fact by consuming a CLI-managed approval
   * credential first; the WebUI approval route establishes it by being the
   * protected surface. Neither may skip the checks below.
   */
  function confirmBinding(normalized, { verifiedByCredential = false, approvalRequestId } = {}) {
    const now = dateFromClock(clock);
    return runTransaction(() => {
      assertNoBlockingDelivery(db, normalized.draftId);
      assertActiveApprovalRequest(normalized.draftId, approvalRequestId);
      const row = readDraftRow(normalized.draftId);
      assertConfirmableState({ status: row.status });
      const current = readCurrentRequest(row);
      approvalBinding(row, current, now, { confirmed: false });
      if (verifiedByCredential) {
        try {
          consumeApprovalToken({
            ...(normalized.approvalHandle
              ? { handle: normalized.approvalHandle }
              : { token: normalized.approvalToken }),
            request: current.sendRequest,
            force: normalized.force,
            now,
            ...(approvalStorePath === undefined ? {} : { storePath: approvalStorePath }),
          });
        } catch (error) {
          throw approvalFailure(error, { confirm: true });
        }
      }
      const confirmedAt = isoTime(now);
      const changed = db.prepare(`UPDATE mail_drafts SET approval_confirmed_at = ?, updated_at = ?
        WHERE draft_id = ? AND version = ? AND current_revision_id = ?
          AND status = 'awaiting_confirmation' AND approved_revision_id = ?
          AND approved_content_hash = ? AND approval_expires_at = ?
          AND approval_confirmed_at IS NULL`).run(
        confirmedAt,
        confirmedAt,
        normalized.draftId,
        row.version,
        row.current_revision_id,
        row.approved_revision_id,
        row.approved_content_hash,
        row.approval_expires_at,
      );
      if (Number(changed.changes) !== 1) throw approvalError("DRAFT_STATE_CONFLICT", "Draft state changed", 409);
      insertEvent({
        draftId: normalized.draftId,
        revisionId: current.revision.revision_id,
        eventType: "approval_confirmed",
        payload: {
          revision_id: current.revision.revision_id,
          content_hash: current.revision.content_hash,
          confirmed_at: confirmedAt,
        },
        actor: normalized.actor,
        createdAt: confirmedAt,
      });
      return deepFreeze({
        draft_id: normalized.draftId,
        status: "awaiting_confirmation",
        revision_id: current.revision.revision_id,
        content_hash: current.revision.content_hash,
        approval_expires_at: row.approval_expires_at,
        approval_confirmed_at: confirmedAt,
        send_request: current.publicRequest,
      });
    });
  }

  function claimForSend(input = {}, { approvalRequestId, approvedAt } = {}) {
    assertInputObject(input);
    rejectUnknownFields(input, new Set(["draft_id", "actor"]));
    const draftId = normalizeDraftId(input.draft_id);
    const actor = normalizeActor(input.actor);
    const now = dateFromClock(clock);
    return runTransaction(() => {
      assertNoBlockingDelivery(db, draftId);
      assertActiveApprovalRequest(draftId, approvalRequestId);
      const row = readDraftRow(draftId);
      assertClaimableState({
        status: row.status,
        approvalConfirmedAt: row.approval_confirmed_at,
        expectedConfirmedAt: approvalRequestId ? approvedAt : null,
      });
      const current = readCurrentRequest(row);
      approvalBinding(row, current, now, { confirmed: true });
      const updatedAt = isoTime(now);
      const changed = db.prepare(`UPDATE mail_drafts SET status = 'sending', updated_at = ?
        WHERE draft_id = ? AND version = ? AND current_revision_id = ?
          AND status = 'awaiting_confirmation' AND approved_revision_id = ?
          AND approved_content_hash = ? AND approval_expires_at = ?
          AND approval_confirmed_at = ?`).run(
        updatedAt,
        draftId,
        row.version,
        row.current_revision_id,
        row.approved_revision_id,
        row.approved_content_hash,
        row.approval_expires_at,
        row.approval_confirmed_at,
      );
      if (Number(changed.changes) !== 1) throw approvalError("DRAFT_STATE_CONFLICT", "Draft state changed", 409);
      insertEvent({
        draftId,
        revisionId: current.revision.revision_id,
        eventType: "sending",
        payload: {
          revision_id: current.revision.revision_id,
          content_hash: current.revision.content_hash,
          approval_confirmed_at: row.approval_confirmed_at,
        },
        actor,
        createdAt: updatedAt,
      });
      return deepFreeze({
        draft_id: draftId,
        status: "sending",
        revision_id: current.revision.revision_id,
        content_hash: current.revision.content_hash,
        approval_confirmed_at: row.approval_confirmed_at,
        send_request: current.publicRequest,
      });
    });
  }

  function recordOutcome(input = {}, { reconciledRevision } = {}) {
    const normalized = normalizeOutcomeInput(input);
    const now = dateFromClock(clock);
    return runTransaction(() => {
      const row = readDraftRow(normalized.draftId);
      assertOutcomeState({
        status: row.status,
        currentRevisionId: row.current_revision_id,
        outcomeStatus: normalized.status,
        reconciledRevisionId: reconciledRevision ?? null,
      });
      if (!row.current_revision_id || !isPublicId(row.current_revision_id, "dv")) {
        throw approvalError("DRAFT_REVISION_INVALID", "Draft revision is invalid", 409);
      }
      const settledAt = isoTime(now);
      const errorAt = normalized.errorCode === null ? null : settledAt;
      const sentApiMid = normalized.status === "failed" ? null : normalized.sentApiMid;
      const sentRfcMessageId = normalized.status === "failed" ? null : normalized.sentRfcMessageId;
      const errorCode = normalized.status === "sent" ? null : normalized.errorCode;
      const changed = db.prepare(`UPDATE mail_drafts SET status = ?, sent_api_mid = ?, sent_rfc_message_id = ?,
          last_error_code = ?, last_error_at = ?, approved_revision_id = NULL,
          approved_content_hash = NULL, approval_expires_at = NULL, approval_confirmed_at = NULL,
          updated_at = ?
        WHERE draft_id = ? AND version = ? AND current_revision_id = ? AND status = ?`).run(
        normalized.status,
        sentApiMid,
        sentRfcMessageId,
        errorCode,
        errorCode === null ? null : errorAt,
        settledAt,
        normalized.draftId,
        row.version,
        row.current_revision_id,
        row.status,
      );
      if (Number(changed.changes) !== 1) throw approvalError("DRAFT_STATE_CONFLICT", "Draft state changed", 409);
      // A settled draft no longer has any usable approval window. Closing the
      // draft's leftover requests here keeps them out of the "待确认" surface
      // instead of leaving stale pending rows behind every delivery.
      db.prepare(
        "UPDATE mail_approval_requests SET status = 'expired' WHERE draft_id = ? AND status IN ('pending', 'approved')",
      ).run(normalized.draftId);
      const payload = {};
      if (sentApiMid !== null) payload.sent_api_mid = sentApiMid;
      if (sentRfcMessageId !== null) payload.sent_rfc_message_id = sentRfcMessageId;
      if (errorCode !== null) payload.error_code = errorCode;
      if (normalized.errorDetail !== null) payload.error_detail = normalized.errorDetail;
      if (normalized.verificationFailures.length > 0) payload.verification_failures = normalized.verificationFailures;
      if (normalized.recoverable) payload.recoverable = true;
      if (normalized.retryHint !== null) payload.retry_hint = normalized.retryHint;
      if (row.status !== normalized.status) insertEvent({
        draftId: normalized.draftId,
        revisionId: row.current_revision_id,
        eventType: normalized.status,
        payload,
        actor: normalized.actor,
        createdAt: settledAt,
      });
      return deepFreeze({
        draft_id: normalized.draftId,
        status: normalized.status,
        revision_id: row.current_revision_id,
        sent_api_mid: sentApiMid,
        sent_rfc_message_id: sentRfcMessageId,
        last_error_code: errorCode,
        last_error_at: errorCode === null ? null : errorAt,
        error_detail: normalized.errorDetail,
        recoverable: normalized.recoverable,
        retry_hint: normalized.retryHint,
      });
    });
  }

  return Object.freeze({
    preview,
    confirm,
    claimForSend,
    recordOutcome,
    /**
     * Bind a pending approval to the current revision without minting a
     * credential. The caller records where the approval must be granted.
     */
    bindPreview: (input, options) => bindPreview(normalizePreviewInput(input), options),
    /**
     * Same facts as `currentPolicyBinding`, plus the redacted send preview the
     * human approval page renders. Read-only.
     */
    describeCurrentBinding,
    /**
     * Re-derive the policy binding for a draft's current revision. A stored
     * approval is only still valid if this still matches what it recorded, so
     * a change to the recipient policy invalidates approvals that were granted
     * under the old one.
     */
    currentPolicyBinding: (draftId) => {
      const { revision_id, content_hash, content_digest, force_required, policy_fingerprint } =
        describeCurrentBinding(draftId);
      return deepFreeze({ revision_id, content_hash, content_digest, force_required, policy_fingerprint });
    },
    /**
     * Record that a human approved the bound revision. The caller is
     * responsible for establishing the human fact first — this only refuses
     * to record one that does not match the draft.
     */
    confirmBinding: (input, options) => confirmBinding({
      draftId: normalizeDraftId(input.draft_id),
      actor: normalizeActor(input.actor),
      approvalToken: null,
      approvalHandle: null,
      force: input.force === true,
    }, options),
  });
}
