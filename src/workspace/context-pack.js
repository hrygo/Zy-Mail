import { isAgentHandoffCaller } from "../domain/agent-handoff/cli-command-policy.js";
import { isEmailSpam, isThreadSpam } from "../services/agent-spam-guard.js";
import { WorkspaceError } from "./errors.js";
import { isKnowledgeEntryId, isPublicId } from "./ids.js";
import { toPublicSensitivity } from "./sensitivity.js";

const SELECTOR_FIELDS = Object.freeze([
  "email_id",
  "thread_id",
  "situation_id",
  "knowledge_entry_ids",
  "context_id",
]);

const ALLOWED_FIELDS = new Set([
  ...SELECTOR_FIELDS,
  "principal",
  "scope_id",
  "include_attachments",
  "max_chars",
  "max_emails",
  "max_chars_total",
  "max_knowledge_entries",
  "max_knowledge_chars",
]);

const DEFAULT_MAX_CHARS = 8_000;
const HARD_MAX_CHARS = 20_000;
const DEFAULT_MAX_EMAILS = 20;
const HARD_MAX_EMAILS = 100;
const DEFAULT_MAX_CHARS_TOTAL = 32_000;
const HARD_MAX_CHARS_TOTAL = 200_000;
const DEFAULT_MAX_KNOWLEDGE_ENTRIES = 10;
const HARD_MAX_KNOWLEDGE_ENTRIES = 20;
const DEFAULT_MAX_KNOWLEDGE_CHARS = 32_000;
const HARD_MAX_KNOWLEDGE_CHARS = 200_000;
// Context is an explicit selector, so its expansion stays bounded even when
// the selected project or topic has accumulated many links or events.
const HARD_MAX_CONTEXT_SITUATIONS = 50;
const HARD_MAX_CONTEXT_KNOWLEDGE = 50;
const HARD_MAX_CONTEXT_EVIDENCE_IDS = 100;
const HARD_MAX_CONTEXT_TIMELINE = 100;
const MAX_CONTEXT_TITLE_CODE_POINTS = 200;
const MAX_CONTEXT_SUMMARY_CODE_POINTS = 2_000;
const MAX_CONTEXT_REASON_CODE_POINTS = 1_000;
const MAX_CONTEXT_THREAD_ID_CODE_POINTS = 512;

const PRIVATE_KEYS = new Set([
  "absolute_path",
  "attachment_id",
  "cookie",
  "cookie_name",
  "file_path",
  "local_id",
  "object_key",
  "parsed_path",
  "password",
  "path",
  "physical_id",
  "remote_id",
  "resource_id",
  "secret",
  "sid",
  "source_id",
  "storage_key",
  "token",
]);

const MAX_SAFE_DEPTH = 8;
const MAX_SAFE_ARRAY_ITEMS = 200;
const MAX_SAFE_OBJECT_KEYS = 100;
const MAX_SOURCE_IDENTIFIER_CODE_POINTS = 512;
const SOURCE_IDENTIFIER_BINARY_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;

function contextPackError(code, message, status = 422, details) {
  return new WorkspaceError(code, message, { status, details });
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function normalizePositiveInteger(value, field) {
  const candidate = typeof value === "string" && /^\d+$/.test(value.trim())
    ? Number(value.trim())
    : value;
  if (!Number.isSafeInteger(candidate) || candidate < 1) {
    throw contextPackError(`CONTEXT_PACK_${field.toUpperCase()}_INVALID`, `${field} must be a positive safe integer`);
  }
  return candidate;
}

function normalizeEmailId(value) {
  const id = normalizePositiveInteger(value, "email_id");
  return id;
}

function normalizeThreadId(value) {
  if (typeof value !== "string" || value.trim() === "" || value.length > 512 || /[\0\r\n]/u.test(value)) {
    throw contextPackError("CONTEXT_PACK_THREAD_ID_INVALID", "thread_id must be a non-empty bounded string");
  }
  return value.trim();
}

function normalizeSituationId(value) {
  if (!isPublicId(value, "sit")) {
    throw contextPackError("CONTEXT_PACK_SITUATION_ID_INVALID", "situation_id must be a public sit_ ID");
  }
  return value;
}

function normalizeContextId(value) {
  if (!isPublicId(value, "ctx")) {
    throw contextPackError("CONTEXT_PACK_CONTEXT_ID_INVALID", "context_id must be a public ctx_ ID");
  }
  return value;
}

function isDenseArray(value) {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) return false;
  }
  return true;
}

