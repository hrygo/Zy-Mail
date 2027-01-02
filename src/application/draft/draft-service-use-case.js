import { normalizeRecipientAddress } from "../../domain/text.js";
import { hashCanonical, stableStringify } from "../../domain/canonical.js";
import { WorkspaceError } from "../../domain/errors.js";
import {
  assertIdempotencyKey,
  assertPublicId,
  IDEMPOTENCY_KEY_PATTERN_SOURCE,
  isPublicId,
  newPublicId,
} from "../../domain/ids.js";

/**
 * Mail draft create/read/append/cancel use case (application layer).
 *
 * The DB-facing orchestration moved here from `src/services/mail-draft-service.js`;
 * that path is now a thin compatibility facade that injects the adapters below.
 * Import rules: this module only imports domain code and pure Node built-ins.
 */

const MAX_PAGE_SIZE = 201;
const MAX_RECIPIENTS = 100;
const MAX_ATTACHMENTS = 100;
const MAX_ACTOR_LENGTH = 128;
const MAX_REASON_LENGTH = 200;
const MAX_RECIPIENT_LENGTH = 1024;
const MAX_SUBJECT_LENGTH = 998;
const MAX_BODY_LENGTH = 1_000_000;
const MAX_REPLY_TARGET_LENGTH = 998;
const MAX_FILENAME_LENGTH = 255;
const RESOURCE_HASH_PATTERN = /^sha256:[a-f0-9]{64}$/;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;
const HEADER_CONTROL_PATTERN = /[\r\n]/u;
const LOCAL_PATH_SEPARATOR_PATTERN = /[\\/]/u;
const LOCAL_FILE_EXTENSION_PATTERN = /\.(?:pdf|docx?|xlsx?|pptx?|txt|rtf|odt|ods|csv|tsv|png|jpe?g|gif|webp|bmp|svg|heic|tiff?|zip|rar|7z|tar|gz|mp4|mov|avi|mkv|mp3|wav|m4a|eml|msg)$/iu;
const ATTACHMENT_REFERENCE_PREVIEW_LENGTH = 160;
const ACCEPTED_ATTACHMENT_FORMS = 'Accepted references are "rs_<resource-id>" (a managed attachment resource) or "email_attachment:<attachment-id>" (an attachment from a received email; the server registers it automatically). A local file cannot be attached directly, so upload it from the compose screen instead.';
const MODES = new Set(["new", "reply", "threaded-forward"]);
const STATUSES = new Set(["draft", "awaiting_confirmation", "sending", "sent", "sent_unverified", "failed", "cancelled"]);
const EDITABLE_STATUSES = new Set(["draft", "awaiting_confirmation", "failed"]);

const CREATE_FIELDS = new Set([
  "request_id",
  "actor",
  "to",
  "cc",
  "bcc",
  "subject",
  "html_body",
  "mode",
  "reply_to_api_mid",
  "reply_target_rfc_message_id",
  "attachments",
]);

const APPEND_FIELDS = new Set([
  ...CREATE_FIELDS,
  "expected_revision_id",
]);

function draftError(code, message, status = 400, details, retryable = false) {
  return new WorkspaceError(code, message, { status, details, retryable });
}

function nowIso(clock) {
  const value = typeof clock === "function" ? clock() : clock;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError("Invalid mail draft clock value");
  return date.toISOString();
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertObject(value, message = "Draft input must be an object") {
  if (!isPlainObject(value)) throw draftError("DRAFT_INPUT_INVALID", message, 400);
}

function rejectUnknownFields(input, allowed) {
  const unknown = Object.keys(input).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw draftError("DRAFT_INPUT_INVALID", "Draft input contains unknown fields", 400, { fields: unknown });
  }
}

function requiredText(value, code, message, maxLength, { trim = true, allowLineBreaks = false } = {}) {
  if (typeof value !== "string" || value.trim() === "" || value.length > maxLength || CONTROL_CHARACTER_PATTERN.test(value)) {
    throw draftError(code, message, 400);
  }
  if (!allowLineBreaks && HEADER_CONTROL_PATTERN.test(value)) throw draftError(code, message, 400);
  return trim ? value.trim() : value;
}

function optionalText(value, code, message, maxLength, { allowLineBreaks = false } = {}) {
  if (value === undefined || value === null) return null;
  return requiredText(value, code, message, maxLength, { allowLineBreaks });
}

function normalizeRequestId(value) {
  try {
    return assertIdempotencyKey(value, "req");
  } catch {
    // The shape is stated rather than implied: a refusal the caller cannot act
    // on is what turns one typo into a guessing loop.
    throw draftError(
      "DRAFT_REQUEST_ID_INVALID",
      `Draft request_id must match ${IDEMPOTENCY_KEY_PATTERN_SOURCE} — "req_" followed by 8 to 128 letters, digits, hyphens or underscores. Any such value works; a UUID is fine.`,
      400,
    );
  }
}

function normalizeDraftId(value) {
  try {
    return assertPublicId(value, "dr");
  } catch {
    throw draftError("DRAFT_ID_INVALID", "Draft ID is invalid", 400);
  }
}

function normalizeRevisionId(value, field = "revision_id") {
  try {
    return assertPublicId(value, "dv");
  } catch {
    throw draftError("DRAFT_REVISION_ID_INVALID", `${field} must be a public dv_ ID`, 400);
  }
}

