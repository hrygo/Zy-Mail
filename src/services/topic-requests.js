/**
 * The topic request contract, owned by neither entry point.
 *
 * These rules used to live inside `scripts/pipeline/topics.js`, under a header
 * comment claiming that "domain validation and persistence remain in the Context
 * service". They did not: `prevalidateRequest` alone decided what a valid
 * create, revise, link or unlink looks like -- kind, title and summary bounds,
 * the optimistic-concurrency version, and the shape and id prefix of a link
 * target. That is the domain, and leaving it in the CLI adapter is why the MCP
 * surface could not offer topics at all: the only way to expose them there was
 * to restate every rule in a tool definition, which is the arrangement item 12
 * exists to remove.
 *
 * What stays in the script is genuinely the script's: argv parsing, reading the
 * bounded JSON input file off disk, the envelope transport, and database wiring.
 * The MCP entry supplies the same request object directly and reaches these
 * functions by the same path, so a rule can no longer be true on one entry and
 * missing on the other.
 *
 * Moved verbatim. Every function here is the one that shipped, so the check
 * against the pre-move script compares implementations rather than an
 * intention.
 */
import { createAgentResult, safeErrorMessage } from "../cli/agent-result.js";
import { safeMigrationDiagnostic } from "../db/migrations/diagnostics.js";
import { TOPIC_INPUT_CONTRACTS } from "../contracts/input-fields.js";
import { isIdempotencyKey, isPublicId } from "../workspace/ids.js";

export const TOPIC_COMMAND = "topic";

/** The subcommands that mutate, which is what separates a write receipt from a read one. */
export const TOPIC_WRITE_COMMANDS = Object.freeze(["create", "revise", "link", "unlink"]);

export const TOPIC_KINDS = Object.freeze(["project", "topic"]);
export const TOPIC_STATUSES = Object.freeze(["active", "archived"]);

const SAFE_ERROR_MESSAGES = Object.freeze({
  TOPIC_ARGUMENT_INVALID: "topic command arguments are invalid",
  TOPIC_COMMAND_INVALID: "topic subcommand is invalid",
  TOPIC_INPUT_REQUIRED: "topic input file is required",
  TOPIC_INPUT_UNREADABLE: "topic input file could not be read",
  TOPIC_INPUT_SYMLINK: "topic input cannot be a symbolic link",
  TOPIC_INPUT_FORBIDDEN: "topic input path is outside the allowed workspace",
  TOPIC_INPUT_INVALID: "topic input must be a JSON object",
  TOPIC_INPUT_TOO_LARGE: "topic input exceeds the size limit",
  TOPIC_INPUT_UTF8_INVALID: "topic input must be UTF-8 JSON",
  TOPIC_INPUT_JSON_INVALID: "topic input is not valid JSON",
  TOPIC_ID_INVALID: "Context ID is invalid",
  TOPIC_EVENT_ID_INVALID: "Context event cursor is invalid",
  TOPIC_KIND_INVALID: "Context kind is invalid",
  TOPIC_STATUS_INVALID: "Context status is invalid",
  TOPIC_QUERY_INVALID: "Context query is invalid",
  TOPIC_LIMIT_INVALID: "Context page size is invalid",
  REQUEST_ID_INVALID: "Context request_id is invalid",
  ACTOR_INVALID: "Context actor is invalid",
  EXPECTED_VERSION_REQUIRED: "Context expected_version must be a positive integer",
  CONTEXT_REQUEST_ID_INVALID: "Context request_id is invalid",
  CONTEXT_ID_INVALID: "Context ID is invalid",
  CONTEXT_EXPECTED_VERSION_INVALID: "Context expected_version must be a positive integer",
  CONTEXT_PAGE_SIZE_INVALID: "Context page size is invalid",
  CONTEXT_ACTOR_INVALID: "Context actor is invalid",
  CONTEXT_REASON_INVALID: "Context reason is invalid",
  CONTEXT_KIND_INVALID: "Context kind is invalid",
  CONTEXT_STATUS_INVALID: "Context status is invalid",
  CONTEXT_TITLE_INVALID: "Context title is invalid",
  CONTEXT_SUMMARY_INVALID: "Context summary is invalid",
  CONTEXT_INPUT_INVALID: "Context create input is invalid",
  CONTEXT_REVISE_INPUT_INVALID: "Context revise input is invalid",
  CONTEXT_REVISE_EMPTY: "Context revise requires at least one changed field",
  CONTEXT_TARGET_INVALID: "Context target is invalid",
  CONTEXT_LINK_INPUT_INVALID: "Context link input is invalid",
  CONTEXT_UNLINK_INPUT_INVALID: "Context unlink input is invalid",
  CONTEXT_TIMELINE_INPUT_INVALID: "Context timeline input is invalid",
  CONTEXT_FILTERS_INVALID: "Context list filters are invalid",
  CONTEXT_QUERY_INVALID: "Context query is invalid",
  CONTEXT_NOT_FOUND: "Context is not available",
  CONTEXT_VERSION_CONFLICT: "Context version is stale",
  CONTEXT_TARGET_NOT_FOUND: "Context target is not available",
  CONTEXT_TARGET_ALREADY_LINKED: "Context target is already linked",
  CONTEXT_TARGET_LINK_NOT_FOUND: "Context target link is not available",
  CONTEXT_EVENT_CURSOR_INVALID: "Context event cursor is invalid",
  IDEMPOTENCY_IN_PROGRESS: "Context mutation is already in progress",
  DB_NOT_INITIALIZED: "Local database is not initialized; run zy-mail doctor",
  SQLITE_BUSY: "Database is busy; another operation may be in progress",
  SQLITE_LOCKED: "Database table is locked",
  EACCES: "Permission denied accessing local file or database",
  EPERM: "Operation not permitted by system permissions",
});