function normalizeKnowledgeEntryIds(value) {
  if (!Array.isArray(value) || !isDenseArray(value) || value.length > HARD_MAX_KNOWLEDGE_ENTRIES) {
    throw contextPackError("CONTEXT_PACK_KNOWLEDGE_INVALID", "knowledge_entry_ids must be a dense bounded array of public knowledge entry IDs");
  }
  const seen = new Set();
  return value.map((entryId) => {
    if (typeof entryId !== "string"
      || !isKnowledgeEntryId(entryId)
      || /[?&#]/u.test(entryId)) {
      throw contextPackError("CONTEXT_PACK_KNOWLEDGE_INVALID", "knowledge_entry_ids must contain public knowledge entry IDs only");
    }
    if (seen.has(entryId)) throw contextPackError("CONTEXT_PACK_KNOWLEDGE_DUPLICATE", "knowledge_entry_ids contain a duplicate");
    seen.add(entryId);
    return entryId;
  });
}

function normalizeLimit(value, field, defaultValue, maximum) {
  if (value === undefined) return defaultValue;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw contextPackError("CONTEXT_PACK_LIMIT_INVALID", `${field} must be a positive safe integer within the supported range`, 422, { field, maximum });
  }
  return value;
}

/**
 * Enough of a principal for `authorizeRead` to be able to answer.
 *
 * The shape is checked here so a malformed principal fails at the boundary the
 * caller used, rather than several layers down as a TypeError. What the caller
 * may actually read is still decided by the policy module and nowhere else.
 */
function normalizePrincipal(value) {
  if (!isPlainObject(value)) throw contextPackError("CONTEXT_PACK_PRINCIPAL_INVALID", "principal must be an object", 422);
  if (!safeText(value.principal_id)) throw contextPackError("CONTEXT_PACK_PRINCIPAL_INVALID", "principal.principal_id is required", 422);
  if (!Array.isArray(value.scopes) || value.scopes.length === 0) {
    throw contextPackError("CONTEXT_PACK_PRINCIPAL_INVALID", "principal.scopes must be a non-empty array", 422);
  }
  if (!safeText(value.clearance)) throw contextPackError("CONTEXT_PACK_PRINCIPAL_INVALID", "principal.clearance is required", 422);
  return value;
}

function normalizeScopeId(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > 128) {
    throw contextPackError("CONTEXT_PACK_PRINCIPAL_INVALID", "scope_id must be a string", 422);
  }
  return value;
}

function normalizeInput(input) {
  if (!isPlainObject(input)) throw contextPackError("CONTEXT_PACK_INPUT_INVALID", "Context pack input must be a plain object");
  const ownKeys = Reflect.ownKeys(input);
  const unknownFields = ownKeys.filter((key) => typeof key !== "string" || !ALLOWED_FIELDS.has(key));
  if (unknownFields.length > 0) {
    throw contextPackError("CONTEXT_PACK_FIELD_UNKNOWN", "Context pack input contains an unknown field", 422, { fields: unknownFields });
  }

  const hasEmailId = Object.hasOwn(input, "email_id");
  const hasThreadId = Object.hasOwn(input, "thread_id");
  const hasSituationId = Object.hasOwn(input, "situation_id");
  const hasKnowledgeIds = Object.hasOwn(input, "knowledge_entry_ids");
  const hasContextId = Object.hasOwn(input, "context_id");

  const emailId = hasEmailId ? normalizeEmailId(input.email_id) : null;
  const threadId = hasThreadId ? normalizeThreadId(input.thread_id) : null;
  const situationId = hasSituationId ? normalizeSituationId(input.situation_id) : null;
  const knowledgeEntryIds = hasKnowledgeIds
    ? normalizeKnowledgeEntryIds(input.knowledge_entry_ids)
    : [];
  const contextId = hasContextId ? normalizeContextId(input.context_id) : null;

  if (emailId === null && threadId === null && situationId === null && knowledgeEntryIds.length === 0 && contextId === null) {
    throw contextPackError("CONTEXT_PACK_SELECTOR_REQUIRED", "Context pack requires at least one explicit selector");
  }
  // Knowledge is the one selector that has to answer "who is asking". Given no
  // principal the pack could only return whatever it found, which is how the
  // pack and the search came to disagree about the same question.
  const principal = input.principal === undefined ? null : normalizePrincipal(input.principal);
  const scopeId = input.scope_id === undefined ? null : normalizeScopeId(input.scope_id);
  if (knowledgeEntryIds.length > 0 && (principal === null || scopeId === null)) {
    throw contextPackError(
      "CONTEXT_PACK_PRINCIPAL_REQUIRED",
      "knowledge_entry_ids requires both principal and scope_id",
      422,
      { principal: principal === null, scope_id: scopeId === null },
    );
  }
  if (input.include_attachments !== undefined && typeof input.include_attachments !== "boolean") {
    throw contextPackError("CONTEXT_PACK_OPTION_INVALID", "include_attachments must be boolean");
  }

  return {
    emailId,
    threadId,
    situationId,
    knowledgeEntryIds,
    contextId,
    principal,
    scopeId,
    includeAttachments: input.include_attachments === true,
    maxChars: normalizeLimit(input.max_chars, "max_chars", DEFAULT_MAX_CHARS, HARD_MAX_CHARS),
    maxEmails: normalizeLimit(input.max_emails, "max_emails", DEFAULT_MAX_EMAILS, HARD_MAX_EMAILS),
    maxCharsTotal: normalizeLimit(input.max_chars_total, "max_chars_total", DEFAULT_MAX_CHARS_TOTAL, HARD_MAX_CHARS_TOTAL),
    maxKnowledgeEntries: normalizeLimit(input.max_knowledge_entries, "max_knowledge_entries", DEFAULT_MAX_KNOWLEDGE_ENTRIES, HARD_MAX_KNOWLEDGE_ENTRIES),
    maxKnowledgeChars: normalizeLimit(input.max_knowledge_chars, "max_knowledge_chars", DEFAULT_MAX_KNOWLEDGE_CHARS, HARD_MAX_KNOWLEDGE_CHARS),
  };
}

