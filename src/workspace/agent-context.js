import { htmlToText } from "../constants.js";
import { isAgentHandoffCaller } from "../domain/agent-handoff/cli-command-policy.js";
import { paths } from "../paths.js";
import { projectAttachmentRow } from "../services/agent-attachment-read.js";
import { assertEmailNotSpam, assertThreadNotSpam } from "../services/agent-spam-guard.js";
import { canonicalFingerprint, emailSnapshotPayload } from "../knowledge/source-resolver.js";
import { hashCanonical } from "./canonical.js";
import { WorkspaceError } from "./errors.js";
import { createKnowledgeInjection } from "./knowledge-injection.js";

const DEFAULT_MAX_CHARS = 8_000;
const MAX_MAX_CHARS = 20_000;
const DEFAULT_MAX_EMAILS = 20;
const MAX_MAX_EMAILS = 100;
const DEFAULT_MAX_CHARS_TOTAL = 32_000;
const MAX_MAX_CHARS_TOTAL = 200_000;
const MAX_SOURCE_IDENTIFIER_CODE_POINTS = 512;
const SOURCE_IDENTIFIER_BINARY_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;

const EMAIL_COLUMNS = `
  id, api_mid, message_id, thread_id, subject,
  from_addr, from_name, to_addr, cc_addr, to_list, cc_list,
  date, direction, in_reply_to, references_hdr, text_body, html_body,
  thread_source, thread_root_api_mid, thread_updated_at
`;

function contextError(code, message, status = 400, details) {
  return new WorkspaceError(code, message, { status, details });
}

function normalizeInput(input, operation) {
  if (input === undefined) return {};
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw contextError("AGENT_CONTEXT_SELECTOR_INVALID", `${operation} selector must be an object`, 422);
  }
  return input;
}

function normalizeEmailId(value) {
  const validString = typeof value === "string" && /^\d+$/.test(value.trim());
  const id = validString || typeof value === "number" ? Number(value) : NaN;
  if (!Number.isSafeInteger(id) || id < 1) {
    throw contextError("AGENT_CONTEXT_EMAIL_ID_INVALID", "email_id must be a positive integer", 422);
  }
  return id;
}

function normalizeThreadId(value) {
  if (typeof value !== "string" || value.trim() === "" || value.length > 512 || /[\0\r\n]/.test(value)) {
    throw contextError("AGENT_CONTEXT_THREAD_ID_INVALID", "thread_id must be a non-empty bounded string", 422);
  }
  return value.trim();
}

function normalizeOptions(input) {
  if (input.max_chars === null || input.max_chars !== undefined
    && (!Number.isSafeInteger(input.max_chars) || input.max_chars < 1)) {
    throw contextError("AGENT_CONTEXT_LIMIT_INVALID", "max_chars must be a positive safe integer", 422);
  }
  if (input.max_emails === null || input.max_emails !== undefined
    && (!Number.isSafeInteger(input.max_emails) || input.max_emails < 1 || input.max_emails > MAX_MAX_EMAILS)) {
    throw contextError("AGENT_CONTEXT_LIMIT_INVALID", "max_emails must be a positive safe integer within the supported range", 422);
  }
  if (input.max_chars_total === null || input.max_chars_total !== undefined
    && (!Number.isSafeInteger(input.max_chars_total)
      || input.max_chars_total < 1
      || input.max_chars_total > MAX_MAX_CHARS_TOTAL)) {
    throw contextError("AGENT_CONTEXT_LIMIT_INVALID", "max_chars_total must be a positive safe integer within the supported range", 422);
  }
  if (input.include_attachments !== undefined && typeof input.include_attachments !== "boolean") {
    throw contextError("AGENT_CONTEXT_OPTION_INVALID", "include_attachments must be boolean", 422);
  }
  return {
    maxChars: Math.min(input.max_chars ?? DEFAULT_MAX_CHARS, MAX_MAX_CHARS),
    maxEmails: input.max_emails ?? DEFAULT_MAX_EMAILS,
    maxCharsTotal: input.max_chars_total ?? DEFAULT_MAX_CHARS_TOTAL,
    includeAttachments: input.include_attachments === true,
  };
}