export class TopicRequestError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "TopicRequestError";
    this.code = code;
  }
}

export function topicSideEffects({ localRead = false, localWrite = false } = {}) {
  return {
    localRead,
    localWrite,
    remoteRead: false,
    remoteWrite: false,
    externalNotification: false,
    destructiveRemote: false,
  };
}

function requireInputObject(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TopicRequestError("TOPIC_INPUT_INVALID", "topic input must be a JSON object");
  }
  return input;
}

function assertKnownFields(input, allowed) {
  const unknown = Object.keys(input).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) throw new TopicRequestError("TOPIC_INPUT_INVALID", "topic input contains an unknown field");
}

function requireRequestMetadata(input) {
  // Published as an idempotency key (`^req_[A-Za-z0-9_-]{8,128}$`, any
  // UUID-shaped value), validated as a 26-character public id. Same defect as
  // the knowledge request layer, on the same write path.
  if (!isIdempotencyKey(input.request_id, "req")) throw new TopicRequestError("REQUEST_ID_INVALID", "Context request_id is invalid");
  if (typeof input.actor !== "string" || input.actor.trim() === "" || Array.from(input.actor.trim()).length > 128) {
    throw new TopicRequestError("ACTOR_INVALID", "Context actor is invalid");
  }
}

function validateText(input, field, { required = false, maximum, code, message }) {
  const value = input[field];
  if (value === undefined || value === null) {
    if (required) throw new TopicRequestError(code, message);
    return;
  }
  if (typeof value !== "string") throw new TopicRequestError(code, message);
  const normalized = value.trim();
  if ((required && normalized === "") || Array.from(normalized).length > maximum) {
    throw new TopicRequestError(code, message);
  }
}