function safeText(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return null;
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu, "");
}

function safePrivateKey(key) {
  const normalized = String(key).toLowerCase();
  return PRIVATE_KEYS.has(normalized)
    || normalized.endsWith("_path")
    || normalized.endsWith("_object_key")
    || normalized.endsWith("_token");
}

function safeValue(value, depth = 0) {
  if (value === null || value === undefined) return value === undefined ? null : null;
  if (typeof value === "string") return safeText(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (depth >= MAX_SAFE_DEPTH) return null;
  if (Array.isArray(value)) return value.slice(0, MAX_SAFE_ARRAY_ITEMS).map((item) => safeValue(item, depth + 1));
  if (!isPlainObject(value)) return null;

  const result = {};
  for (const [key, child] of Object.entries(value).slice(0, MAX_SAFE_OBJECT_KEYS)) {
    if (safePrivateKey(key)) continue;
    const sanitized = safeValue(child, depth + 1);
    if (sanitized !== undefined) result[key] = sanitized;
  }
  return result;
}

function boundedText(value, maximum) {
  const text = safeText(value) || "";
  const codePoints = Array.from(text);
  return {
    text: codePoints.length > maximum ? codePoints.slice(0, maximum).join("") : text,
    fullLength: codePoints.length,
    truncated: codePoints.length > maximum,
  };
}

function safeHash(value) {
  return typeof value === "string" && /^sha256:[a-f0-9]{64}$/u.test(value) ? value : null;
}

function safeSourceIdentifier(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  if (!normalized
    || normalized !== value
    || Array.from(normalized).length > MAX_SOURCE_IDENTIFIER_CODE_POINTS
    || /\s/u.test(normalized)
    || SOURCE_IDENTIFIER_BINARY_CONTROL_RE.test(normalized)
    || /^\d+$/u.test(normalized)) {
    return null;
  }
  return normalized;
}

/**
 * A context pack normally strips identifiers such as attachment remote IDs.
 * These references are the narrow exception: an external Agent can return one
 * unchanged when it saves knowledge, and the write service re-resolves the
 * source behind the locator -- and checks the expected fingerprint when one is
 * present -- before anything is captured.
 *
 * The shape is the epoch-2 citation shape (`source_kind` + `locator`), so what
 * the pack publishes is exactly what `knowledge write` accepts. The retired
 * shape (`type` + `api_mid`) is dropped rather than translated: a caller that
 * still holds one would be sending a command the writer refuses, and quietly
 * repairing it here would hide that from the operator.
 */
function safeCurrentSourceRef(value, expectedKind) {
  if (!isPlainObject(value) || value.source_kind !== expectedKind) return null;
  const locator = value.locator;
  if (!isPlainObject(locator)) return null;
  const accountKey = safeSourceIdentifier(locator.account_key);
  const apiMid = safeSourceIdentifier(locator.api_mid);
  if (!accountKey || !apiMid) return null;
  const result = {
    source_kind: expectedKind,
    locator: { account_key: accountKey, api_mid: apiMid },
  };
  if (expectedKind === "attachment") {
    const remoteId = safeSourceIdentifier(locator.remote_id);
    if (!remoteId) return null;
    result.locator.remote_id = remoteId;
  }
  const fingerprint = safeHash(value.expected_fingerprint);
  if (fingerprint) result.expected_fingerprint = fingerprint;
  return result;
}

function safeParticipant(value) {
  if (!isPlainObject(value)) return null;
  return {
    name: safeText(value.name) || "",
    email: safeText(value.email) || "",
  };
}

function safeAttachment(value) {
  if (!isPlainObject(value)) return null;
  const result = {
    filename: safeText(value.filename) || "attachment",
    mime_type: safeText(value.mime_type),
    size: Number.isSafeInteger(value.size) && value.size >= 0 ? value.size : null,
    availability: safeText(value.availability),
  };
  if (value.category !== undefined && value.category !== null) result.category = safeText(value.category);
  const sourceRef = safeCurrentSourceRef(value.source_ref, "attachment");
  if (sourceRef) result.source_ref = sourceRef;
  return result;
}

function safeEmail(value, options) {
  if (!isPlainObject(value)) throw contextPackError("CONTEXT_PACK_MAIL_INVALID", "Agent context returned an invalid email");
  const bounded = boundedText(value.text, options.maxChars);
  const result = {
    schema_version: value.schema_version === undefined ? 1 : value.schema_version,
    email_id: Number.isSafeInteger(value.email_id) && value.email_id > 0 ? value.email_id : null,
    api_mid: safeText(value.api_mid),
    message_id: safeText(value.message_id),
    thread_id: safeText(value.thread_id),
    subject: safeText(value.subject) || "",
    participants: Array.isArray(value.participants)
      ? value.participants.slice(0, MAX_SAFE_ARRAY_ITEMS).map(safeParticipant).filter(Boolean)
      : [],
    date: safeText(value.date),
    direction: safeText(value.direction),
    text: bounded.text,
    content_hash: safeHash(value.content_hash),
    full_length: Number.isSafeInteger(value.full_length) && value.full_length >= bounded.fullLength
      ? value.full_length
      : bounded.fullLength,
    truncated: Boolean(value.truncated) || bounded.truncated,
    truncation_reason: Boolean(value.truncated) || bounded.truncated
      ? (bounded.truncated ? "MAX_CHARS" : safeText(value.truncation_reason) || "MAX_CHARS")
      : null,
  };
  const sourceRef = safeCurrentSourceRef(value.source_ref, "email");
  if (sourceRef) result.source_ref = sourceRef;
  if (options.includeAttachments && Array.isArray(value.attachments)) {
    result.attachments = value.attachments.slice(0, MAX_SAFE_ARRAY_ITEMS).map(safeAttachment).filter(Boolean);
  }
  return result;
}

function safeMail(value, options) {
  if (value === null || value === undefined) return null;
  if (!isPlainObject(value)) throw contextPackError("CONTEXT_PACK_MAIL_INVALID", "Agent context returned an invalid mail context");
  if (!Array.isArray(value.emails)) return safeEmail(value, options);

  let remainingChars = options.maxCharsTotal;
  let emails = value.emails.slice(0, options.maxEmails).map((email) => {
    const bounded = safeEmail(email, { ...options, maxChars: Math.min(options.maxChars, remainingChars) });
    remainingChars = Math.max(0, remainingChars - Array.from(bounded.text).length);
    return bounded;
  });
  const overEmailLimit = value.emails.length > emails.length;
  const overBodyLimit = value.emails.some((email, index) => {
    const text = safeText(email?.text) || "";
    return index < emails.length && Array.from(text).length > options.maxCharsTotal;
  }) || (remainingChars === 0 && value.emails.length > emails.length);
  const truncated = Boolean(value.truncated) || overEmailLimit || emails.some((email) => email.truncated) || overBodyLimit;
  const reason = truncated
    ? (overEmailLimit ? "MAX_EMAILS" : (overBodyLimit || emails.some((email) => email.truncation_reason === "MAX_CHARS") ? "MAX_CHARS_TOTAL" : safeText(value.truncation_reason) || "MAX_CHARS_TOTAL"))
    : null;
  return {
    schema_version: value.schema_version === undefined ? 1 : value.schema_version,
    thread_id: safeText(value.thread_id),
    count: emails.length,
    total_count: Number.isSafeInteger(value.total_count) && value.total_count >= emails.length ? value.total_count : emails.length,
    truncated,
    truncation_reason: reason,
    has_more: truncated || Boolean(value.has_more),
    emails,
  };
}

function safeSituation(value, db = null) {
  if (value === null || value === undefined) return null;
  if (!isPlainObject(value) || !isPlainObject(value.situation)) {
    throw contextPackError("CONTEXT_PACK_SITUATION_INVALID", "Situation service returned an invalid result");
  }
  const situationFields = [
    "schema_version",
    "situation_id",
    "version",
    "title",
    "description",
    "priority",
    "status",
    "deadline_at",
    "next_follow_up_at",
    "waiting_on",
    "created_at",
    "updated_at",
  ];
  const situation = {};
  for (const field of situationFields) {
    if (Object.hasOwn(value.situation, field)) situation[field] = safeValue(value.situation[field]);
  }
  const links = isPlainObject(value.links) ? value.links : {};
  const filterSpam = Boolean(db && isAgentHandoffCaller());
  const emailIds = Array.isArray(links.email_ids)
    ? links.email_ids.filter((id) => Number.isSafeInteger(id) && id > 0 && (!filterSpam || !isEmailSpam(db, id)))
    : [];
  const threadIds = Array.isArray(links.thread_ids)
    ? links.thread_ids.map((id) => safeText(id)).filter((id) => Boolean(id) && (!filterSpam || !isThreadSpam(db, id)))
    : [];
  const history = Array.isArray(value.history)
    ? value.history.slice(0, MAX_SAFE_ARRAY_ITEMS).map((item) => {
      if (!isPlainObject(item)) return null;
      const result = {};
      for (const field of ["schema_version", "history_id", "situation_id", "version", "previous_status", "next_status", "actor", "reason", "created_at"]) {
        if (Object.hasOwn(item, field)) result[field] = safeValue(item[field]);
      }
      return result;
    }).filter(Boolean)
    : [];
  return { situation, links: { email_ids: emailIds, thread_ids: threadIds }, history };
}

function contextPackContextError(message = "Context service returned an invalid context") {
  return contextPackError("CONTEXT_PACK_CONTEXT_INVALID", message);
}

function boundedContextText(value, maximum, fallback = "") {
  const bounded = boundedText(value, maximum);
  return { ...bounded, text: bounded.text || fallback };
}

function safeSchemaVersion(value) {
  return Number.isSafeInteger(value) && value >= 1 ? value : 1;
}

function normalizeContextResultArray(value, field) {
  if (!Array.isArray(value) || !isDenseArray(value)) {
    throw contextPackContextError(`${field} must be a dense array`);
  }
  return value;
}

function normalizeContextCount(value, fallback) {
  if (!Number.isSafeInteger(value) || value < 0) return fallback;
  return Math.max(value, fallback);
}

function contextDetailCount(value, fallback) {
  if (!isPlainObject(value)) return { total_count: fallback, truncated: false };
  const totalCount = normalizeContextCount(value.total_count, fallback);
  return {
    total_count: totalCount,
    truncated: value.truncated === true || totalCount > fallback,
  };
}

function safeContextSituationSummary(value) {
  if (!isPlainObject(value) || !isPublicId(value.situation_id, "sit")) {
    throw contextPackContextError("Context service returned an invalid Situation summary");
  }
  return {
    schema_version: safeSchemaVersion(value.schema_version),
    situation_id: value.situation_id,
    version: Number.isSafeInteger(value.version) && value.version >= 1 ? value.version : null,
    title: boundedContextText(value.title, MAX_CONTEXT_TITLE_CODE_POINTS).text,
    priority: safeText(value.priority),
    status: safeText(value.status),
    deadline_at: safeText(value.deadline_at),
    next_follow_up_at: safeText(value.next_follow_up_at),
    updated_at: safeText(value.updated_at),
  };
}

function safeContextKnowledgeSummary(value) {
  if (!isPlainObject(value) || !isKnowledgeEntryId(value.entry_id)) {
    throw contextPackContextError("Context service returned an invalid Knowledge summary");
  }
  let currentRevision = null;
  if (value.current_revision !== null && value.current_revision !== undefined) {
    if (!isPlainObject(value.current_revision) || !isPublicId(value.current_revision.revision_id, "kr")) {
      throw contextPackContextError("Context service returned an invalid Knowledge revision summary");
    }
    currentRevision = {
      revision_id: value.current_revision.revision_id,
      revision_no: Number.isSafeInteger(value.current_revision.revision_no) && value.current_revision.revision_no >= 1
        ? value.current_revision.revision_no
        : null,
      title: boundedContextText(value.current_revision.title, MAX_CONTEXT_TITLE_CODE_POINTS).text,
      created_at: safeText(value.current_revision.created_at),
    };
  }
  return {
    schema_version: safeSchemaVersion(value.schema_version),
    entry_id: value.entry_id,
    version: Number.isSafeInteger(value.version) && value.version >= 1 ? value.version : null,
    kind: safeText(value.kind),
    sensitivity: safeContextSensitivity(value.sensitivity),
    status: safeText(value.status),
    updated_at: safeText(value.updated_at),
    current_revision: currentRevision,
  };
}

function safeContextSensitivity(value) {
  try {
    return toPublicSensitivity(value);
  } catch {
    throw contextPackContextError("Context service returned an invalid Knowledge sensitivity");
  }
}

function safeContextEvent(value, contextId) {
  if (!isPlainObject(value)
    || !isPublicId(value.event_id, "ce")
    || value.context_id !== contextId) {
    throw contextPackContextError("Context service returned an invalid timeline event");
  }
  return {
    schema_version: safeSchemaVersion(value.schema_version),
    event_id: value.event_id,
    context_id: contextId,
    version: Number.isSafeInteger(value.version) && value.version >= 1 ? value.version : null,
    event_type: safeText(value.event_type),
    actor: boundedContextText(value.actor, MAX_CONTEXT_TITLE_CODE_POINTS).text,
    reason: boundedContextText(value.reason, MAX_CONTEXT_REASON_CODE_POINTS, null).text,
    created_at: safeText(value.created_at),
  };
}

function safeContextEvidence(value, db = null) {
  if (!isPlainObject(value)) throw contextPackContextError("Context service returned invalid mail/thread evidence");
  const filterSpam = Boolean(db && isAgentHandoffCaller());
  const rawEmailIdsAll = Array.isArray(value.email_ids) ? value.email_ids.filter((id) => Number.isSafeInteger(id) && id > 0) : [];
  const rawThreadIdsAll = Array.isArray(value.thread_ids)
    ? value.thread_ids
      .filter((id) => typeof id === "string")
      .map((id) => boundedContextText(id, MAX_CONTEXT_THREAD_ID_CODE_POINTS).text)
    : [];
  const rawEmailIds = filterSpam
    ? rawEmailIdsAll.filter((id) => !isEmailSpam(db, id))
    : rawEmailIdsAll;
  const rawThreadIds = filterSpam
    ? rawThreadIdsAll.filter((id) => !isThreadSpam(db, id))
    : rawThreadIdsAll;
  const removedEmails = rawEmailIdsAll.length - rawEmailIds.length;
  const removedThreads = rawThreadIdsAll.length - rawThreadIds.length;
  const emailCount = Math.max(rawEmailIds.length, normalizeContextCount(value.email_count, rawEmailIdsAll.length) - removedEmails);
  const threadCount = Math.max(rawThreadIds.length, normalizeContextCount(value.thread_count, rawThreadIdsAll.length) - removedThreads);
  const emailIds = rawEmailIds.slice(0, HARD_MAX_CONTEXT_EVIDENCE_IDS);
  const threadIds = rawThreadIds.slice(0, HARD_MAX_CONTEXT_EVIDENCE_IDS);
  return {
    email_ids: emailIds,
    thread_ids: threadIds,
    email_count: emailCount,
    thread_count: threadCount,
    email_returned_count: emailIds.length,
    thread_returned_count: threadIds.length,
    email_truncated: emailCount > emailIds.length || rawEmailIds.length > emailIds.length,
    thread_truncated: threadCount > threadIds.length || rawThreadIds.length > threadIds.length,
  };
}

function safeContext(value, requestedContextId, db = null) {
  if (!isPlainObject(value) || !isPlainObject(value.context) || value.context.context_id !== requestedContextId) {
    throw contextPackContextError();
  }
  const rawSummary = boundedContextText(value.context.summary, MAX_CONTEXT_SUMMARY_CODE_POINTS);
  const context = {
    schema_version: safeSchemaVersion(value.context.schema_version),
    context_id: requestedContextId,
    version: Number.isSafeInteger(value.context.version) && value.context.version >= 1 ? value.context.version : null,
    kind: value.context.kind === "project" || value.context.kind === "topic" ? value.context.kind : null,
    title: boundedContextText(value.context.title, MAX_CONTEXT_TITLE_CODE_POINTS).text,
    summary: rawSummary.text,
    summary_full_length: rawSummary.fullLength,
    summary_truncated: rawSummary.truncated,
    status: value.context.status === "active" || value.context.status === "archived" ? value.context.status : null,
    situation_count: normalizeContextCount(value.context.situation_count, 0),
    knowledge_count: normalizeContextCount(value.context.knowledge_count, 0),
    created_at: safeText(value.context.created_at),
    updated_at: safeText(value.context.updated_at),
  };

  const rawSituations = normalizeContextResultArray(value.linked_situations, "linked_situations");
  const linkedSituations = rawSituations
    .slice(0, HARD_MAX_CONTEXT_SITUATIONS)
    .map(safeContextSituationSummary);
  const rawKnowledge = normalizeContextResultArray(value.linked_knowledge, "linked_knowledge");
  const linkedKnowledge = rawKnowledge
    .slice(0, HARD_MAX_CONTEXT_KNOWLEDGE)
    .map(safeContextKnowledgeSummary);
  const rawTimeline = normalizeContextResultArray(value.timeline, "timeline");
  const timeline = rawTimeline
    .slice(0, HARD_MAX_CONTEXT_TIMELINE)
    .map((event) => safeContextEvent(event, requestedContextId));
  const detail = isPlainObject(value.detail) ? value.detail : {};
  const situationMetadata = contextDetailCount(
    detail.linked_situations,
    Math.max(rawSituations.length, context.situation_count),
  );
  const knowledgeMetadata = contextDetailCount(
    detail.linked_knowledge,
    Math.max(rawKnowledge.length, context.knowledge_count),
  );
  const timelineMetadata = contextDetailCount(detail.timeline, rawTimeline.length);

  return {
    context,
    linked_situations: linkedSituations,
    linked_situations_total_count: situationMetadata.total_count,
    linked_situations_returned_count: linkedSituations.length,
    linked_situations_truncated: situationMetadata.truncated || rawSituations.length > linkedSituations.length,
    linked_knowledge: linkedKnowledge,
    linked_knowledge_total_count: knowledgeMetadata.total_count,
    linked_knowledge_returned_count: linkedKnowledge.length,
    linked_knowledge_truncated: knowledgeMetadata.truncated || rawKnowledge.length > linkedKnowledge.length,
    derived_mail_thread_evidence: safeContextEvidence(value.derived_mail_thread_evidence, db),
    timeline,
    timeline_total_count: timelineMetadata.total_count,
    timeline_returned_count: timeline.length,
    timeline_truncated: timelineMetadata.truncated || rawTimeline.length > timeline.length,
  };
}

/**
 * One entry, as the read service answered it.
 *
 * The read service has already decided visibility, budget and truncation. The
 * pack does not re-check any of that -- re-deriving it here is how the pack and
 * the search came to disagree about the same question. What the pack does check
 * is the shape, because a pack that passed a malformed row straight through
 * would hand an external agent a document with no stated provenance.
 */
function safeCitation(citation, excerptLimit) {
  if (!isPlainObject(citation)) return null;
  const result = { id: safeText(citation.id) };
  // Only the version id is carried. A stable id for an attachment embeds the
  // remote message id, and the resource/object keys name storage internals --
  // none of which belong in a pack handed to an external agent.
  if (isPublicId(citation.source_version_id, "sv")) result.source_version_id = citation.source_version_id;
  const kind = safeText(citation.source_ref?.source_kind);
  if (kind) result.source_kind = kind;
  if (citation.excerpt !== undefined && citation.excerpt !== null) {
    result.excerpt = boundedText(citation.excerpt, excerptLimit).text;
  }
  return result;
}

function safeKnowledgeDocument(requestedId, row, { excerptLimit }) {
  if (!isPlainObject(row) || !isPlainObject(row.summary)) {
    throw contextPackError("CONTEXT_PACK_KNOWLEDGE_INVALID", "Read service returned an invalid knowledge document");
  }
  const summary = row.summary;
  if (summary.entry_id !== undefined && summary.entry_id !== requestedId) {
    throw contextPackError("CONTEXT_PACK_KNOWLEDGE_INVALID", "Read service returned a different entry");
  }
  let sensitivity;
  try {
    sensitivity = toPublicSensitivity(summary.sensitivity);
  } catch {
    throw contextPackError("CONTEXT_PACK_KNOWLEDGE_INVALID", "Read service returned an invalid sensitivity");
  }
  return {
    schema_version: 2,
    entry_id: safeText(summary.entry_id) || requestedId,
    view: "document",
    version: Number.isSafeInteger(summary.version) ? summary.version : null,
    kind: safeText(summary.kind),
    identity_key: safeText(summary.identity_key),
    sensitivity,
    status: safeText(summary.status),
    current_revision_id: safeText(row.current_revision_id),
    title: safeText(summary.title),
    claim: safeText(summary.claim),
    content_hash: safeHash(row.content_hash),
    document: safeValue(row.document),
    citations: Array.isArray(row.citations)
      ? row.citations.slice(0, MAX_SAFE_ARRAY_ITEMS)
        .map((citation) => safeCitation(citation, excerptLimit))
        .filter(Boolean)
      : [],
    source_count: Number.isSafeInteger(summary.source_count) ? summary.source_count : null,
    review_due: summary.review_due === true,
    truncated: row.truncated === true,
    next_cursor: safeText(row.next_cursor),
    warnings: Array.isArray(row.warnings)
      ? row.warnings.slice(0, MAX_SAFE_ARRAY_ITEMS).map((warning) => safeText(warning)).filter(Boolean)
      : [],
  };
}

/**
 * A refusal, carried through rather than dropped.
 *
 * Dropping it would make an entry the caller may not read indistinguishable
 * from one that was never asked about -- one answer to two different questions.
 */
function safeReadError(error, requestedId) {
  if (!isPlainObject(error)) return { code: "OBJECT_NOT_AVAILABLE", entry_id: requestedId };
  return {
    code: safeText(error.code) || "OBJECT_NOT_AVAILABLE",
    entry_id: requestedId,
    retryable: error.retryable === true,
  };
}



function createSelection({ emailId, threadId, situationId, knowledgeEntryIds, contextId }) {
  const selection = { knowledge_entry_ids: knowledgeEntryIds.slice() };
  if (emailId !== null) selection.email_id = emailId;
  if (threadId !== null) selection.thread_id = threadId;
  if (situationId !== null) selection.situation_id = situationId;
  // Keep the stable public shape while presenting selectors in the documented order.
  return {
    ...(emailId !== null ? { email_id: emailId } : {}),
    ...(threadId !== null ? { thread_id: threadId } : {}),
    ...(situationId !== null ? { situation_id: situationId } : {}),
    knowledge_entry_ids: selection.knowledge_entry_ids,
    ...(contextId !== null ? { context_id: contextId } : {}),
  };
}

export function createContextPackService({ db, agentContextService, situationService, readService, contextService } = {}) {
  if (!db || typeof db.prepare !== "function") throw new TypeError("Context pack service requires db");
  if (!agentContextService || typeof agentContextService.readEmail !== "function" || typeof agentContextService.readThread !== "function") {
    throw new TypeError("Context pack service requires agent context read capabilities");
  }
  if (!situationService || typeof situationService.get !== "function") throw new TypeError("Context pack service requires situation read capability");
  if (!readService || typeof readService.read !== "function") throw new TypeError("Context pack service requires knowledge read capability");
  if (!contextService || typeof contextService.get !== "function") throw new TypeError("Context pack service requires context read capability");

  function getContextPack(input) {
    const options = normalizeInput(input);
    const mailOptions = {
      include_attachments: options.includeAttachments,
      max_chars: options.maxChars,
      max_emails: options.maxEmails,
      max_chars_total: options.maxCharsTotal,
    };

    let mail = null;
    if (options.threadId !== null) {
      // readThread is the authoritative consistency check for an email_id + thread_id pair.
      mail = safeMail(agentContextService.readThread({
        ...(options.emailId !== null ? { email_id: options.emailId } : {}),
        thread_id: options.threadId,
        ...mailOptions,
      }), options);
    } else if (options.emailId !== null) {
      mail = safeMail(agentContextService.readEmail({ email_id: options.emailId, ...mailOptions }), options);
    }

    const situation = options.situationId === null ? null : safeSituation(situationService.get(options.situationId), db);
    const context = options.contextId === null ? null : safeContext(
      contextService.get({ context_id: options.contextId }),
      options.contextId,
      db,
    );

    const requestedKnowledgeIds = options.knowledgeEntryIds;
    const knowledgeIds = requestedKnowledgeIds.slice(0, options.maxKnowledgeEntries);
    // One call, one authorisation, one budget. The read service answers with
    // exactly one row per requested entry, in request order, so an entry this
    // caller may not see comes back as a refusal rather than as a gap the
    // caller has to interpret -- which is what let the pack and the search
    // disagree about the same question.
    const readRows = knowledgeIds.length === 0
      ? []
      : readService.read({
        principal: options.principal,
        scope_id: options.scopeId,
        items: knowledgeIds.map((entry_id) => ({ entry_id, view: "document" })),
        max_chars: options.maxKnowledgeChars,
      }).items;
    const items = [];
    let knowledgeCharTruncated = false;

    for (let index = 0; index < knowledgeIds.length; index += 1) {
      const row = readRows[index];
      if (row?.view !== "document") {
        items.push({
          entry_id: knowledgeIds[index],
          view: "error",
          error: safeReadError(row?.error, knowledgeIds[index]),
        });
        continue;
      }
      if (row.truncated) knowledgeCharTruncated = true;
      items.push(safeKnowledgeDocument(knowledgeIds[index], row, { excerptLimit: options.maxKnowledgeChars }));
    }

    const entryTruncated = requestedKnowledgeIds.length > knowledgeIds.length;
    const knowledgeTruncated = entryTruncated || knowledgeCharTruncated;
    const knowledgeReason = entryTruncated ? "MAX_KNOWLEDGE_ENTRIES" : (knowledgeCharTruncated ? "MAX_KNOWLEDGE_CHARS" : null);
    const mailTruncated = Boolean(mail?.truncated);

    return {
      schema_version: 1,
      selection: createSelection(options),
      mail,
      situation,
      context,
      knowledge: {
        items,
        requested_count: requestedKnowledgeIds.length,
        returned_count: items.length,
        truncated: knowledgeTruncated,
        truncation_reason: knowledgeReason,
      },
      truncation: {
        mail: mailTruncated,
        mail_reason: mailTruncated ? mail.truncation_reason : null,
        knowledge: knowledgeTruncated,
        knowledge_reason: knowledgeReason,
      },
      side_effects: {
        local_read: true,
        local_write: false,
        remote_read: false,
        remote_write: false,
      },
    };
  }

  return Object.freeze({ getContextPack });
}

export {
  DEFAULT_MAX_CHARS,
  HARD_MAX_CHARS,
  DEFAULT_MAX_EMAILS,
  HARD_MAX_EMAILS,
  DEFAULT_MAX_CHARS_TOTAL,
  HARD_MAX_CHARS_TOTAL,
  DEFAULT_MAX_KNOWLEDGE_ENTRIES,
  HARD_MAX_KNOWLEDGE_ENTRIES,
  DEFAULT_MAX_KNOWLEDGE_CHARS,
  HARD_MAX_KNOWLEDGE_CHARS,
  HARD_MAX_CONTEXT_SITUATIONS,
  HARD_MAX_CONTEXT_KNOWLEDGE,
  HARD_MAX_CONTEXT_EVIDENCE_IDS,
  HARD_MAX_CONTEXT_TIMELINE,
};