function denseArray(value, code, message, maxLength) {
  if (!Array.isArray(value) || value.length > maxLength) throw draftError(code, message, 400);
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) throw draftError(code, message, 400);
  }
  return value;
}

export function normalizeDraftRecipientEntries(value, field, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw draftError("DRAFT_RECIPIENTS_INVALID", `${field} is required`, 400);
    return [];
  }
  const values = typeof value === "string" ? value.split(",") : value;
  denseArray(values, "DRAFT_RECIPIENTS_INVALID", `${field} must be a string or dense array of strings`, MAX_RECIPIENTS);
  const entries = values.map((item) => {
    if (typeof item !== "string" || item.length > MAX_RECIPIENT_LENGTH || CONTROL_CHARACTER_PATTERN.test(item) || HEADER_CONTROL_PATTERN.test(item)) {
      throw draftError("DRAFT_RECIPIENTS_INVALID", `${field} contains an invalid recipient`, 400);
    }
    return item.trim();
  }).filter(Boolean);
  if (required && entries.length === 0) throw draftError("DRAFT_RECIPIENTS_INVALID", `${field} is required`, 400);
  return entries;
}

function normalizeRecipientList(value, field, options) {
  return normalizeDraftRecipientEntries(value, field, options).map((item) => {
    const email = normalizeRecipientAddress(item);
    if (email === null) {
      throw draftError("DRAFT_RECIPIENTS_INVALID", `${field} contains an invalid email address`, 400);
    }
    return email;
  });
}

function normalizeAttachments(value) {
  if (value === undefined) return [];
  denseArray(value, "DRAFT_ATTACHMENTS_INVALID", "attachments must be a dense array of managed resource IDs", MAX_ATTACHMENTS);
  const seen = new Set();
  return value.map((item) => {
    if (typeof item !== "string" || !isPublicId(item, "rs")) {
      throw draftError("DRAFT_ATTACHMENT_ID_INVALID", attachmentReferenceMessage(item, "Attachment reference is invalid"), 400);
    }
    if (seen.has(item)) throw draftError("DRAFT_ATTACHMENT_DUPLICATE", "Draft attachments contain a duplicate resource", 409, { resource_id: item });
    seen.add(item);
    return item;
  });
}

function normalizeMode(value) {
  const mode = value === undefined ? "new" : requiredText(value, "DRAFT_MODE_INVALID", "Draft mode is invalid", 32).toLowerCase();
  if (!MODES.has(mode)) throw draftError("DRAFT_MODE_INVALID", "Draft mode is invalid", 400);
  return mode;
}

/**
 * The subject is the one field a reply or forward must not retype, so it is
 * optional there: omitting it inherits the target's subject and adds only the
 * mode's prefix.  A deliberate `mode: "new"` message, or a reply to a message
 * this machine has not synced, still needs the caller to supply it.
 */
function resolveDraftSubject({ db, value, mode, replyToApiMid }, {
  canInheritDraftSubject,
  deriveReplySubjectFromTarget,
  REPLY_SUBJECT_REQUIRED,
  REPLY_SUBJECT_REQUIRED_MESSAGE,
}) {
  const provided = typeof value === "string" ? value.trim() : "";
  if (provided) {
    return requiredText(value, "DRAFT_SUBJECT_INVALID", "Draft subject is invalid", MAX_SUBJECT_LENGTH, { trim: false });
  }
  if (!canInheritDraftSubject(mode)) throw draftError("DRAFT_SUBJECT_INVALID", "Draft subject is invalid", 400);
  const derived = deriveReplySubjectFromTarget({ db, mode, replyTo: replyToApiMid });
  if (!derived) throw draftError(REPLY_SUBJECT_REQUIRED, REPLY_SUBJECT_REQUIRED_MESSAGE, 400, { mode });
  if (derived.length > MAX_SUBJECT_LENGTH) throw draftError("DRAFT_SUBJECT_INVALID", "Draft subject is invalid", 400);
  return derived;
}

function normalizeDraftInput(input, { append = false, db = null, subjectRules } = {}) {
  assertObject(input);
  rejectUnknownFields(input, append ? APPEND_FIELDS : CREATE_FIELDS);
  const requestId = normalizeRequestId(input.request_id);
  const actor = requiredText(input.actor, "DRAFT_ACTOR_INVALID", "Draft actor is invalid", MAX_ACTOR_LENGTH);
  const to = normalizeRecipientList(input.to, "to", { required: true });
  const cc = normalizeRecipientList(input.cc, "cc");
  const bcc = normalizeRecipientList(input.bcc, "bcc");
  const htmlBody = requiredText(input.html_body, "DRAFT_BODY_INVALID", "Draft html_body is invalid", MAX_BODY_LENGTH, { trim: false, allowLineBreaks: true });
  const mode = normalizeMode(input.mode);
  const replyToApiMid = optionalText(input.reply_to_api_mid, "DRAFT_REPLY_TARGET_INVALID", "Draft reply_to_api_mid is invalid", MAX_REPLY_TARGET_LENGTH);
  const replyTargetRfcMessageId = optionalText(input.reply_target_rfc_message_id, "DRAFT_REPLY_TARGET_INVALID", "Draft reply_target_rfc_message_id is invalid", MAX_REPLY_TARGET_LENGTH);
  const attachments = normalizeAttachments(input.attachments);

  if (mode === "new" && (replyToApiMid || replyTargetRfcMessageId)) {
    throw draftError("DRAFT_REPLY_TARGET_INVALID", "New drafts cannot have a reply target", 400);
  }
  if (mode !== "new" && !replyToApiMid) {
    throw draftError("DRAFT_REPLY_TARGET_REQUIRED", `${mode} drafts require reply_to_api_mid`, 400);
  }
  const subject = resolveDraftSubject({ db, value: input.subject, mode, replyToApiMid }, subjectRules);
  const expectedRevisionId = append ? normalizeRevisionId(input.expected_revision_id, "expected_revision_id") : null;

  return {
    request_id: requestId,
    actor,
    to,
    cc,
    bcc,
    subject,
    html_body: htmlBody,
    mode,
    reply_to_api_mid: replyToApiMid,
    reply_target_rfc_message_id: replyTargetRfcMessageId,
    attachments,
    expected_revision_id: expectedRevisionId,
  };
}

