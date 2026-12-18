import { displayThreadSubject, normalizeRecipientAddress } from "../constants.js";
import { WorkspaceError } from "../workspace/errors.js";

const HUMAN_COMPOSE_MODES = new Set(["new", "reply", "forward"]);
const REPLY_SCOPES = new Set(["sender", "all"]);

function intentError(code, message, details) {
  return new WorkspaceError(code, message, { status: 400, details });
}

function cleanText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function uniqueAddresses(values, { exclude = new Set() } = {}) {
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

function sourceSnapshot(db, row, to, cc) {
  const attachmentCount = Number(db.prepare("SELECT COUNT(*) AS count FROM attachments WHERE email_id = ?").get(row.id)?.count || 0);
  return {
    subject: cleanText(row.subject),
    from: {
      name: cleanText(row.from_name),
      email: cleanText(row.from_addr),
    },
    to,
    cc,
    date: cleanText(row.date) || null,
    attachment_count: attachmentCount,
  };
}

function sourceRow(db, sourceEmailId) {
  if (!Number.isSafeInteger(sourceEmailId) || sourceEmailId < 1) {
    throw intentError("COMPOSE_REPLY_TARGET_UNAVAILABLE", "原邮件不存在或无法作为线程目标");
  }
  const row = db.prepare("SELECT * FROM emails WHERE id = ?").get(sourceEmailId);
  if (!row || !cleanText(row.api_mid)) {
    throw intentError("COMPOSE_REPLY_TARGET_UNAVAILABLE", "原邮件不存在或缺少 Coremail 线程标识");
  }
  return row;
}

export function buildHumanComposeIntent(db, {
  mode = "new",
  replyScope,
  sourceEmailId = null,
  senderEmail = "",
} = {}) {
  if (!db) throw new TypeError("Human compose intent requires db");
  const normalizedMode = normalizeHumanComposeMode(mode);
  const normalizedScope = normalizeReplyScope(replyScope, normalizedMode);
  const normalizedSender = normalizeRecipientAddress(senderEmail) || cleanText(senderEmail).toLowerCase();

  if (normalizedMode === "new") {
    if (sourceEmailId !== null && sourceEmailId !== undefined) {
      throw intentError("COMPOSE_INPUT_INVALID", "New compose cannot have a source email");
    }
    return {
      mode: normalizedMode,
      replyScope: normalizedScope,
      sourceEmailId: null,
      replyToApiMid: null,
      replyTargetRfcMessageId: null,
      source: null,
      initialContent: { to: [], cc: [], bcc: [], subject: "", html_body: "" },
    };
  }

  const row = sourceRow(db, sourceEmailId);
  const sourceTo = parseStoredRecipientList(row.to_list || row.to_addr);
  const sourceCc = parseStoredRecipientList(row.cc_list || row.cc_addr);
  const source = sourceSnapshot(db, row, sourceTo, sourceCc);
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
