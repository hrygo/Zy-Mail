/**
 * Pure draft-approval request-shape validation, lifted out of the sidecar
 * route so the same rules govern every transport. No HTTP objects, no DB —
 * failures are ApplicationError with the same public code/status contract the
 * routes already return.
 */
import { applicationError } from "../errors.js";
import { isPublicId, isIdempotencyKey } from "../../domain/ids.js";

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 201;
export const STATUSES = new Set([
  "draft",
  "awaiting_confirmation",
  "sending",
  "sent",
  "sent_unverified",
  "failed",
  "cancelled",
]);

export const LIST_QUERY_FIELDS = new Set(["status", "page_size", "after"]);
export const EVENT_QUERY_FIELDS = new Set(["page_size", "after"]);

export const APPROVE_FIELDS = new Set(["expected_revision_id", "expected_content_hash", "force_approved"]);
export const REJECT_FIELDS = new Set();
export const REVOKE_FIELDS = new Set(["reason"]);
export const CONTENT_HASH_PATTERN = /^sha256:[a-f0-9]{64}$/u;
export const APPROVAL_TOKEN_PATTERN = /^zat_v1_[A-Za-z0-9_-]{32,}$/u;

export function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function assertQueryObject(query, allowed, message = "Mail draft query is invalid") {
  const prototype = query && typeof query === "object" && !Array.isArray(query)
    ? Object.getPrototypeOf(query)
    : null;
  const queryObject = prototype === Object.prototype
    || prototype === null
    || (prototype && Object.getPrototypeOf(prototype) === null);
  if (!queryObject) throw applicationError("DRAFT_QUERY_INVALID", message, 400);
  const keys = Reflect.ownKeys(query);
  const unknown = keys.filter((key) => typeof key !== "string" || !allowed.has(key));
  if (unknown.length > 0 || keys.some((key) => Array.isArray(query[key]))) {
    throw applicationError("DRAFT_QUERY_INVALID", message, 400);
  }
}

export function parsePageSize(value) {
  if (value === undefined) return DEFAULT_PAGE_SIZE;
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw applicationError("DRAFT_PAGE_SIZE_INVALID", "Draft page size is invalid", 400);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_PAGE_SIZE) {
    throw applicationError("DRAFT_PAGE_SIZE_INVALID", "Draft page size is invalid", 400);
  }
  return parsed;
}

export function parseListQuery(query) {
  assertQueryObject(query, LIST_QUERY_FIELDS);
  const status = query.status === undefined ? null : query.status;
  if (status !== null && !STATUSES.has(status)) {
    throw applicationError("DRAFT_STATUS_INVALID", "Draft status is invalid", 400);
  }
  const after = query.after === undefined ? null : query.after;
  if (after !== null && !isPublicId(after, "dr")) {
    throw applicationError("DRAFT_CURSOR_INVALID", "Draft cursor is invalid", 400);
  }
  return { status, pageSize: parsePageSize(query.page_size), after };
}

export function parseEventQuery(query) {
  assertQueryObject(query, EVENT_QUERY_FIELDS);
  const after = query.after === undefined ? null : query.after;
  if (after !== null && !isPublicId(after, "de")) {
    throw applicationError("DRAFT_CURSOR_INVALID", "Draft cursor is invalid", 400);
  }
  return { pageSize: parsePageSize(query.page_size), after };
}

export function assertNoQuery(query) {
  const prototype = query && typeof query === "object" && !Array.isArray(query)
    ? Object.getPrototypeOf(query)
    : null;
  const queryObject = prototype === Object.prototype
    || prototype === null
    || (prototype && Object.getPrototypeOf(prototype) === null);
  if (!queryObject || Reflect.ownKeys(query).length > 0) {
    throw applicationError("DRAFT_QUERY_INVALID", "Mail draft endpoint does not accept query fields", 400);
  }
}

export function parseDraftId(value) {
  if (!isPublicId(value, "dr")) throw applicationError("DRAFT_ID_INVALID", "Draft ID is invalid", 400);
  return value;
}

export function parseRevisionId(value) {
  if (!isPublicId(value, "dv")) throw applicationError("DRAFT_REVISION_ID_INVALID", "Draft revision ID is invalid", 400);
  return value;
}

export function parseApprovalRequestId(value) {
  // The caller chooses this id at preview time, so it is an idempotency key and
  // not one of the 26-char base32 ids this product mints. `zymail_preview_draft`
  // publishes the wider shape and the grants service accepts it, so validating
  // it as the minted shape here left an agent that followed its own tool schema
  // holding an approval nobody could open -- and therefore one nobody could
  // grant. The only test of this route minted its ids, which satisfy both
  // patterns, so it never saw the disagreement.
  if (!isIdempotencyKey(value, "req")) {
    throw applicationError("APPROVAL_REQUEST_ID_INVALID", "Approval request ID is invalid", 400);
  }
  return value;
}

/**
 * The approval click must name the exact revision and content it is approving.
 *
 * Without both, a page that was left open in a tab could approve whatever the
 * draft happens to contain several minutes later — after an agent revised it.
 */
export function assertApprovalBinding(body) {
  if (typeof body.expected_revision_id !== "string" || !isPublicId(body.expected_revision_id, "dv")) {
    throw applicationError("APPROVAL_BINDING_INVALID", "expected_revision_id is required to approve", 400);
  }
  if (typeof body.expected_content_hash !== "string" || !CONTENT_HASH_PATTERN.test(body.expected_content_hash)) {
    throw applicationError("APPROVAL_BINDING_INVALID", "expected_content_hash is required to approve", 400);
  }
  if (Object.hasOwn(body, "force_approved") && typeof body.force_approved !== "boolean") {
    throw applicationError("APPROVAL_INPUT_INVALID", "force_approved must be a boolean", 400);
  }
}

export function parseBody(body, allowed) {
  if (!isPlainObject(body)) throw applicationError("DRAFT_INPUT_INVALID", "Draft input is invalid", 400);
  const fields = Reflect.ownKeys(body);
  const unknown = fields.filter((key) => typeof key !== "string" || !allowed.has(key));
  if (unknown.length > 0) {
    throw applicationError("DRAFT_INPUT_INVALID", "Draft input contains unknown fields", 400, { fields: unknown });
  }
  return { ...body, actor: "local_user" };
}

export function parseActionBody(body, allowed) {
  if (!isPlainObject(body)) throw applicationError("DRAFT_INPUT_INVALID", "Draft input is invalid", 400);
  const fields = Reflect.ownKeys(body);
  const unknown = fields.filter((key) => typeof key !== "string" || !allowed.has(key));
  if (unknown.length > 0) {
    throw applicationError("DRAFT_INPUT_INVALID", "Draft input contains unknown fields", 400, { fields: unknown });
  }
  if (Object.hasOwn(body, "ttl_ms") && (!Number.isSafeInteger(body.ttl_ms)
    || body.ttl_ms <= 0 || body.ttl_ms > 24 * 60 * 60 * 1000)) {
    throw applicationError("DRAFT_TTL_INVALID", "Draft approval lifetime is invalid", 400);
  }
  if (Object.hasOwn(body, "force") && typeof body.force !== "boolean") {
    throw applicationError("DRAFT_INPUT_INVALID", "Draft input is invalid", 400);
  }
  if (Object.hasOwn(body, "approval_token")
    && (typeof body.approval_token !== "string" || !APPROVAL_TOKEN_PATTERN.test(body.approval_token))) {
    throw applicationError("DRAFT_APPROVAL_TOKEN_INVALID", "Approval token is invalid", 400);
  }
  return { ...body };
}
