/**
 * The knowledge error contract, owned by neither entry point.
 *
 * A model decides whether to retry from three things it can read without
 * guessing: a stable code, the HTTP status the entry answered with, and a next
 * action. Those three travel together in `error.schema.json`, and they are
 * decided here rather than in each entry, because the alternative is what the
 * old code did -- one entry retrying on a conflict while another reported it as
 * a permanent failure.
 *
 * The second half of this module is the part that matters most. An error is the
 * one message guaranteed to be read, quoted into a prompt and pasted into a
 * ticket, so the catalogue supplies the text and nothing else does. A caller may
 * hand `KnowledgeError` a message; it is dropped on the floor. Paths, SQL,
 * stack frames and the body that provoked the failure never reach here, because
 * once they are in the payload they are already outside the process.
 */
import { redactText } from "../install/result.js";

/**
 * code -> how the entry answers, and what the caller should do next.
 *
 * `next_action` values are the ones `error.schema.json` enumerates. A code that
 * is not in this table is treated as an internal fault and collapsed to
 * COMMAND_FAILED, because an unrecognised code would otherwise reach a model as
 * an invitation to retry something that is not retryable.
 */
export const KNOWLEDGE_ERROR_CATALOG = Object.freeze({
  DAILY_KNOWLEDGE_INELIGIBLE:Object.freeze({http_status:422,retryable:false,next_action:'none',message:'Daily knowledge proposal does not meet the verified source, scope, lifetime or reuse conditions'}),
  KNOWLEDGE_DEDUP_INCOMPLETE:Object.freeze({http_status:409,retryable:false,next_action:'repair_index',message:'Knowledge deduplication could not confirm complete coverage; this proposal was skipped'}),
  INVALID_ARGUMENT: Object.freeze({
    http_status: 422,
    retryable: false,
    next_action: "none",
    message: "Knowledge request arguments are invalid",
  }),
  PAYLOAD_TOO_LARGE: Object.freeze({
    http_status: 413,
    retryable: false,
    next_action: "none",
    message: "Knowledge request exceeds the size limit",
  }),
  CAPABILITY_DENIED: Object.freeze({
    http_status: 403,
    retryable: false,
    next_action: "request_authorization",
    message: "Knowledge capability is not authorized for this scope",
  }),
  OBJECT_NOT_AVAILABLE: Object.freeze({
    http_status: 404,
    retryable: false,
    next_action: "none",
    message: "Knowledge object is not available",
  }),
  REVISION_CONFLICT: Object.freeze({
    http_status: 409,
    retryable: false,
    next_action: "read_current_and_rebase",
    message: "Knowledge entry was modified by someone else",
  }),
  IDEMPOTENCY_CONFLICT: Object.freeze({
    http_status: 409,
    retryable: false,
    next_action: "none",
    message: "Knowledge request id was already used with different input",
  }),
  IDEMPOTENCY_IN_PROGRESS: Object.freeze({
    http_status: 409,
    retryable: true,
    next_action: "retry_same_request",
    message: "Knowledge request is already in progress",
  }),
  SOURCE_LOCATOR_INVALID: Object.freeze({
    http_status: 422, retryable: false, next_action: "fix_locator",
    message: "Knowledge source locator is invalid",
  }),
  SOURCE_KIND_UNSUPPORTED: Object.freeze({
    http_status: 422, retryable: false, next_action: "fix_locator",
    message: "Knowledge source kind is unsupported",
  }),
  SOURCE_NOT_AVAILABLE: Object.freeze({
    http_status: 422,
    retryable: false,
    next_action: "repair_source",
    message: "Knowledge source is not available",
  }),
  SOURCE_FINGERPRINT_MISMATCH: Object.freeze({
    http_status: 409,
    retryable: false,
    next_action: "repair_source",
    message: "Knowledge source no longer matches the captured fingerprint",
  }),
  SENSITIVITY_DOWNGRADE_FORBIDDEN: Object.freeze({
    http_status: 422,
    retryable: false,
    next_action: "none",
    message: "Knowledge sensitivity cannot be lowered",
  }),
  ATTACHMENT_SENSITIVITY_CONFLICT: Object.freeze({
    http_status: 409,
    retryable: false,
    next_action: "none",
    message: "These bytes are already registered below the requested sensitivity. Select a different attachment that meets the requirement.",
  }),
  DAILY_CAPTURE_LIMIT: Object.freeze({
    http_status: 422,
    retryable: false,
    next_action: "none",
    message: "Daily knowledge capture limit reached",
  }),
  CURSOR_STALE: Object.freeze({
    http_status: 409,
    retryable: false,
    next_action: "refresh_cursor",
    message: "Knowledge cursor is stale",
  }),
  INDEX_UNAVAILABLE: Object.freeze({
    http_status: 503,
    retryable: false,
    next_action: "repair_index",
    message: "Knowledge index is unavailable",
  }),
  UNKNOWN_EXTERNAL_EFFECT: Object.freeze({
    http_status: 409,
    retryable: false,
    next_action: "reconcile_effect",
    message: "Knowledge operation effect is unknown and must be reconciled",
  }),
  OPERATION_FENCED: Object.freeze({
    http_status: 409,
    retryable: false,
    next_action: "read_current_and_rebase",
    message: "Knowledge operation lease was lost and its result was not recorded",
  }),
  MIGRATION_REQUIRED: Object.freeze({
    http_status: 409,
    retryable: false,
    next_action: "run_migration",
    message: "Knowledge migration is required before this request can proceed",
  }),
  COMMAND_FAILED: Object.freeze({
    http_status: 500,
    retryable: false,
    next_action: "none",
    message: "Knowledge command failed",
  }),
});