function signDraftContent(request, withInstalledMailSignature, normalizeAuthoredHtml) {
  const signed = withInstalledMailSignature(request.html_body);
  const html = normalizeAuthoredHtml(signed);
  if (html.length > MAX_BODY_LENGTH) {
    throw draftError("DRAFT_BODY_INVALID", "Draft body with signature is too long", 400);
  }
  return { ...request, html_body: html };
}

function looksLikeLocalFilePath(value) {
  if (typeof value !== "string") return false;
  const candidate = value.trim();
  if (!candidate) return false;
  return LOCAL_PATH_SEPARATOR_PATTERN.test(candidate) || LOCAL_FILE_EXTENSION_PATTERN.test(candidate);
}

function attachmentReferenceMessage(value, reason) {
  const preview = typeof value === "string"
    ? value.replace(/\s+/gu, " ").trim().slice(0, ATTACHMENT_REFERENCE_PREVIEW_LENGTH)
    : "";
  const quoted = preview ? ` "${preview}"` : "";
  const subject = looksLikeLocalFilePath(value)
    ? `The value${quoted} looks like a local filesystem path`
    : `${reason}${preview ? `:${quoted}` : ""}`;
  return `${subject}. ${ACCEPTED_ATTACHMENT_FORMS}`;
}

function sanitizeFilename(value, fallback) {
  if (typeof value !== "string") return fallback;
  const parts = value.replace(/[\u0000-\u001F\u007F-\u009F]/gu, "").split(/[\\/]/u);
  const filename = parts.at(-1)?.trim() || fallback;
  if (filename === "." || filename === "..") return fallback;
  return filename.slice(0, MAX_FILENAME_LENGTH) || fallback;
}

function parseJson(value, fallback) {
  if (typeof value !== "string") return fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed;
  } catch {
    return fallback;
  }
}

function publicEventPayload(value) {
  if (Array.isArray(value)) return value.map(publicEventPayload);
  if (!value || typeof value !== "object") return value;
  const forbidden = new Set(["absolute_path", "file_path", "object_key", "path", "staging_path", "temporary_path", "token", "password", "secret", "cookie", "sid"]);
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !forbidden.has(key.toLowerCase()))
    .map(([key, child]) => [key, publicEventPayload(child)]));
}

