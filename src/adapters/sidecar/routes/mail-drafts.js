import { newPublicId, isIdempotencyKey, isPublicId } from "../../../workspace/ids.js";
import { WorkspaceError } from "../../../workspace/errors.js";

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 201;
const STATUSES = new Set([
  "draft",
  "awaiting_confirmation",
  "sending",
  "sent",
  "sent_unverified",
  "failed",
  "cancelled",
]);

const CREATE_FIELDS = new Set([
  "request_id",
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

const APPEND_FIELDS = new Set([...CREATE_FIELDS, "expected_revision_id"]);
const CANCEL_FIELDS = new Set(["actor", "reason"]);
const LIST_QUERY_FIELDS = new Set(["status", "page_size", "after"]);
const EVENT_QUERY_FIELDS = new Set(["page_size", "after"]);
const PREVIEW_FIELDS = new Set(["ttl_ms"]);
const SEND_FIELDS = new Set(["approval_token", "force"]);
const VERIFY_FIELDS = new Set();
const RESOLVE_UNVERIFIED_FIELDS = new Set(["resolution"]);
// A human decision carries only what proves the page is looking at the same
// bytes the agent previewed. Identity is not among them: `approved_by` comes
// from the validated local session, so a client that sets it is rejected
// rather than trusted.
const APPROVE_FIELDS = new Set(["expected_revision_id", "expected_content_hash", "force_approved"]);
const REJECT_FIELDS = new Set();
const REVOKE_FIELDS = new Set(["reason"]);
const CONTENT_HASH_PATTERN = /^sha256:[a-f0-9]{64}$/u;
const APPROVAL_TOKEN_PATTERN = /^zat_v1_[A-Za-z0-9_-]{32,}$/u;
const SAFE_IDENTIFIER = /^[A-Za-z0-9@._:+<>=-]{1,512}$/u;
const SAFE_FAILURE = /^[A-Za-z0-9_.:-]{1,120}$/u;
// Attachment failure reasons are stable, filename-free codes (see ISS-048 C5/C11), so they are
// safe to surface in the WebUI: they tell a human which step failed without leaking paths.
const SAFE_REASON = /^[A-Z][A-Z0-9_]{0,40}$/u;

const SUMMARY_FIELDS = [
  "schema_version",
  "draft_id",
  "version",
  "status",
  "current_revision_id",
  "subject",
  "to",
  "cc",
  "bcc",
  "mode",
  "reply_to_api_mid",
  "reply_target_rfc_message_id",
  "content_hash",
  "attachment_count",
  "approved_revision_id",
  "approved_content_hash",
  "approval_expires_at",
  "approval_confirmed_at",
  "sent_api_mid",
  "sent_rfc_message_id",
  "last_error_code",
  "last_error_at",
  "created_at",
  "updated_at",
];

function routeError(code, message, status = 400, details, retryable = false) {
  return new WorkspaceError(code, message, { status, details, retryable });
}

function requestId() {
  return newPublicId("req");
}

function sendError(reply, error) {
  const value = error instanceof WorkspaceError
    ? error
    : routeError("MAIL_DRAFT_INTERNAL_ERROR", "Mail draft operation failed", 500, undefined, true);
  const id = requestId();
  return reply
    .code(value.status || 500)
    .header("Cache-Control", "no-store")
    .header("X-Request-Id", id)
    .send(value.toPublic(id));
}

function sendSuccess(reply, body, status = 200) {
  return reply.code(status).header("Cache-Control", "no-store").send(body);
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertQueryObject(query, allowed, message = "Mail draft query is invalid") {
  const prototype = query && typeof query === "object" && !Array.isArray(query)
    ? Object.getPrototypeOf(query)
    : null;
  const queryObject = prototype === Object.prototype
    || prototype === null
    || (prototype && Object.getPrototypeOf(prototype) === null);
  if (!queryObject) throw routeError("DRAFT_QUERY_INVALID", message, 400);
  const keys = Reflect.ownKeys(query);
  const unknown = keys.filter((key) => typeof key !== "string" || !allowed.has(key));
  if (unknown.length > 0 || keys.some((key) => Array.isArray(query[key]))) {
    throw routeError("DRAFT_QUERY_INVALID", message, 400);
  }
}

function parsePageSize(value) {
  if (value === undefined) return DEFAULT_PAGE_SIZE;
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw routeError("DRAFT_PAGE_SIZE_INVALID", "Draft page size is invalid", 400);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_PAGE_SIZE) {
    throw routeError("DRAFT_PAGE_SIZE_INVALID", "Draft page size is invalid", 400);
  }
  return parsed;
}

function parseListQuery(query) {
  assertQueryObject(query, LIST_QUERY_FIELDS);
  const status = query.status === undefined ? null : query.status;
  if (status !== null && !STATUSES.has(status)) {
    throw routeError("DRAFT_STATUS_INVALID", "Draft status is invalid", 400);
  }
  const after = query.after === undefined ? null : query.after;
  if (after !== null && !isPublicId(after, "dr")) {
    throw routeError("DRAFT_CURSOR_INVALID", "Draft cursor is invalid", 400);
  }
  return { status, pageSize: parsePageSize(query.page_size), after };
}

function parseEventQuery(query) {
  assertQueryObject(query, EVENT_QUERY_FIELDS);
  const after = query.after === undefined ? null : query.after;
  if (after !== null && !isPublicId(after, "de")) {
    throw routeError("DRAFT_CURSOR_INVALID", "Draft cursor is invalid", 400);
  }
  return { pageSize: parsePageSize(query.page_size), after };
}

function assertNoQuery(query) {
  const prototype = query && typeof query === "object" && !Array.isArray(query)
    ? Object.getPrototypeOf(query)
    : null;
  const queryObject = prototype === Object.prototype
    || prototype === null
    || (prototype && Object.getPrototypeOf(prototype) === null);
  if (!queryObject || Reflect.ownKeys(query).length > 0) {
    throw routeError("DRAFT_QUERY_INVALID", "Mail draft endpoint does not accept query fields", 400);
  }
}

function parseDraftId(value) {
  if (!isPublicId(value, "dr")) throw routeError("DRAFT_ID_INVALID", "Draft ID is invalid", 400);
  return value;
}

function parseRevisionId(value) {
  if (!isPublicId(value, "dv")) throw routeError("DRAFT_REVISION_ID_INVALID", "Draft revision ID is invalid", 400);
  return value;
}

function parseApprovalRequestId(value) {
  // The caller chooses this id at preview time, so it is an idempotency key and
  // not one of the 26-char base32 ids this product mints. `zymail_preview_draft`
  // publishes the wider shape and the grants service accepts it, so validating
  // it as the minted shape here left an agent that followed its own tool schema
  // holding an approval nobody could open -- and therefore one nobody could
  // grant. The only test of this route minted its ids, which satisfy both
  // patterns, so it never saw the disagreement.
  if (!isIdempotencyKey(value, "req")) {
    throw routeError("APPROVAL_REQUEST_ID_INVALID", "Approval request ID is invalid", 400);
  }
  return value;
}

/**
 * The approval click must name the exact revision and content it is approving.
 *
 * Without both, a page that was left open in a tab could approve whatever the
 * draft happens to contain several minutes later — after an agent revised it.
 */
function assertApprovalBinding(body) {
  if (typeof body.expected_revision_id !== "string" || !isPublicId(body.expected_revision_id, "dv")) {
    throw routeError("APPROVAL_BINDING_INVALID", "expected_revision_id is required to approve", 400);
  }
  if (typeof body.expected_content_hash !== "string" || !CONTENT_HASH_PATTERN.test(body.expected_content_hash)) {
    throw routeError("APPROVAL_BINDING_INVALID", "expected_content_hash is required to approve", 400);
  }
  if (Object.hasOwn(body, "force_approved") && typeof body.force_approved !== "boolean") {
    throw routeError("APPROVAL_INPUT_INVALID", "force_approved must be a boolean", 400);
  }
}

/**
 * Project an approval record for the browser.
 *
 * `policy_fingerprint` is excluded on purpose: it is a digest of the private
 * protected-recipient list, and the page has no use for it that would be worth
 * handing the digest to a renderer.
 */
function publicApprovalRequest(value) {
  if (!isPlainObject(value)) {
    throw routeError("MAIL_DRAFT_INTERNAL_ERROR", "Approval request is unavailable", 500, undefined, true);
  }
  const result = {};
  for (const field of [
    "approval_request_id",
    "draft_id",
    "revision_id",
    "content_hash",
    "requested_actor",
    "purpose",
    "status",
    "created_at",
    "expires_at",
    "approved_at",
    "approved_by",
    "force_approved",
    "consumed_delivery_id",
    "content_digest",
    "force_required",
    "binding_current",
    "expired",
    "actionable",
    "confirmation_channel",
  ]) {
    if (Object.hasOwn(value, field) && value[field] !== undefined) result[field] = value[field];
  }
  if (Object.hasOwn(value, "preview")) result.preview = publicPreviewSummary(value.preview);
  return result;
}

function parseBody(body, allowed) {
  if (!isPlainObject(body)) throw routeError("DRAFT_INPUT_INVALID", "Draft input is invalid", 400);
  const fields = Reflect.ownKeys(body);
  const unknown = fields.filter((key) => typeof key !== "string" || !allowed.has(key));
  if (unknown.length > 0) {
    throw routeError("DRAFT_INPUT_INVALID", "Draft input contains unknown fields", 400, { fields: unknown });
  }
  return { ...body, actor: "local_user" };
}

function parseActionBody(body, allowed) {
  if (!isPlainObject(body)) throw routeError("DRAFT_INPUT_INVALID", "Draft input is invalid", 400);
  const fields = Reflect.ownKeys(body);
  const unknown = fields.filter((key) => typeof key !== "string" || !allowed.has(key));
  if (unknown.length > 0) {
    throw routeError("DRAFT_INPUT_INVALID", "Draft input contains unknown fields", 400, { fields: unknown });
  }
  if (Object.hasOwn(body, "ttl_ms") && (!Number.isSafeInteger(body.ttl_ms)
    || body.ttl_ms <= 0 || body.ttl_ms > 24 * 60 * 60 * 1000)) {
    throw routeError("DRAFT_TTL_INVALID", "Draft approval lifetime is invalid", 400);
  }
  if (Object.hasOwn(body, "force") && typeof body.force !== "boolean") {
    throw routeError("DRAFT_INPUT_INVALID", "Draft input is invalid", 400);
  }
  if (Object.hasOwn(body, "approval_token")
    && (typeof body.approval_token !== "string" || !APPROVAL_TOKEN_PATTERN.test(body.approval_token))) {
    throw routeError("DRAFT_APPROVAL_TOKEN_INVALID", "Approval token is invalid", 400);
  }
  return { ...body };
}

function guardMutation(request, reply) {
  const fetchSite = request.headers["sec-fetch-site"];
  const origin = request.headers.origin;
  if (request.headers["x-zymail-ui"] !== "1" || fetchSite !== "same-origin" || !origin) {
    return sendError(reply, routeError("SAME_ORIGIN_REQUIRED", "Mail draft mutations require a same-origin request", 403));
  }
  if (origin !== `http://${request.headers.host}`) {
    return sendError(reply, routeError("SAME_ORIGIN_REQUIRED", "Mail draft mutations require a same-origin request", 403));
  }
  const contentType = typeof request.headers["content-type"] === "string"
    ? request.headers["content-type"].split(";", 1)[0].trim().toLowerCase()
    : "";
  if (contentType !== "application/json") {
    return sendError(reply, routeError("CONTENT_TYPE_INVALID", "Mail draft mutations require JSON", 415));
  }
  return null;
}

function publicSummary(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(SUMMARY_FIELDS
    .filter((field) => Object.hasOwn(value, field))
    .map((field) => [field, value[field]]));
}

// The mail draft service already builds the field-mapped, path-free public DTO;
// mirror the other public* mappers by enforcing the contract at the route boundary.
function publicDraft(value) {
  if (!isPlainObject(value)) {
    throw routeError("MAIL_DRAFT_INTERNAL_ERROR", "Mail draft is unavailable", 500, undefined, true);
  }
  return value;
}

function publicList(result) {
  if (!result || typeof result !== "object" || !Array.isArray(result.data)) {
    throw routeError("MAIL_DRAFT_INTERNAL_ERROR", "Mail draft list is unavailable", 500, undefined, true);
  }
  return {
    data: result.data.map(publicSummary),
    next_after: result.next_after ?? null,
  };
}

function publicFilename(value) {
  if (typeof value !== "string") return null;
  const candidate = value
    .replace(/[\u0000-\u001F\u007F-\u009F]/gu, "")
    .split(/[\\/]/u)
    .at(-1)
    ?.trim();
  if (!candidate || candidate === "." || candidate === "..") return null;
  return candidate.slice(0, 255);
}

const PREVIEW_SUMMARY_FIELDS = [
  "to",
  "cc",
  "bcc",
  "subject",
  "html",
  "attachments",
  "mode",
  "reply_to",
];

function publicPreviewSummary(value) {
  if (!isPlainObject(value)) return {};
  const result = {};
  for (const field of PREVIEW_SUMMARY_FIELDS) {
    if (!Object.hasOwn(value, field)) continue;
    if (field === "attachments") {
      if (!Array.isArray(value[field])) continue;
      result.attachments = value[field].map((attachment) => {
        if (typeof attachment === "string") return publicFilename(attachment);
        if (!isPlainObject(attachment)) return null;
        const safe = {};
        const filename = publicFilename(attachment.filename);
        if (filename !== null) safe.filename = filename;
        if (Number.isSafeInteger(attachment.size) && attachment.size >= 0) safe.size = attachment.size;
        if (typeof attachment.media_type === "string"
          && attachment.media_type.length <= 255
          && !/[\u0000-\u001F\u007F-\u009F]/u.test(attachment.media_type)) {
          safe.media_type = attachment.media_type;
        }
        return safe;
      }).filter(Boolean);
      continue;
    }
    if (field === "to" || field === "cc" || field === "bcc") {
      if (Array.isArray(value[field]) && value[field].every((item) => typeof item === "string")) {
        result[field] = [...value[field]];
      }
      continue;
    }
    if (field === "subject" || field === "html" || field === "mode" || field === "reply_to") {
      if (typeof value[field] === "string") result[field] = value[field];
    }
  }
  return result;
}

function publicPreview(value) {
  if (!isPlainObject(value)) {
    throw routeError("MAIL_DRAFT_INTERNAL_ERROR", "Mail draft preview is unavailable", 500, undefined, true);
  }
  const result = {};
  for (const field of [
    "draft_id",
    "status",
    "revision_id",
    "content_hash",
    "content_digest",
    "expires_at",
    "approval_expires_at",
    "force_required",
  ]) {
    if (!Object.hasOwn(value, field)) continue;
    if (field === "draft_id" || field === "revision_id") {
      const prefix = field === "draft_id" ? "dr" : "dv";
      if (typeof value[field] === "string" && isPublicId(value[field], prefix)) result[field] = value[field];
      continue;
    }
    result[field] = value[field];
  }
  if (Object.hasOwn(value, "approval_token") && typeof value.approval_token === "string") {
    result.approval_token = value.approval_token;
  }
  if (Object.hasOwn(value, "preview")) result.preview = publicPreviewSummary(value.preview);
  return result;
}

function publicReplyTarget(value) {
  if (!isPlainObject(value)) return null;
  const emailId = Number(value.email_id);
  if (!Number.isSafeInteger(emailId) || emailId < 1) return null;
  const relatedPendingCount = Number(value.related_pending_count);
  return {
    email_id: emailId,
    related_pending_count: Number.isSafeInteger(relatedPendingCount) && relatedPendingCount >= 0
      ? relatedPendingCount
      : 0,
    ambiguous: value.ambiguous === true,
  };
}

function publicDelivery(value) {
  if (!isPlainObject(value)) {
    throw routeError("MAIL_DRAFT_INTERNAL_ERROR", "Mail draft delivery result is unavailable", 500, undefined, true);
  }
  const result = {};
  for (const field of [
    "draft_id",
    "revision_id",
    "status",
    "server_accepted",
    "sent_api_mid",
    "sent_rfc_message_id",
    "last_error_code",
  ]) {
    if (!Object.hasOwn(value, field)) continue;
    if (field === "draft_id" || field === "revision_id") {
      const prefix = field === "draft_id" ? "dr" : "dv";
      result[field] = typeof value[field] === "string" && isPublicId(value[field], prefix) ? value[field] : null;
      continue;
    }
    if (field === "sent_api_mid" || field === "sent_rfc_message_id") {
      result[field] = typeof value[field] === "string" && SAFE_IDENTIFIER.test(value[field]) ? value[field] : null;
      continue;
    }
    if (field === "server_accepted") {
      result[field] = value[field] === true;
      continue;
    }
    if (field === "last_error_code") {
      result[field] = typeof value[field] === "string" && SAFE_FAILURE.test(value[field]) ? value[field] : null;
      continue;
    }
    result[field] = value[field];
  }
  // A settled reply target keeps its actions untouched. Surface the leftover
  // pending count so the send receipt points at the exact source work that
  // still needs an explicit done/skip decision.
  if (Object.hasOwn(value, "reply_target")) {
    result.reply_target = publicReplyTarget(value.reply_target);
  }
  if (isPlainObject(value.verification)) {
    result.verification = {
      ok: Boolean(value.verification.ok),
      attempts: Number.isSafeInteger(value.verification.attempts) && value.verification.attempts >= 0
        ? value.verification.attempts
        : 0,
      failures: Array.isArray(value.verification.failures)
        ? value.verification.failures.filter((item) => typeof item === "string" && SAFE_FAILURE.test(item)).slice(0, 12)
        : [],
    };
  }
  if (isPlainObject(value.attachment_materialization)) {
    const materialization = value.attachment_materialization;
    result.attachment_materialization = {
      status: materialization.status === "ready" ? "ready" : "pending",
      total: Number.isSafeInteger(materialization.total) && materialization.total >= 0 ? materialization.total : 0,
      materialized: Number.isSafeInteger(materialization.materialized) && materialization.materialized >= 0
        ? materialization.materialized
        : 0,
      pending_count: Number.isSafeInteger(materialization.pending_count) && materialization.pending_count >= 0
        ? materialization.pending_count
        : Array.isArray(materialization.pending) ? materialization.pending.length : 0,
      error_count: Number.isSafeInteger(materialization.error_count) && materialization.error_count >= 0
        ? materialization.error_count
        : Array.isArray(materialization.errors) ? materialization.errors.length : 0,
      reasons: Array.isArray(materialization.reasons)
        ? materialization.reasons.filter((item) => typeof item === "string" && SAFE_REASON.test(item)).slice(0, 12)
        : [],
    };
  }
  return result;
}

export async function mailDraftRoutes(app, {
  mailDraftService,
  approvalService,
  deliveryService,
  sessionService,
  approvalGrantsService = null,
  reconcileDraftDelivery = null,
  resolveUnverifiedDraft = null,
} = {}) {
  if (!mailDraftService
    || typeof mailDraftService.listDrafts !== "function"
    || typeof mailDraftService.getDraft !== "function"
    || typeof mailDraftService.getRevision !== "function"
    || typeof mailDraftService.listEvents !== "function"
    || typeof mailDraftService.createDraft !== "function"
    || typeof mailDraftService.appendRevision !== "function"
    || typeof mailDraftService.cancelDraft !== "function") {
    throw new TypeError("Mail draft routes require mailDraftService");
  }
  if (!approvalService || typeof approvalService.preview !== "function") {
    throw new TypeError("Mail draft routes require approvalService");
  }
  if (!deliveryService || typeof deliveryService.confirmAndSend !== "function") {
    throw new TypeError("Mail draft routes require deliveryService");
  }
  if (!sessionService || typeof sessionService.validateHost !== "function" || typeof sessionService.authenticate !== "function") {
    throw new TypeError("Mail draft routes require sessionService");
  }
  if (!approvalGrantsService
    || typeof approvalGrantsService.getRequest !== "function"
    || typeof approvalGrantsService.describeRequest !== "function"
    || typeof approvalGrantsService.listForReview !== "function"
    || typeof approvalGrantsService.approveFromLocalUi !== "function"
    || typeof approvalGrantsService.rejectFromLocalUi !== "function"
    || typeof approvalGrantsService.revokeForDraft !== "function") {
    throw new TypeError("Mail draft routes require approvalGrantsService");
  }

  app.addHook("onRequest", async (request, reply) => {
    try {
      const hostResult = sessionService.validateHost(request.headers.host);
      if (!hostResult?.ok) {
        return sendError(reply, routeError("INVALID_HOST", "Request host is not an actual local listener", 403));
      }
      const session = sessionService.authenticate(request);
      if (!session?.ok) {
        const status = session?.code === "INVALID_HOST" ? 403 : 401;
        const code = status === 403 ? "INVALID_HOST" : "LOCAL_SESSION_REQUIRED";
        return sendError(reply, routeError(code, "A valid local session is required", status));
      }
      request.mailDraftSession = session;
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/api/mail-drafts", async (request, reply) => {
    try {
      return sendSuccess(reply, publicList(mailDraftService.listDrafts(parseListQuery(request.query))));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/api/mail-drafts/revisions/:revision_id", async (request, reply) => {
    try {
      assertNoQuery(request.query);
      return sendSuccess(reply, mailDraftService.getRevision(parseRevisionId(request.params.revision_id)));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/api/mail-drafts/:draft_id/events", async (request, reply) => {
    try {
      const draftId = parseDraftId(request.params.draft_id);
      return sendSuccess(reply, mailDraftService.listEvents(draftId, parseEventQuery(request.query)));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/api/mail-drafts/:draft_id", async (request, reply) => {
    try {
      assertNoQuery(request.query);
      return sendSuccess(reply, mailDraftService.getDraft(parseDraftId(request.params.draft_id)));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/mail-drafts", async (request, reply) => {
    const guard = guardMutation(request, reply);
    if (guard) return guard;
    try {
      return sendSuccess(reply, await mailDraftService.createDraft(parseBody(request.body, CREATE_FIELDS)), 201);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/mail-drafts/:draft_id/revisions", async (request, reply) => {
    const guard = guardMutation(request, reply);
    if (guard) return guard;
    try {
      const draftId = parseDraftId(request.params.draft_id);
      return sendSuccess(reply, await mailDraftService.appendRevision(draftId, parseBody(request.body, APPEND_FIELDS)));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/mail-drafts/:draft_id/cancel", async (request, reply) => {
    const guard = guardMutation(request, reply);
    if (guard) return guard;
    try {
      const draftId = parseDraftId(request.params.draft_id);
      const draft = await mailDraftService.cancelDraft(draftId, parseBody(request.body, CANCEL_FIELDS));
      return sendSuccess(reply, publicDraft(draft));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/mail-drafts/:draft_id/preview", async (request, reply) => {
    const guard = guardMutation(request, reply);
    if (guard) return guard;
    try {
      const draftId = parseDraftId(request.params.draft_id);
      const body = parseActionBody(request.body, PREVIEW_FIELDS);
      const result = await approvalService.preview({
        draft_id: draftId,
        actor: "local_user",
        ...(body.ttl_ms === undefined ? {} : { ttl_ms: body.ttl_ms }),
      });
      return sendSuccess(reply, publicPreview(result));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/mail-drafts/:draft_id/send", async (request, reply) => {
    const guard = guardMutation(request, reply);
    if (guard) return guard;
    try {
      const draftId = parseDraftId(request.params.draft_id);
      const body = parseActionBody(request.body, SEND_FIELDS);
      const result = await deliveryService.confirmAndSend({
        draft_id: draftId,
        actor: "local_user",
        approval_token: body.approval_token,
        ...(body.force === undefined ? {} : { force: body.force }),
      });
      return sendSuccess(reply, publicDelivery(result));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/mail-drafts/:draft_id/verify", async (request, reply) => {
    const guard = guardMutation(request, reply);
    if (guard) return guard;
    try {
      const draftId = parseDraftId(request.params.draft_id);
      parseActionBody(request.body, VERIFY_FIELDS);
      if (typeof reconcileDraftDelivery !== "function") {
        throw routeError("DRAFT_VERIFY_UNAVAILABLE", "Mail draft verification is not available", 503);
      }
      const result = await reconcileDraftDelivery({ draftId });
      return sendSuccess(reply, publicDelivery(result));
    } catch (error) {
      if (error instanceof WorkspaceError) return sendError(reply, error);
      if (error && typeof error.code === "string" && Number.isInteger(error.status)) {
        return sendError(reply, routeError(error.code, error.message || "Mail draft verification failed", error.status, error.details ?? undefined));
      }
      return sendError(reply, error);
    }
  });

  app.post("/api/mail-drafts/:draft_id/resolve-unverified", async (request, reply) => {
    const guard = guardMutation(request, reply);
    if (guard) return guard;
    try {
      const draftId = parseDraftId(request.params.draft_id);
      const body = parseActionBody(request.body, RESOLVE_UNVERIFIED_FIELDS);
      if (typeof body.resolution !== "string" || !["confirm_sent", "mark_failed", "dismiss"].includes(body.resolution)) {
        throw routeError("DRAFT_RESOLUTION_INVALID", "resolution must be confirm_sent, mark_failed, or dismiss", 400);
      }
      if (typeof resolveUnverifiedDraft !== "function") {
        throw routeError("DRAFT_RESOLVE_UNAVAILABLE", "Mail draft unverified resolution is not available", 503);
      }
      const result = await resolveUnverifiedDraft({ draftId, resolution: body.resolution });
      return sendSuccess(reply, publicDelivery(result));
    } catch (error) {
      if (error instanceof WorkspaceError) return sendError(reply, error);
      if (error && typeof error.code === "string" && Number.isInteger(error.status)) {
        return sendError(reply, routeError(error.code, error.message || "Mail draft resolution failed", error.status, error.details ?? undefined));
      }
      return sendError(reply, error);
    }
  });

  /**
   * The human approval surface for Agent-initiated sends.
   *
   * These routes grant permission and nothing else. There is no "approve and
   * send" button here on purpose: an agent asks for approval, a person grants
   * it, and the send happens in a later turn as a separate, auditable act.
   * Fusing the two would put the irreversible step behind the same click that
   * records consent, which is the combination this design exists to prevent.
   */
  app.get("/api/mail-drafts/:draft_id/approval-requests", async (request, reply) => {
    try {
      const draftId = parseDraftId(request.params.draft_id);
      assertNoQuery(request.query);
      return sendSuccess(reply, {
        data: approvalGrantsService.listForReview(draftId).map(publicApprovalRequest),
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get("/api/mail-drafts/:draft_id/approval-requests/:request_id", async (request, reply) => {
    try {
      const draftId = parseDraftId(request.params.draft_id);
      assertNoQuery(request.query);
      const requestId = parseApprovalRequestId(request.params.request_id);
      const record = approvalGrantsService.describeRequest(requestId);
      if (record.draft_id !== draftId) {
        throw routeError("APPROVAL_CONTENT_MISMATCH", "Approval request does not belong to this draft", 409);
      }
      return sendSuccess(reply, publicApprovalRequest(record));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/mail-drafts/:draft_id/approval-requests/:request_id/approve", async (request, reply) => {
    const guard = guardMutation(request, reply);
    if (guard) return guard;
    try {
      const draftId = parseDraftId(request.params.draft_id);
      const requestId = parseApprovalRequestId(request.params.request_id);
      const body = parseActionBody(request.body, APPROVE_FIELDS);
      assertApprovalBinding(body);
      approvalGrantsService.approveFromLocalUi({
        request_id: requestId,
        draft_id: draftId,
        expected_revision_id: body.expected_revision_id,
        expected_content_hash: body.expected_content_hash,
        force_approved: body.force_approved === true,
        // From the validated local session, never from the request body.
        approved_by: "local_user",
      });
      return sendSuccess(reply, {
        ...publicApprovalRequest(approvalGrantsService.describeRequest(requestId)),
        // Stated plainly so the page never implies that clicking this button
        // sent the mail.
        next_action: "The draft is approved. Return to the original chat and confirm that the agent should send it.",
        sent: false,
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/api/mail-drafts/:draft_id/approval-requests/:request_id/reject", async (request, reply) => {
    const guard = guardMutation(request, reply);
    if (guard) return guard;
    try {
      const draftId = parseDraftId(request.params.draft_id);
      const requestId = parseApprovalRequestId(request.params.request_id);
      parseActionBody(request.body, REJECT_FIELDS);
      approvalGrantsService.rejectFromLocalUi({
        request_id: requestId,
        draft_id: draftId,
        approved_by: "local_user",
      });
      return sendSuccess(reply, publicApprovalRequest(approvalGrantsService.describeRequest(requestId)));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // Registered under a literal "revoke" segment rather than `:request_id`,
  // so it revokes a draft's approvals instead of parsing "revoke" as an ID.
  app.post("/api/mail-drafts/:draft_id/approval-requests/revoke", async (request, reply) => {
    const guard = guardMutation(request, reply);
    if (guard) return guard;
    try {
      const draftId = parseDraftId(request.params.draft_id);
      const body = parseActionBody(request.body, REVOKE_FIELDS);
      const revoked = approvalGrantsService.revokeForDraft(draftId, {
        actor: "local_user",
        reason: typeof body.reason === "string" && body.reason !== "" ? body.reason : "revoked_by_user",
      });
      return sendSuccess(reply, {
        draft_id: draftId,
        revoked: Number.isSafeInteger(revoked?.revoked) ? revoked.revoked : 0,
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