/** Identifiers `error.schema.json` allows in `details`. Nothing else may appear. */
const SAFE_DETAIL_KEYS = Object.freeze([
  "entry_id",
  "current_revision_id",
  "operation_id",
  "retry_after_ms",
  "missing_fields",
  "unexpected_fields",
  "invalid_fields",
]);

const ABSOLUTE_PATH = /(^|[\s("'=`])(?:\/(?:Users|home|private\/var|var\/folders|tmp|opt|usr\/local)\/|[A-Za-z]:[\\/])[^\s"'`,;)]*/g;
const STACK_FRAME = /\n\s*at\s+[^\n]*/g;
const SQL_HINT = /\b(?:SELECT|INSERT|UPDATE|DELETE|FROM|JOIN|WHERE)\b[\s\S]*$/i;

export class KnowledgeError extends Error {
  /**
   * `options.message` is accepted and deliberately discarded.
   *
   * Call sites naturally reach for it -- they have the offending text in hand
   * and it seems helpful. Passing it here would put request content into every
   * log, prompt and ticket that prints this error. The catalogue decides the
   * text; a call site that needs to say more belongs in the protected log,
   * correlated by request id.
   */
  constructor(code, { message: _ignored, details = {}, cause } = {}) {
    const entry = KNOWLEDGE_ERROR_CATALOG[code] || KNOWLEDGE_ERROR_CATALOG.COMMAND_FAILED;
    super(entry.message, cause ? { cause } : undefined);
    this.name = "KnowledgeError";
    this.code = KNOWLEDGE_ERROR_CATALOG[code] ? code : "COMMAND_FAILED";
    this.details = details;
  }

  get httpStatus() {
    return (KNOWLEDGE_ERROR_CATALOG[this.code] || KNOWLEDGE_ERROR_CATALOG.COMMAND_FAILED).http_status;
  }

  get retryable() {
    return (KNOWLEDGE_ERROR_CATALOG[this.code] || KNOWLEDGE_ERROR_CATALOG.COMMAND_FAILED).retryable;
  }

  get nextAction() {
    return (KNOWLEDGE_ERROR_CATALOG[this.code] || KNOWLEDGE_ERROR_CATALOG.COMMAND_FAILED).next_action;
  }
}

/** The catalogue code for anything thrown, or COMMAND_FAILED when unrecognised. */
export function knowledgeErrorCode(error) {
  const code = typeof error?.code === "string" ? error.code : "";
  return Object.hasOwn(KNOWLEDGE_ERROR_CATALOG, code) ? code : "COMMAND_FAILED";
}

/**
 * Reduce arbitrary text to something safe to show a model.
 *
 * Used for the rare internal failure whose message is already the only clue
 * available. Even then: credentials are redacted, filesystem paths and stack
 * frames are cut, and anything from the first SQL keyword onwards is dropped --
 * a query fragment is exactly the kind of thing that leaks schema and content.
 */
export function safeKnowledgeErrorMessage(error) {
  const raw = typeof error?.message === "string" && error.message ? error.message : "command failed";
  return redactText(raw)
    .replace(STACK_FRAME, "")
    .replace(ABSOLUTE_PATH, "$1[path]")
    .replace(SQL_HINT, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500) || "command failed";
}

function safeDetails(details, authorized) {
  if (!authorized || !details || typeof details !== "object") return {};
  const result = {};
  for (const key of SAFE_DETAIL_KEYS) {
    const value = details[key];
    if (value === undefined || value === null) continue;
    if (["missing_fields", "unexpected_fields", "invalid_fields"].includes(key)) {
      if (Array.isArray(value)) result[key] = value.filter(item => typeof item === "string" && /^[a-z_]{1,32}$/.test(item)).slice(0, 16);
      continue;
    }
    if (key === "retry_after_ms") {
      if (Number.isInteger(value) && value >= 0) result[key] = value;
      continue;
    }
    if (typeof value === "string" && /^[A-Za-z][A-Za-z0-9_-]{2,127}$/.test(value)) result[key] = value;
  }
  return result;
}

/**
 * Build the `error.schema.json` payload.
 *
 * `authorized` is not cosmetic. Entry, revision and operation identifiers are
 * safe only for a caller that can already see the object; handing them to one
 * that cannot would turn a 403 into an existence oracle. So the identifiers are
 * dropped unless the entry has already established the authority.
 */
export function knowledgeErrorPayload(error, { authorized = false } = {}) {
  const code = knowledgeErrorCode(error);
  const entry = KNOWLEDGE_ERROR_CATALOG[code];
  return {
    code,
    message: entry.message,
    retryable: entry.retryable,
    next_action: entry.next_action,
    details: safeDetails(error?.details, authorized),
  };
}

/** The `{ schema_version: 2, error }` envelope every tool returns on failure. */
export function toolErrorResult(error, { authorized = false } = {}) {
  return { schema_version: 2, error: knowledgeErrorPayload(error, { authorized }) };
}

/** The status an entry answers with. Unknown failures are a 500, never a 200. */
export function httpStatusForKnowledgeError(error) {
  return (KNOWLEDGE_ERROR_CATALOG[knowledgeErrorCode(error)] || KNOWLEDGE_ERROR_CATALOG.COMMAND_FAILED).http_status;
}

export { SAFE_DETAIL_KEYS };