export function prevalidateTopicRequest(subcommand, rawInput, contextId) {
  const input = requireInputObject(rawInput);
  if (subcommand === "create") {
    assertKnownFields(input, TOPIC_INPUT_CONTRACTS.create.allowed);
    requireRequestMetadata(input);
    if (!TOPIC_KINDS.includes(input.kind)) throw new TopicRequestError("CONTEXT_KIND_INVALID", "Context kind is invalid");
    validateText(input, "title", { required: true, maximum: 200, code: "CONTEXT_TITLE_INVALID", message: "Context title is invalid" });
    validateText(input, "summary", { maximum: 20_000, code: "CONTEXT_SUMMARY_INVALID", message: "Context summary is invalid" });
    validateText(input, "reason", { maximum: 1_000, code: "CONTEXT_REASON_INVALID", message: "Context reason is invalid" });
    return input;
  }

  if (Object.hasOwn(input, "context_id")) throw new TopicRequestError("TOPIC_INPUT_INVALID", "topic input contains an unknown field");
  if (subcommand === "revise") {
    assertKnownFields(input, TOPIC_INPUT_CONTRACTS.revise.allowed);
    requireRequestMetadata(input);
    if (!Number.isSafeInteger(input.expected_version) || input.expected_version < 1) {
      throw new TopicRequestError("EXPECTED_VERSION_REQUIRED", "Context expected_version must be a positive integer");
    }
    if (Object.hasOwn(input, "status") && !TOPIC_STATUSES.includes(input.status)) {
      throw new TopicRequestError("CONTEXT_STATUS_INVALID", "Context status is invalid");
    }
    validateText(input, "title", { required: Object.hasOwn(input, "title"), maximum: 200, code: "CONTEXT_TITLE_INVALID", message: "Context title is invalid" });
    validateText(input, "summary", { maximum: 20_000, code: "CONTEXT_SUMMARY_INVALID", message: "Context summary is invalid" });
    validateText(input, "reason", { maximum: 1_000, code: "CONTEXT_REASON_INVALID", message: "Context reason is invalid" });
    if (!Object.hasOwn(input, "title") && !Object.hasOwn(input, "summary") && !Object.hasOwn(input, "status")) {
      throw new TopicRequestError("CONTEXT_REVISE_EMPTY", "Context revise requires at least one changed field");
    }
  } else {
    assertKnownFields(input, TOPIC_INPUT_CONTRACTS[subcommand].allowed);
    requireRequestMetadata(input);
    if (!Number.isSafeInteger(input.expected_version) || input.expected_version < 1) {
      throw new TopicRequestError("EXPECTED_VERSION_REQUIRED", "Context expected_version must be a positive integer");
    }
    if (!input.target || typeof input.target !== "object" || Array.isArray(input.target)) {
      throw new TopicRequestError("CONTEXT_TARGET_INVALID", "Context target is invalid");
    }
    const targetFields = Object.keys(input.target);
    if (targetFields.some((key) => !["type", "id"].includes(key))) {
      throw new TopicRequestError("CONTEXT_TARGET_INVALID", "Context target is invalid");
    }
    const prefix = input.target.type === "situation" ? "sit" : input.target.type === "knowledge" ? "kn" : null;
    if (!prefix || !isPublicId(input.target.id, prefix)) {
      throw new TopicRequestError("CONTEXT_TARGET_INVALID", "Context target is invalid");
    }
    validateText(input, "reason", { maximum: 1_000, code: "CONTEXT_REASON_INVALID", message: "Context reason is invalid" });
  }
  return { ...input, context_id: contextId };
}

export function topicResultFor(subcommand, data) {
  const descriptors = {
    list: ["TOPIC_LIST_READY", "Contexts listed"],
    show: ["TOPIC_SHOW_READY", "Context loaded"],
    timeline: ["TOPIC_TIMELINE_READY", "Context timeline loaded"],
    create: ["TOPIC_CREATED", "Context created"],
    revise: ["TOPIC_REVISED", "Context revised"],
    link: ["TOPIC_LINKED", "Context target linked"],
    unlink: ["TOPIC_UNLINKED", "Context target unlinked"],
  };
  const [code, message] = descriptors[subcommand];
  const writes = TOPIC_WRITE_COMMANDS.includes(subcommand);
  return createAgentResult({
    command: TOPIC_COMMAND,
    code,
    message,
    data,
    sideEffects: topicSideEffects({ localRead: true, localWrite: writes }),
    retryable: false,
  });
}

export function safeTopicError(error) {
  const migration = safeMigrationDiagnostic(error);
  if (migration) {
    return Object.assign(new Error(migration.message), {
      code: migration.code,
      nextAction: migration.nextAction,
      retryable: migration.retryable,
    });
  }
  const rawCode = typeof error?.code === "string" && /^[A-Z][A-Z0-9_]+$/.test(error.code)
    ? error.code
    : "";
  const code = Object.hasOwn(SAFE_ERROR_MESSAGES, rawCode)
    ? rawCode
    : rawCode.startsWith("CONTEXT_") || rawCode === "IDEMPOTENCY_IN_PROGRESS"
      ? rawCode
      : "TOPIC_COMMAND_FAILED";
  const message = SAFE_ERROR_MESSAGES[code] || "Topic command failed";
  const safe = Object.assign(new Error(message), {
    code,
    retryable: Boolean(error?.retryable),
  });
  const details = {};
  if (error?.details && typeof error.details === "object") {
    for (const [k, v] of Object.entries(error.details)) {
      if (!["path", "absolute_path", "file_path", "password", "token", "cookie", "secret", "sid"].includes(k.toLowerCase())) {
        details[k] = v;
      }
    }
  }
  if (code === "TOPIC_COMMAND_FAILED") {
    details.cause_code = rawCode || error?.code || error?.name || "UNKNOWN_ERROR";
    details.cause_message = safeErrorMessage(error?.message || error || "Unknown error");
  }
  if (Object.keys(details).length > 0) safe.details = details;
  return safe;
}
