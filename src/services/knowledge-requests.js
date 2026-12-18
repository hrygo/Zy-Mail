/**
 * The knowledge request contract, owned by neither entry point.
 *
 * The same move as `topic-requests`, for the same reason. Knowledge create and
 * revise decide here what a valid request is -- which fields a direct entry
 * accepts, that a revision must name the one it expects to replace, that the
 * request id and actor are present and well formed. That validation sat in
 * `scripts/pipeline/knowledge.js`, so the MCP entry could not offer knowledge
 * writes without restating all of it in a tool definition.
 *
 * The redaction table moves with it for a second reason: it is the policy that
 * decides which error codes may cross the process boundary with their message
 * intact and which collapse into a generic one. A model decides whether to retry
 * from that code, so the policy cannot be one entry's private table.
 *
 * Moved verbatim; every function here is the one that shipped.
 */
import { createAgentResult, safeErrorMessage } from "../cli/agent-result.js";
import { safeMigrationDiagnostic } from "../db/migrations/diagnostics.js";
import { isIdempotencyKey, isPublicId } from "../workspace/ids.js";

export const KNOWLEDGE_COMMAND = "knowledge";

/** The subcommands that mutate. A receipt for any other one must not claim a write. */
export const KNOWLEDGE_WRITE_COMMANDS = Object.freeze(["create", "revise"]);

const SAFE_ERROR_MESSAGES = Object.freeze({
  KNOWLEDGE_ARGUMENT_INVALID: "knowledge command arguments are invalid",
  KNOWLEDGE_COMMAND_INVALID: "knowledge subcommand is invalid",
  KNOWLEDGE_INPUT_REQUIRED: "knowledge input file is required",
  KNOWLEDGE_INPUT_UNREADABLE: "knowledge input file could not be read",
  KNOWLEDGE_INPUT_SYMLINK: "knowledge input cannot be a symbolic link",
  KNOWLEDGE_INPUT_INVALID: "knowledge input must be a JSON object",
  KNOWLEDGE_INPUT_TOO_LARGE: "knowledge input exceeds the size limit",
  KNOWLEDGE_INPUT_UTF8_INVALID: "knowledge input must be UTF-8 JSON",
  KNOWLEDGE_INPUT_JSON_INVALID: "knowledge input is not valid JSON",
  KNOWLEDGE_ID_INVALID: "knowledge entry ID is invalid",
  KNOWLEDGE_REVISION_ID_INVALID: "knowledge revision ID is invalid",
  REQUEST_ID_INVALID: "knowledge request_id is invalid",
  ACTOR_INVALID: "knowledge actor is invalid",
  EXPECTED_REVISION_REQUIRED: "knowledge expected revision is required",
  EXPECTED_REVISION_INVALID: "knowledge expected revision is invalid",
  KNOWLEDGE_ENTRY_NOT_FOUND: "Knowledge entry is not available",
  KNOWLEDGE_REVISION_NOT_FOUND: "Knowledge revision is not available",
  REVISION_CONFLICT: "Direct knowledge entry revision is stale",
  KNOWLEDGE_REVISION_DUPLICATE: "The same direct knowledge revision already exists",
  IDEMPOTENCY_CONFLICT: "Knowledge request was already used with different input",
  IDEMPOTENCY_IN_PROGRESS: "Knowledge request is already in progress",
  DIRECT_ENTRY_NOT_WRITABLE: "Knowledge entry is not writable",
  DIRECT_KIND_INVALID: "Direct knowledge kind is invalid",
  DIRECT_INPUT_INVALID: "Direct knowledge input is invalid",
  DIRECT_SOURCE_REFS_INVALID: "Direct knowledge source references are invalid",
  DIRECT_PARAGRAPHS_INVALID: "Direct knowledge paragraphs are invalid",
  DIRECT_PARAGRAPH_INVALID: "Direct knowledge paragraph is invalid",
  DIRECT_PARAGRAPH_KIND_INVALID: "Direct knowledge paragraph kind is invalid",
  DIRECT_PARAGRAPH_TEXT_INVALID: "Direct knowledge paragraph text is invalid",
  DIRECT_PARAGRAPH_SOURCES_INVALID: "Direct knowledge paragraph sources are invalid",
  DIRECT_PARAGRAPH_SOURCE_INVALID: "Direct knowledge paragraph source is invalid",
  DIRECT_PARAGRAPH_SOURCE_REQUIRED: "A quote paragraph requires a source reference",
  DIRECT_SOURCE_RESOLUTION_INVALID: "Direct knowledge source resolution is invalid",
  DIRECT_SOURCE_DUPLICATE: "Direct knowledge source resolution contains a duplicate",
  SOURCE_REF_INVALID: "Knowledge source reference is invalid",
  SOURCE_REF_DUPLICATE: "Knowledge source reference is duplicated",
  SOURCE_REF_NOT_FOUND: "Knowledge source reference was not found",
  SOURCE_REF_AMBIGUOUS: "Knowledge source reference is ambiguous",
  INVALID_SENSITIVITY: "Knowledge sensitivity is invalid",
  SENSITIVITY_REQUIRED: "Knowledge sensitivity is required",
  PAGE_SIZE_INVALID: "Knowledge page size is invalid",
  PAGE_TOKEN_INVALID: "Knowledge entry cursor is invalid",
});