function nullIfBlank(value) {
  if (value === undefined || value === null) return null;
  const text = String(value);
  return text.trim() === "" ? null : text;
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

function parseAddressValue(value) {
  if (Array.isArray(value)) return value.map(String).map((item) => item.trim()).filter(Boolean);
  if (value === undefined || value === null) return [];
  const text = String(value).trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed.map(String).map((item) => item.trim()).filter(Boolean);
    if (typeof parsed === "string" && parsed.trim()) return [parsed.trim()];
  } catch {
    // Legacy rows may contain a plain comma-separated recipient list.
  }
  return text.split(/[,;]/).map((item) => item.trim()).filter(Boolean);
}

function parseContactText(value) {
  const text = String(value || "").replace(/[\0\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return null;
  const match = text.match(/^\s*(?:"?([^"<]+?)"?\s*)?<([^>]+)>\s*$/);
  const email = (match?.[2] || (text.includes("@") ? text : "")).trim().toLowerCase();
  const name = (match?.[1] || (email ? email.split("@", 1)[0] : text)).trim();
  return name || email ? { name: name || email, email } : null;
}

function addParticipant(participants, contact) {
  if (!contact) return;
  const key = contact.email
    ? `email:${contact.email.toLowerCase()}`
    : `name:${contact.name.toLowerCase()}`;
  const existing = participants.get(key);
  if (!existing) {
    participants.set(key, {
      name: contact.name || contact.email,
      email: contact.email || "",
    });
    return;
  }
  if (!existing.email && contact.email) existing.email = contact.email;
}

function participantsFor(row) {
  const participants = new Map();
  const address = parseContactText(row.from_addr);
  const name = parseContactText(row.from_name);
  if (address) addParticipant(participants, {
    name: name?.name || address.name,
    email: address.email,
  });
  else addParticipant(participants, name);

  const toValues = parseAddressValue(row.to_list);
  for (const value of (toValues.length > 0 ? toValues : parseAddressValue(row.to_addr))) {
    addParticipant(participants, parseContactText(value));
  }
  const ccValues = parseAddressValue(row.cc_list);
  for (const value of (ccValues.length > 0 ? ccValues : parseAddressValue(row.cc_addr))) {
    addParticipant(participants, parseContactText(value));
  }
  return [...participants.values()];
}

function bodyFor(row) {
  if (typeof row.text_body === "string" && row.text_body.length > 0) return row.text_body;
  if (typeof row.html_body === "string" && row.html_body.length > 0) return htmlToText(row.html_body);
  return "";
}

function normalizedBody(fullText) {
  return String(fullText).replace(/\r\n?/g, "\n");
}

function boundedBody(fullText, maxChars) {
  const normalized = normalizedBody(fullText);
  const codePoints = Array.from(normalized);
  const truncated = codePoints.length > maxChars;
  const text = truncated ? codePoints.slice(0, maxChars).join("") : normalized;
  return {
    text,
    content_hash: hashCanonical("agent-email-body", 1, { text: normalized }),
    full_length: codePoints.length,
    truncated,
    truncation_reason: truncated ? "MAX_CHARS" : null,
  };
}

/**
 * The reference an Agent quotes back when it records what it read.
 *
 * It is the epoch-2 citation shape -- `source_kind` plus `locator` -- because
 * that is what `knowledge write` accepts as a citation; the retired shape
 * (`type` + `api_mid`) is a command that always fails. The account is part of
 * the locator on purpose: an `api_mid` alone is not unique across accounts, and
 * the writer refuses a locator naming an account this installation does not
 * hold rather than filing one mailbox's mail under another's name.
 *
 * The fingerprint is the one the write path recomputes from the same snapshot
 * (`emailSnapshotPayload`), so a citation taken here verifies as `captured`
 * instead of being filed as `unverifiable`. A mail with no body has no snapshot
 * to fingerprint, so the reference keeps the locator and claims no hash.
 */
function emailSourceRef(row, accountKey) {
  const safeApiMid = safeSourceIdentifier(row.api_mid);
  if (!safeApiMid || !accountKey) return null;
  let fingerprint = null;
  try {
    fingerprint = canonicalFingerprint("email", emailSnapshotPayload(row, { api_mid: safeApiMid }).snapshot);
  } catch {
    fingerprint = null;
  }
  return {
    source_kind: "email",
    locator: { account_key: accountKey, api_mid: safeApiMid },
    ...(fingerprint ? { expected_fingerprint: fingerprint } : {}),
  };
}

/**
 * The same shape for an attachment.
 *
 * This epoch captures bytes only for mails, so there is no verified
 * fingerprint to hand out here and none is invented: the locator records which
 * attachment was read, and the write path reports it `missing` -- the honest
 * answer for bytes it does not hold -- rather than letting a fabricated hash
 * stand in for evidence.
 */
function attachmentSourceRef(row, apiMid, accountKey) {
  const remoteId = safeSourceIdentifier(row.remote_id);
  if (!apiMid || !remoteId || !accountKey) return null;
  return {
    source_kind: "attachment",
    locator: { account_key: accountKey, api_mid: apiMid, remote_id: remoteId },
  };
}

function mapAttachment(row, apiMid, accountKey) {
  const sourceRef = attachmentSourceRef(row, apiMid, accountKey);
  return projectAttachmentRow(row, {
    root: paths.attachments,
    sourceRef,
  });
}

function mapEmail(db, row, options) {
  const body = boundedBody(bodyFor(row), options.maxChars);
  const apiMid = safeSourceIdentifier(row.api_mid);
  const sourceRef = emailSourceRef(row, options.accountKey);
  const result = {
    schema_version: 1,
    email_id: Number(row.id),
    api_mid: nullIfBlank(row.api_mid),
    message_id: nullIfBlank(row.message_id),
    thread_id: nullIfBlank(row.thread_id),
    subject: row.subject === null || row.subject === undefined ? "" : String(row.subject),
    participants: participantsFor(row),
    date: nullIfBlank(row.date),
    direction: nullIfBlank(row.direction),
    ...body,
    ...(sourceRef ? { source_ref: sourceRef } : {}),
  };

  if (options.includeAttachments) {
    result.attachments = db.prepare(`
      SELECT id, email_id, remote_id, filename, mime_type, size, parsed_path, category,
             content_summary, object_hash
      FROM attachments
      WHERE email_id = ?
      ORDER BY id ASC
    `).all(row.id).map((attachment) => mapAttachment(attachment, apiMid, options.accountKey));
  }
  return result;
}

function compareChronology(left, right) {
  const leftTime = Date.parse(String(left.date || ""));
  const rightTime = Date.parse(String(right.date || ""));
  const leftValid = Number.isFinite(leftTime);
  const rightValid = Number.isFinite(rightTime);
  if (leftValid && rightValid && leftTime !== rightTime) return leftTime - rightTime;
  if (leftValid !== rightValid) return leftValid ? -1 : 1;
  const dateCompare = String(left.date || "").localeCompare(String(right.date || ""));
  return dateCompare || Number(left.id) - Number(right.id);
}

export function createAgentContextService({ db, clock = () => new Date(), accountKey = "" } = {}) {
  if (!db || typeof db.prepare !== "function") throw new TypeError("Agent context service requires db");
  // The same decision the context pack makes, not a second opinion.
  const knowledgeInjection = createKnowledgeInjection({ db, clock });
  // The account is what makes an `api_mid` name one mailbox rather than a shape
  // shared by several. Without one the context still reads mail; it just cannot
  // hand out a citation that the writer would accept, so no reference is
  // published rather than a reference that always fails.
  const namespace = typeof accountKey === "string" ? accountKey : "";
  const withAccount = (options) => ({ ...options, accountKey: namespace });

  function readEmail(input) {
    const optionsInput = normalizeInput(input, "readEmail");
    const emailId = normalizeEmailId(optionsInput.email_id);
    const options = withAccount(normalizeOptions(optionsInput));
    const row = db.prepare(`SELECT ${EMAIL_COLUMNS} FROM emails WHERE id = ?`).get(emailId);
    if (!row) throw contextError("AGENT_CONTEXT_EMAIL_NOT_FOUND", "Email is not available", 404);
    if (isAgentHandoffCaller()) {
      assertEmailNotSpam(db, row.id);
    }
    return mapEmail(db, row, options);
  }

  function readThread(input) {
    const optionsInput = normalizeInput(input, "readThread");
    const hasEmailId = Object.hasOwn(optionsInput, "email_id");
    const hasThreadId = Object.hasOwn(optionsInput, "thread_id");
    if (!hasEmailId && !hasThreadId) {
      throw contextError("AGENT_CONTEXT_SELECTOR_REQUIRED", "readThread requires email_id or thread_id", 422);
    }

    const emailId = hasEmailId ? normalizeEmailId(optionsInput.email_id) : null;
    const threadId = hasThreadId ? normalizeThreadId(optionsInput.thread_id) : null;
    const options = withAccount(normalizeOptions(optionsInput));
    let selected = null;
    if (emailId !== null) {
      selected = db.prepare(`SELECT ${EMAIL_COLUMNS} FROM emails WHERE id = ?`).get(emailId);
      if (!selected) throw contextError("AGENT_CONTEXT_EMAIL_NOT_FOUND", "Email is not available", 404);
      if (threadId !== null && nullIfBlank(selected.thread_id) !== threadId) {
        throw contextError("AGENT_CONTEXT_SELECTOR_CONFLICT", "email_id and thread_id select different contexts", 409);
      }
    }

    let rows;
    const effectiveThreadId = threadId ?? nullIfBlank(selected?.thread_id);
    if (threadId !== null) {
      rows = db.prepare(`SELECT ${EMAIL_COLUMNS} FROM emails WHERE thread_id = ?`).all(threadId);
      if (rows.length === 0) throw contextError("AGENT_CONTEXT_THREAD_NOT_FOUND", "Thread is not available", 404);
    } else if (nullIfBlank(selected?.thread_id)) {
      rows = db.prepare(`SELECT ${EMAIL_COLUMNS} FROM emails WHERE thread_id = ?`).all(selected.thread_id.trim());
      if (rows.length === 0) rows = [selected];
    } else {
      rows = [selected];
    }

    if (isAgentHandoffCaller()) {
      if (selected) assertEmailNotSpam(db, selected.id);
      if (effectiveThreadId) assertThreadNotSpam(db, effectiveThreadId);
    }

    rows.sort(compareChronology);
    const emails = [];
    let charsUsed = 0;
    let truncationReason = null;

    for (const row of rows) {
      if (emails.length >= options.maxEmails) {
        truncationReason = "MAX_EMAILS";
        break;
      }

      const remainingChars = options.maxCharsTotal - charsUsed;
      if (remainingChars <= 0) {
        truncationReason = "MAX_CHARS_TOTAL";
        break;
      }

      const fullBody = normalizedBody(bodyFor(row));
      const fullLength = Array.from(fullBody).length;
      const bodyLimit = Math.min(options.maxChars, remainingChars);
      const email = mapEmail(db, row, { ...options, maxChars: bodyLimit });
      emails.push(email);
      charsUsed += Array.from(email.text).length;

      if (fullLength > bodyLimit && bodyLimit === remainingChars) {
        truncationReason = "MAX_CHARS_TOTAL";
        break;
      }
      if (emails.length >= options.maxEmails && emails.length < rows.length) {
        truncationReason = "MAX_EMAILS";
        break;
      }
      if (charsUsed >= options.maxCharsTotal && emails.length < rows.length) {
        truncationReason = "MAX_CHARS_TOTAL";
        break;
      }
    }

    const hasMore = emails.length < rows.length || truncationReason !== null;
    return {
      schema_version: 1,
      thread_id: nullIfBlank(rows[0]?.thread_id),
      count: emails.length,
      total_count: rows.length,
      truncated: hasMore,
      truncation_reason: hasMore ? truncationReason : null,
      has_more: hasMore,
      emails,
    };
  }

  /**
   * What an agent is allowed to be told about a set of entries.
   *
   * An agent assembling an answer should not be able to reach a retired entry
   * that the context pack would have refused, and neither should it learn that
   * such an entry exists. Both fall out of sharing the one implementation
   * rather than re-deriving the rule here.
   */
  function readKnowledge(input) {
    const optionsInput = normalizeInput(input, "readKnowledge");
    const entryIds = Array.isArray(optionsInput.entry_ids) ? optionsInput.entry_ids : [];
    if (entryIds.length === 0) {
      throw contextError("AGENT_CONTEXT_KNOWLEDGE_SELECTOR_REQUIRED", "readKnowledge requires entry_ids", 422);
    }
    return knowledgeInjection.inject({
      principal: optionsInput.principal,
      scope_id: optionsInput.scope_id,
      entry_ids: entryIds,
      max_entries: optionsInput.max_entries,
      max_chars: optionsInput.max_chars,
      include_expired: optionsInput.include_expired,
    });
  }

  return Object.freeze({ readEmail, readThread, readKnowledge });
}

export {
  DEFAULT_MAX_CHARS,
  MAX_MAX_CHARS,
  DEFAULT_MAX_EMAILS,
  MAX_MAX_EMAILS,
  DEFAULT_MAX_CHARS_TOTAL,
  MAX_MAX_CHARS_TOTAL,
};
