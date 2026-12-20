/**
 * Human compose intent rules — pure. Given a stored source email row this
 * computes the initial recipient lists, subject and thread target for a
 * reply/forward. Database reads stay in the application use case.
 */
import { displayThreadSubject, normalizeRecipientAddress } from "../text.js";
import { WorkspaceError } from "../errors.js";

export const HUMAN_COMPOSE_MODES = Object.freeze(new Set(["new", "reply", "forward"]));
export const REPLY_SCOPES = Object.freeze(new Set(["sender", "all"]));

export function intentError(code, message, details) {
  return new WorkspaceError(code, message, { status: 400, details });
}

export function cleanText(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function uniqueAddresses(values, { exclude = new Set() } = {}) {
  const result = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    const address = normalizeRecipientAddress(value);
    if (!address || exclude.has(address) || seen.has(address)) continue;
    seen.add(address);
    result.push(address);
  }
  return result;
}

export function parseStoredRecipientList(value) {
  if (Array.isArray(value)) return value.map(cleanText).filter(Boolean);
  const raw = cleanText(value);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map(cleanText).filter(Boolean);
    if (typeof parsed === "string" && parsed.trim()) return [parsed.trim()];
  } catch {
    // Legacy rows may contain a display-address string rather than JSON.
  }
  return raw.split(/[,;，；]/u).map(cleanText).filter(Boolean);
}

export function normalizeHumanComposeMode(value = "new") {
  const mode = cleanText(value).toLowerCase() || "new";
  if (!HUMAN_COMPOSE_MODES.has(mode)) {
    throw intentError("COMPOSE_MODE_INVALID", "Compose mode is invalid");
  }
  return mode;
}

export function normalizeReplyScope(value, mode) {
  const scope = cleanText(value).toLowerCase() || "sender";
  if (!REPLY_SCOPES.has(scope) || (mode !== "reply" && scope !== "sender")) {
    throw intentError("COMPOSE_REPLY_SCOPE_INVALID", "Reply scope is invalid for this compose mode");
  }
  return scope;
}

export function buildReplySubject(subject) {
  return `Re: ${displayThreadSubject(subject)}`.trim();
}

export function buildForwardSubject(subject) {
  return `Fwd: ${displayThreadSubject(subject)}`.trim();
}

export function newComposeIntent({ replyScope = "sender" } = {}) {
  return {
    mode: "new",
    replyScope,
    sourceEmailId: null,
    replyToApiMid: null,
    replyTargetRfcMessageId: null,
    source: null,
    initialContent: { to: [], cc: [], bcc: [], subject: "", html_body: "" },
  };
}

/**
 * Plan a reply/forward intent from an already-loaded source row and its
 * parsed recipient lists. Pure: no db, no clock, no filesystem.
 */
export function planThreadedIntent({
  mode,
  replyScope,
  senderEmail = "",
  sourceEmailId,
  row,
  sourceTo = [],
  sourceCc = [],
  attachmentCount = 0,
}) {
  const normalizedMode = normalizeHumanComposeMode(mode);
  const normalizedScope = normalizeReplyScope(replyScope, normalizedMode);
  const normalizedSender = normalizeRecipientAddress(senderEmail) || cleanText(senderEmail).toLowerCase();
  const source = {
    subject: cleanText(row.subject),
    from: {
      name: cleanText(row.from_name),
      email: cleanText(row.from_addr),
    },
    to: sourceTo,
    cc: sourceCc,
    date: cleanText(row.date) || null,
    attachment_count: attachmentCount,
  };
  const fromAddress = normalizeRecipientAddress(row.from_addr);
  const sourceToAddresses = uniqueAddresses(sourceTo, { exclude: new Set([normalizedSender]) });
  const sourceCcAddresses = uniqueAddresses(sourceCc, { exclude: new Set([normalizedSender]) });
  const senderRecipients = row.direction === "outbound"
    ? sourceToAddresses
    : uniqueAddresses(fromAddress ? [fromAddress] : []);

  let initialTo = senderRecipients;
  let initialCc = [];
  if (normalizedMode === "reply" && normalizedScope === "all") {
    initialCc = uniqueAddresses([...sourceToAddresses, ...sourceCcAddresses], {
      exclude: new Set([...initialTo, normalizedSender]),
    });
  } else if (normalizedMode === "reply" && normalizedScope === "sender" && initialTo.length === 0) {
    initialTo = sourceToAddresses;
  }

  return {
    mode: normalizedMode,
    replyScope: normalizedScope,
    sourceEmailId,
    replyToApiMid: cleanText(row.api_mid),
    replyTargetRfcMessageId: cleanText(row.message_id) || null,
    source,
    initialContent: {
      to: normalizedMode === "forward" ? [] : initialTo,
      cc: normalizedMode === "reply" ? initialCc : [],
      bcc: [],
      subject: normalizedMode === "forward" ? buildForwardSubject(row.subject) : buildReplySubject(row.subject),
      html_body: "",
    },
  };
}