export class KnowledgeRequestError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "KnowledgeRequestError";
    this.code = code;
  }
}

export function knowledgeSideEffects({ localRead = false, localWrite = false } = {}) {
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
    throw new KnowledgeRequestError("KNOWLEDGE_INPUT_INVALID", "knowledge input must be a JSON object");
  }
  return input;
}

export function prevalidateKnowledgeRequest(subcommand, rawInput) {
  const input = requireInputObject(rawInput);
  if (subcommand === "find") {
    const hasQuery = (typeof input.title === "string" && input.title.trim() !== "")
      || (typeof input.claim === "string" && input.claim.trim() !== "")
      || (typeof input.body_markdown === "string" && input.body_markdown.trim() !== "")
      || (typeof input.query === "string" && input.query.trim() !== "");
    if (!hasQuery) {
      throw new KnowledgeRequestError("DIRECT_INPUT_INVALID", "knowledge find input must contain at least title, claim, or body_markdown");
    }
    return input;
  }
  // `request_id` is published as an idempotency key — `^req_[A-Za-z0-9_-]{8,128}$`,
  // described as accepting any UUID-shaped value. Validating it as a public id
  // demanded 26 base32 characters and so rejected the very ids the schema
  // invites, on a write path, after the request had been composed.
  if (!isIdempotencyKey(input.request_id, "req")) throw new KnowledgeRequestError("REQUEST_ID_INVALID", "knowledge request_id is invalid");
  if (typeof input.actor !== "string" || input.actor.trim() === "") throw new KnowledgeRequestError("ACTOR_INVALID", "knowledge actor is invalid");
  if (subcommand === "revise") {
    if (input.expected_revision_id !== undefined
      && input.expected_revision !== undefined
      && input.expected_revision_id !== input.expected_revision) {
      throw new KnowledgeRequestError("EXPECTED_REVISION_INVALID", "knowledge expected revision is invalid");
    }
    const expected = input.expected_revision_id ?? input.expected_revision;
    if (!isPublicId(expected, "kr")) throw new KnowledgeRequestError("EXPECTED_REVISION_REQUIRED", "knowledge expected revision is required");
  }
  return input;
}

export function knowledgeResultFor(subcommand, data) {
  const descriptors = {
    list: ["KNOWLEDGE_LIST_READY", "Knowledge entries listed"],
    show: ["KNOWLEDGE_SHOW_READY", "Knowledge entry loaded"],
    revision: ["KNOWLEDGE_REVISION_READY", "Knowledge revision loaded"],
    create: ["KNOWLEDGE_CREATED", "Knowledge entry created"],
    revise: ["KNOWLEDGE_REVISED", "Knowledge revision created"],
    find: ["KNOWLEDGE_CANDIDATES_READY", "Knowledge candidates found"],
  };
  const [code, message] = descriptors[subcommand];
  return createAgentResult({
    command: KNOWLEDGE_COMMAND,
    code,
    message,
    data,
    sideEffects: knowledgeSideEffects({ localRead: true, localWrite: KNOWLEDGE_WRITE_COMMANDS.includes(subcommand) }),
    retryable: false,
  });
}

export function safeKnowledgeError(error) {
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
  const code = Object.hasOwn(SAFE_ERROR_MESSAGES, rawCode) ? rawCode : "KNOWLEDGE_COMMAND_FAILED";
  const message = SAFE_ERROR_MESSAGES[code] || "Knowledge command failed";
  const safe = Object.assign(new Error(message), {
    code,
    retryable: code === "IDEMPOTENCY_IN_PROGRESS" || Boolean(error?.retryable),
  });
  const details = {};
  if (error?.details && typeof error.details === "object") {
    for (const [k, v] of Object.entries(error.details)) {
      if (!["path", "absolute_path", "file_path", "password", "token", "cookie", "secret", "sid"].includes(k.toLowerCase())) {
        details[k] = v;
      }
    }
  }
  if (code === "KNOWLEDGE_COMMAND_FAILED") {
    details.cause_code = rawCode || error?.code || error?.name || "UNKNOWN_ERROR";
    details.cause_message = safeErrorMessage(error?.message || error || "Unknown error");
  }
  if (Object.keys(details).length > 0) safe.details = details;
  return safe;
}