export function createMailDraftServiceUseCase({
  db,
  clock = () => Date.now(),
  idempotencyStore = null,
  // Injected collaborators (adapters). The legacy facade wires them.
  createOperationIdempotencyAdapter,
  RESOURCE_BLOCK_REASONS,
  resolveManagedResource,
  resourceReaderFor,
  canInheritDraftSubject,
  deriveReplySubjectFromTarget,
  replySubjectDrift,
  REPLY_SUBJECT_REQUIRED,
  REPLY_SUBJECT_REQUIRED_MESSAGE,
  SUBJECT_BREAKS_THREAD,
  SUBJECT_BREAKS_THREAD_REFUSED,
  registerEmailAttachmentResource,
  withInstalledMailSignature,
  normalizeAuthoredHtml = (html) => html,
  isAgentHandoffCaller = () => false,
  isAttachmentResourceSpam = () => false,
  isReplyTargetSpam = () => false,
} = {}) {
  if (!db) throw new TypeError("Mail draft service requires db");
  for (const [name, value] of Object.entries({
    createOperationIdempotencyAdapter,
    resolveManagedResource,
    resourceReaderFor,
    canInheritDraftSubject,
    deriveReplySubjectFromTarget,
    replySubjectDrift,
    registerEmailAttachmentResource,
    withInstalledMailSignature,
  })) {
    if (typeof value !== "function") {
      throw new TypeError(`MailDraftServiceUseCase requires the ${name} collaborator`);
    }
  }
  const subjectRules = { canInheritDraftSubject, deriveReplySubjectFromTarget, REPLY_SUBJECT_REQUIRED, REPLY_SUBJECT_REQUIRED_MESSAGE };
  const idempotency = idempotencyStore || createOperationIdempotencyAdapter({ db, clock });

  function getDraftRow(draftId) {
    const row = db.prepare(`SELECT draft_id, version, current_revision_id, status,
        approved_revision_id, approved_content_hash, approval_expires_at, approval_confirmed_at,
        sent_api_mid, sent_rfc_message_id, last_error_code, last_error_at, created_at, updated_at
      FROM mail_drafts WHERE draft_id = ?`).get(draftId);
    if (!row) throw draftError("DRAFT_NOT_FOUND", "Draft is not available", 404);
    return row;
  }

  function getRevisionRow(revisionId) {
    const row = db.prepare(`SELECT revision_id, draft_id, revision_no, content_hash,
        to_json, cc_json, bcc_json, subject, html_body, mode,
        reply_to_api_mid, reply_target_rfc_message_id, created_by, created_at
      FROM mail_draft_revisions WHERE revision_id = ?`).get(revisionId);
    if (!row) throw draftError("DRAFT_REVISION_NOT_FOUND", "Draft revision is not available", 404);
    return row;
  }

  function getRevisionSummaryRow(revisionId) {
    const row = db.prepare(`SELECT revision_id, draft_id, revision_no, content_hash,
        to_json, cc_json, bcc_json, subject, mode,
        reply_to_api_mid, reply_target_rfc_message_id
      FROM mail_draft_revisions WHERE revision_id = ?`).get(revisionId);
    if (!row) throw draftError("DRAFT_REVISION_NOT_FOUND", "Draft revision is not available", 404);
    return row;
  }

  function attachmentRows(revisionId) {
    return db.prepare(`SELECT resource_id, filename, media_type, size, content_hash
      FROM mail_draft_revision_attachments WHERE revision_id = ? ORDER BY attachment_order ASC`).all(revisionId);
  }

  /**
   * A reply or forward that retypes its subject starts a second conversation in
   * Coremail's subject-keyed grouping, so the recipient sees two threads and our
   * own server-thread index can miss the message for an unbounded time.  The
   * caller cannot judge that from the CLI, so a drifting subject is refused here
   * instead of being downgraded to an advisory: keep the target's subject, or
   * start a deliberate `mode: "new"` message.  See ISS-048 C17.
   */
  function assertReplyTargetNotSpam(normalized) {
    if (!isAgentHandoffCaller() || !normalized.reply_to_api_mid) return;
    if (isReplyTargetSpam(db, normalized.reply_to_api_mid)) {
      throw draftError("SPAM_BLOCKED", "Refusing to draft a reply or forward targeting a spam email or thread", 403);
    }
  }

  function assertReplySubjectKeepsThread(normalized) {
    const drift = replySubjectDrift({
      db,
      mode: normalized.mode,
      subject: normalized.subject,
      replyTo: normalized.reply_to_api_mid,
    });
    if (!drift) return;
    throw draftError(SUBJECT_BREAKS_THREAD, SUBJECT_BREAKS_THREAD_REFUSED, 400, {
      mode: normalized.mode,
      target_subject: drift.targetSubject,
    });
  }

  function attachmentDto(row) {
    return {
      resource_id: row.resource_id,
      filename: sanitizeFilename(row.filename, row.resource_id),
      media_type: row.media_type || "application/octet-stream",
      size: row.size,
      content_hash: row.content_hash,
    };
  }

  function revisionDto(row) {
    if (!row) return null;
    return {
      schema_version: 1,
      revision_id: row.revision_id,
      draft_id: row.draft_id,
      revision_no: row.revision_no,
      content_hash: row.content_hash,
      to: parseJson(row.to_json, []),
      cc: parseJson(row.cc_json, []),
      bcc: parseJson(row.bcc_json, []),
      subject: row.subject,
      html_body: row.html_body,
      mode: row.mode,
      reply_to_api_mid: row.reply_to_api_mid || null,
      reply_target_rfc_message_id: row.reply_target_rfc_message_id || null,
      attachments: attachmentRows(row.revision_id).map(attachmentDto),
      created_by: row.created_by,
      created_at: row.created_at,
    };
  }

  function draftDto(row) {
    if (!row) throw draftError("DRAFT_NOT_FOUND", "Draft is not available", 404);
    return {
      schema_version: 1,
      draft_id: row.draft_id,
      version: row.version,
      status: row.status,
      current_revision_id: row.current_revision_id,
      current_revision: row.current_revision_id ? revisionDto(getRevisionRow(row.current_revision_id)) : null,
      approved_revision_id: row.approved_revision_id || null,
      approved_content_hash: row.approved_content_hash || null,
      approval_expires_at: row.approval_expires_at || null,
      approval_confirmed_at: row.approval_confirmed_at || null,
      sent_api_mid: row.sent_api_mid || null,
      sent_rfc_message_id: row.sent_rfc_message_id || null,
      last_error_code: row.last_error_code || null,
      last_error_at: row.last_error_at || null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  function draftSummaryDto(row) {
    if (!row) throw draftError("DRAFT_NOT_FOUND", "Draft is not available", 404);
    const revision = row.current_revision_id ? getRevisionSummaryRow(row.current_revision_id) : null;
    const attachmentCount = revision
      ? Number(db.prepare("SELECT COUNT(*) AS count FROM mail_draft_revision_attachments WHERE revision_id = ?").get(revision.revision_id)?.count || 0)
      : 0;
    return {
      schema_version: 1,
      draft_id: row.draft_id,
      version: row.version,
      status: row.status,
      current_revision_id: row.current_revision_id,
      subject: revision?.subject ?? null,
      to: parseJson(revision?.to_json, []),
      cc: parseJson(revision?.cc_json, []),
      bcc: parseJson(revision?.bcc_json, []),
      mode: revision?.mode ?? null,
      reply_to_api_mid: revision?.reply_to_api_mid || null,
      reply_target_rfc_message_id: revision?.reply_target_rfc_message_id || null,
      content_hash: revision?.content_hash || null,
      attachment_count: attachmentCount,
      approved_revision_id: row.approved_revision_id || null,
      approved_content_hash: row.approved_content_hash || null,
      approval_expires_at: row.approval_expires_at || null,
      approval_confirmed_at: row.approval_confirmed_at || null,
      sent_api_mid: row.sent_api_mid || null,
      sent_rfc_message_id: row.sent_rfc_message_id || null,
      last_error_code: row.last_error_code || null,
      last_error_at: row.last_error_at || null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  function eventDto(row) {
    return {
      schema_version: 1,
      event_id: row.event_id,
      draft_id: row.draft_id,
      revision_id: row.revision_id || null,
      event_type: row.event_type,
      payload_hash: row.payload_hash,
      payload: publicEventPayload(parseJson(row.payload_json, {})),
      actor: row.actor,
      created_at: row.created_at,
    };
  }

  function contentDescriptor(normalized, attachments) {
    return {
      schema_version: 1,
      to: normalized.to,
      cc: normalized.cc,
      bcc: normalized.bcc,
      subject: normalized.subject,
      html_body: normalized.html_body,
      mode: normalized.mode,
      reply_to_api_mid: normalized.reply_to_api_mid,
      reply_target_rfc_message_id: normalized.reply_target_rfc_message_id,
      attachments: attachments.map((attachment) => ({
        resource_id: attachment.resource_id,
        filename: attachment.filename,
        media_type: attachment.media_type,
        size: attachment.size,
        content_hash: attachment.content_hash,
      })),
    };
  }

  function contentHash(normalized, attachments) {
    return hashCanonical("mail-draft-content", 1, contentDescriptor(normalized, attachments));
  }

  function requestHash(operation, normalized, extra = {}) {
    return hashCanonical(`mail-draft-${operation}-request`, 1, {
      schema_version: 1,
      ...extra,
      request_id: normalized.request_id,
      actor: normalized.actor,
      to: normalized.to,
      cc: normalized.cc,
      bcc: normalized.bcc,
      subject: normalized.subject,
      html_body: normalized.html_body,
      mode: normalized.mode,
      reply_to_api_mid: normalized.reply_to_api_mid,
      reply_target_rfc_message_id: normalized.reply_target_rfc_message_id,
      attachments: normalized.attachments,
    });
  }

  function idempotencyKey(operation, requestId) {
    return `mail-draft:${operation}:${requestId}`;
  }

  function beginOperation(operation, normalized, extra = {}) {
    const operationId = idempotencyKey(operation, normalized.request_id);
    const state = idempotency.begin({
      operationId,
      operation: `mail_draft_${operation}`,
      requestHash: requestHash(operation, normalized, extra),
    });
    if (state.status === "replay") return state;
    if (state.status === "in_progress") throw draftError("IDEMPOTENCY_IN_PROGRESS", "Draft operation is already in progress", 409, undefined, true);
    return { ...state, operationId };
  }

  function tombstoneOperation(operationId) {
    try {
      idempotency.tombstone(operationId);
    } catch {
      // Preserve the original operation error when cleanup has already finished.
    }
  }

  /**
   * The attachment list a draft revision will be pinned to.
   *
   * This read used to test `storage_class === 'managed_object'` and select a
   * `size` column. Neither exists on the V2 table, so the guard matched nothing
   * and *every* attachment became unsavable -- a draft with an attachment could
   * not be saved at all, with an error about the attachment rather than about
   * the schema. The comparison now comes from the shared resource interface.
   */
  function resolveAttachmentRefs(resourceIds) {
    // Metadata only: pinning a revision needs the hash, media type and size, not
    // the bytes. The reader refuses byte access rather than pretending to have
    // a store.
    const resources = resourceReaderFor(db);
    return resourceIds.map((resourceId, index) => {
      if (isAgentHandoffCaller() && isAttachmentResourceSpam(db, resourceId)) {
        throw draftError("SPAM_BLOCKED", "Refusing to attach a spam email attachment in agent handoff mode", 403);
      }
      const resolved = resolveManagedResource(resources, resourceId);
      if (!resolved.ok) {
        if (resolved.reason === RESOURCE_BLOCK_REASONS.not_found) {
          throw draftError("DRAFT_ATTACHMENT_NOT_FOUND", attachmentReferenceMessage(resourceId, "Draft attachment reference was not found"), 404, { index, resource_id: resourceId });
        }
        throw draftError("DRAFT_ATTACHMENT_UNAVAILABLE", attachmentReferenceMessage(resourceId, "Draft attachment resource is unavailable"), 409, { index, resource_id: resourceId, next_action: resolved.next_action, reason: resolved.reason });
      }
      if (!RESOURCE_HASH_PATTERN.test(resolved.object_hash || "")
        || !Number.isSafeInteger(resolved.size_bytes)
        || resolved.size_bytes < 0) {
        throw draftError("DRAFT_ATTACHMENT_UNAVAILABLE", attachmentReferenceMessage(resourceId, "Draft attachment resource is unavailable"), 409, { index, resource_id: resourceId });
      }
      const sourceAttachment = db.prepare(`SELECT filename, mime_type, size
        FROM attachments WHERE resource_id = ? ORDER BY id ASC LIMIT 1`).get(resourceId);
      // An imported local file carries the name the user chose, which no
      // attachments row knows about. A resource shared by two imports keeps
      // its own display name, so the first filename found must not win.
      const filename = sanitizeFilename(
        resolved.display_name || sourceAttachment?.filename,
        resourceId,
      );
      const mediaType = resolved.media_type || sourceAttachment?.mime_type || "application/octet-stream";
      // `size` on the draft revision is the approved snapshot's size and stays
      // that name; only the resource column was renamed.
      return {
        resource_id: resolved.resource_id,
        filename,
        media_type: mediaType,
        size: resolved.size_bytes,
        content_hash: resolved.object_hash,
      };
    });
  }

  function insertRevision(normalized, { draftId, revisionId, revisionNo, attachments, createdAt }) {
    const descriptor = contentDescriptor(normalized, attachments);
    const hash = hashCanonical("mail-draft-content", 1, descriptor);
    db.prepare(`INSERT INTO mail_draft_revisions
      (revision_id, draft_id, revision_no, content_hash, to_json, cc_json, bcc_json,
       subject, html_body, mode, reply_to_api_mid, reply_target_rfc_message_id, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      revisionId,
      draftId,
      revisionNo,
      hash,
      stableStringify(normalized.to),
      stableStringify(normalized.cc),
      stableStringify(normalized.bcc),
      normalized.subject,
      normalized.html_body,
      normalized.mode,
      normalized.reply_to_api_mid,
      normalized.reply_target_rfc_message_id,
      normalized.actor,
      createdAt,
    );
    for (const [attachmentOrder, attachment] of attachments.entries()) {
      db.prepare(`INSERT INTO mail_draft_revision_attachments
        (revision_id, attachment_order, resource_id, filename, media_type, size, content_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
        revisionId,
        attachmentOrder,
        attachment.resource_id,
        attachment.filename,
        attachment.media_type,
        attachment.size,
        attachment.content_hash,
      );
    }
    return hash;
  }

  function insertEvent({ draftId, revisionId = null, eventType, payload, actor, createdAt }) {
    const eventId = newPublicId("de");
    const safePayload = publicEventPayload(payload);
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

  async function resolveDraftAttachmentRefs(input) {
    if (!input || !Array.isArray(input.attachments) || input.attachments.length === 0) return input;
    let changed = false;
    const resolved = [];
    for (const item of input.attachments) {
      const match = typeof item === "string" ? /^email_attachment:(\d+)$/.exec(item) : null;
      if (match) {
        const result = await registerEmailAttachmentResource({ db, attachmentId: Number(match[1]) });
        resolved.push(result.resource_id);
        changed = true;
      } else {
        resolved.push(item);
      }
    }
    return changed ? { ...input, attachments: resolved } : input;
  }

  // Look up the key before preparing any new attachment. A completed create
  // receipt records the original revision even if the draft was later edited.
  function findDraftCreation(requestId) {
    const operationId = idempotencyKey("create", normalizeRequestId(requestId));
    const existing = db.prepare(`SELECT response_json FROM workspace_operations
      WHERE scope_id = 'local' AND principal_id = 'local_user'
        AND kind = 'draft_write' AND action = 'create' AND request_key = ?`).get(operationId);
    if (!existing) return null;

    return (input) => {
      const attachments = input.attachments.map((item) => {
        const match = /^email_attachment:(\d+)$/u.exec(item);
        if (!match) return item;
        const linked = db.prepare("SELECT resource_id FROM attachments WHERE id = ?").get(Number(match[1]));
        if (!linked?.resource_id) throw draftError("IDEMPOTENCY_CONFLICT", "Draft request was already used with different attachments", 409);
        return linked.resource_id;
      });
      const originalSubject = existing.response_json && JSON.parse(existing.response_json)?.current_revision?.subject;
      const canInherit = ["reply", "threaded-forward"].includes(String(input.mode).trim().toLowerCase());
      const subject = canInherit && input.subject === undefined && originalSubject ? originalSubject : input.subject;
      const requested = normalizeDraftInput({ ...input, subject, attachments }, { db, subjectRules });
      const state = beginOperation("create", requested);
      if (state.status !== "replay" || !state.response?.revision_id) {
        throw draftError("IDEMPOTENCY_STATE_CONFLICT", "No completed draft receipt is available for this request", 409);
      }
      return state.response;
    };
  }

  async function createDraft(input = {}) {
    const resolved = await resolveDraftAttachmentRefs(input);
    const requestedContent = normalizeDraftInput(resolved, { db, subjectRules });
    assertReplyTargetNotSpam(requestedContent);
    assertReplySubjectKeepsThread(requestedContent);
    const state = beginOperation("create", requestedContent);
    if (state.status === "replay") return state.response;
    try {
      const normalized = signDraftContent(requestedContent, withInstalledMailSignature, normalizeAuthoredHtml);
      let response;
      db.transaction(() => {
        const createdAt = nowIso(clock);
        const draftId = newPublicId("dr");
        const revisionId = newPublicId("dv");
        const attachments = resolveAttachmentRefs(normalized.attachments);
        const contentHashValue = contentHash(normalized, attachments);
        db.prepare(`INSERT INTO mail_drafts
          (draft_id, version, status, created_at, updated_at)
          VALUES (?, 1, 'draft', ?, ?)`).run(draftId, createdAt, createdAt);
        insertRevision(normalized, { draftId, revisionId, revisionNo: 1, attachments, createdAt });
        db.prepare("UPDATE mail_drafts SET current_revision_id = ? WHERE draft_id = ?").run(revisionId, draftId);
        const eventId = insertEvent({
          draftId,
          revisionId,
          eventType: "created",
          payload: { revision_id: revisionId, revision_no: 1, content_hash: contentHashValue },
          actor: normalized.actor,
          createdAt,
        });
        response = {
          ...draftDto(getDraftRow(draftId)),
          request_id: normalized.request_id,
          revision_id: revisionId,
          revision_no: 1,
          event_id: eventId,
        };
        idempotency.complete(state.operationId, { response, resultId: draftId, resultType: "mail_draft" });
      })();
      return response;
    } catch (error) {
      tombstoneOperation(state.operationId);
      throw error;
    }
  }

  async function appendRevision(draftId, input = {}) {
    const normalizedDraftId = normalizeDraftId(draftId);
    const resolved = await resolveDraftAttachmentRefs(input);
    const requestedContent = normalizeDraftInput(resolved, { append: true, db, subjectRules });
    assertReplyTargetNotSpam(requestedContent);
    assertReplySubjectKeepsThread(requestedContent);
    const state = beginOperation("append", requestedContent, { draft_id: normalizedDraftId, expected_revision_id: requestedContent.expected_revision_id });
    if (state.status === "replay") return state.response;
    try {
      const normalized = signDraftContent(requestedContent, withInstalledMailSignature, normalizeAuthoredHtml);
      let response;
      db.transaction(() => {
        const target = getDraftRow(normalizedDraftId);
        if (!EDITABLE_STATUSES.has(target.status)) throw draftError("DRAFT_NOT_EDITABLE", "Draft cannot be edited in its current state", 409, { status: target.status });
        if (target.current_revision_id !== normalized.expected_revision_id) {
          throw draftError("DRAFT_REVISION_CONFLICT", "Draft revision is stale", 409, { current_revision_id: target.current_revision_id, current_version: target.version });
        }
        const createdAt = nowIso(clock);
        const attachments = resolveAttachmentRefs(normalized.attachments);
        const revisionId = newPublicId("dv");
        const revisionNo = target.version + 1;
        const contentHashValue = insertRevision(normalized, {
          draftId: normalizedDraftId,
          revisionId,
          revisionNo,
          attachments,
          createdAt,
        });
        const hasApprovalBinding = target.status === "awaiting_confirmation"
          || target.approved_revision_id !== null
          || target.approved_content_hash !== null
          || target.approval_expires_at !== null
          || target.approval_confirmed_at !== null;
        if (hasApprovalBinding) {
          insertEvent({
            draftId: normalizedDraftId,
            revisionId: target.current_revision_id,
            eventType: "confirmation_invalidated",
            payload: {
              previous_status: target.status,
              approved_revision_id: target.approved_revision_id,
              approved_content_hash: target.approved_content_hash,
              reason: "draft_revision_changed",
            },
            actor: normalized.actor,
            createdAt,
          });
        }
        db.prepare(`UPDATE mail_drafts SET version = ?, current_revision_id = ?, status = 'draft',
            approved_revision_id = NULL, approved_content_hash = NULL, approval_expires_at = NULL,
            approval_confirmed_at = NULL, updated_at = ? WHERE draft_id = ? AND version = ?
            AND current_revision_id = ?`).run(
          revisionNo,
          revisionId,
          createdAt,
          normalizedDraftId,
          target.version,
          normalized.expected_revision_id,
        );
        const eventId = insertEvent({
          draftId: normalizedDraftId,
          revisionId,
          eventType: "revised",
          payload: {
            previous_revision_id: target.current_revision_id,
            revision_id: revisionId,
            revision_no: revisionNo,
            content_hash: contentHashValue,
          },
          actor: normalized.actor,
          createdAt,
        });
        response = {
          ...draftDto(getDraftRow(normalizedDraftId)),
          request_id: normalized.request_id,
          revision_id: revisionId,
          revision_no: revisionNo,
          event_id: eventId,
        };
        idempotency.complete(state.operationId, { response, resultId: revisionId, resultType: "mail_draft_revision" });
      })();
      return response;
    } catch (error) {
      tombstoneOperation(state.operationId);
      throw error;
    }
  }

  function cancelDraft(draftId, options = {}) {
    assertObject(options, "Draft cancel input must be an object");
    const normalizedDraftId = normalizeDraftId(draftId);
    const actor = requiredText(options.actor, "DRAFT_ACTOR_INVALID", "Draft actor is invalid", MAX_ACTOR_LENGTH);
    const reason = optionalText(options.reason, "DRAFT_REASON_INVALID", "Draft reason is invalid", MAX_REASON_LENGTH);
    const target = getDraftRow(normalizedDraftId);
    if (target.status === "sending") {
      throw draftError("DRAFT_NOT_CANCELLABLE", "Draft cannot be cancelled while sending", 409, { status: target.status });
    }
    if (target.status === "cancelled") return draftDto(target);
    db.transaction(() => {
      const createdAt = nowIso(clock);
      const update = db.prepare(`UPDATE mail_drafts
        SET status = 'cancelled', version = version + 1, updated_at = ?
        WHERE draft_id = ? AND version = ?`).run(createdAt, normalizedDraftId, target.version);
      if (update.changes === 0) {
        throw draftError("DRAFT_CONFLICT", "Draft was updated by another operation", 409);
      }
      insertEvent({
        draftId: normalizedDraftId,
        revisionId: target.current_revision_id,
        eventType: "cancelled",
        payload: { reason: reason ?? null },
        actor,
        createdAt,
      });
    })();
    return draftDto(getDraftRow(normalizedDraftId));
  }

  function getDraft(draftId) {
    return draftDto(getDraftRow(normalizeDraftId(draftId)));
  }

  function getRevision(revisionId) {
    return revisionDto(getRevisionRow(normalizeRevisionId(revisionId)));
  }

  function listDrafts({ status = null, pageSize = 50, after = null } = {}) {
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) throw draftError("DRAFT_PAGE_SIZE_INVALID", "Draft page size is invalid", 400, { max: MAX_PAGE_SIZE });
    if (status !== null && status !== undefined && !STATUSES.has(status)) throw draftError("DRAFT_STATUS_INVALID", "Draft status is invalid", 400);
    let cursor = null;
    if (after !== null && after !== undefined) {
      if (!isPublicId(after, "dr")) throw draftError("DRAFT_CURSOR_INVALID", "Draft cursor is invalid", 400);
      cursor = after;
    }
    const limit = pageSize + 1;
    let rows;
    if (status === null || status === undefined) {
      rows = cursor
        ? db.prepare(`SELECT draft_id, version, current_revision_id, status,
            approved_revision_id, approved_content_hash, approval_expires_at, approval_confirmed_at,
            sent_api_mid, sent_rfc_message_id, last_error_code, last_error_at, created_at, updated_at
          FROM mail_drafts WHERE draft_id > ? ORDER BY draft_id ASC LIMIT ?`).all(cursor, limit)
        : db.prepare(`SELECT draft_id, version, current_revision_id, status,
            approved_revision_id, approved_content_hash, approval_expires_at, approval_confirmed_at,
            sent_api_mid, sent_rfc_message_id, last_error_code, last_error_at, created_at, updated_at
          FROM mail_drafts ORDER BY draft_id ASC LIMIT ?`).all(limit);
    } else {
      rows = cursor
        ? db.prepare(`SELECT draft_id, version, current_revision_id, status,
            approved_revision_id, approved_content_hash, approval_expires_at, approval_confirmed_at,
            sent_api_mid, sent_rfc_message_id, last_error_code, last_error_at, created_at, updated_at
          FROM mail_drafts WHERE status = ? AND draft_id > ? ORDER BY draft_id ASC LIMIT ?`).all(status, cursor, limit)
        : db.prepare(`SELECT draft_id, version, current_revision_id, status,
            approved_revision_id, approved_content_hash, approval_expires_at, approval_confirmed_at,
            sent_api_mid, sent_rfc_message_id, last_error_code, last_error_at, created_at, updated_at
          FROM mail_drafts WHERE status = ? ORDER BY draft_id ASC LIMIT ?`).all(status, limit);
    }
    const hasMore = rows.length > pageSize;
    const items = rows.slice(0, pageSize).map(draftSummaryDto);
    return { data: items, next_after: hasMore ? items.at(-1)?.draft_id || null : null };
  }

  function listEvents(draftId, { pageSize = 50, after = null } = {}) {
    const normalizedDraftId = normalizeDraftId(draftId);
    getDraftRow(normalizedDraftId);
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) throw draftError("DRAFT_PAGE_SIZE_INVALID", "Draft page size is invalid", 400, { max: MAX_PAGE_SIZE });
    let afterRowId = null;
    if (after !== null && after !== undefined) {
      if (!isPublicId(after, "de")) throw draftError("DRAFT_CURSOR_INVALID", "Draft event cursor is invalid", 400);
      afterRowId = db.prepare("SELECT rowid FROM mail_draft_events WHERE event_id = ? AND draft_id = ?").get(after, normalizedDraftId)?.rowid;
      if (!afterRowId) throw draftError("DRAFT_CURSOR_INVALID", "Draft event cursor is invalid", 400);
    }
    const rows = afterRowId === null
      ? db.prepare(`SELECT rowid, event_id, draft_id, revision_id, event_type, payload_hash, payload_json, actor, created_at
          FROM mail_draft_events WHERE draft_id = ? ORDER BY rowid DESC LIMIT ?`).all(normalizedDraftId, pageSize + 1)
      : db.prepare(`SELECT rowid, event_id, draft_id, revision_id, event_type, payload_hash, payload_json, actor, created_at
          FROM mail_draft_events WHERE draft_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT ?`).all(normalizedDraftId, afterRowId, pageSize + 1);
    const hasMore = rows.length > pageSize;
    const items = rows.slice(0, pageSize).map(eventDto);
    return { data: items, next_after: hasMore ? items.at(-1)?.event_id || null : null };
  }

  return Object.freeze({
    createDraft,
    findDraftCreation,
    getDraft,
    getRevision,
    listDrafts,
    appendRevision,
    cancelDraft,
    listEvents,
  });
}
