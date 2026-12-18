/**
 * Digest-bound, one-time approval tokens for destructive or remote writes.
 *
 * The store deliberately contains only token hashes and request metadata. The
 * plaintext token is returned once to the caller and is never persisted.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname } from "node:path";

import { isProtectedRecipient } from "../constants.js";
import { assertRecipientPolicyAvailable } from "../policy/recipient-policy.js";
import { createAgentResult } from "../cli/agent-result.js";
import { paths } from "../paths.js";
import { replacePath } from "../install/atomic.js";
import { canInheritDraftSubject } from "../services/thread-subject-advisory.js";

import { HANDLE_PATTERN, HANDLE_PREFIX, TOKEN_PATTERN, TOKEN_PREFIX } from "./patterns.js";

// Workspace-resource and original-attachment references are resolved by the
// managed draft lane, which materializes an immutable snapshot before upload.
// The direct send path stages local files, so these forms are rejected at the
// request-contract layer — otherwise a preview would mint an approval token
// for a request that can only fail later, at staging time.
const NON_LOCAL_ATTACHMENT_REFERENCE = /^(?:rs_[A-Za-z0-9]+|email_attachment:[\w:.-]+)$/;

export function assertLocalAttachmentSource(value) {
  if (typeof value === "string" && NON_LOCAL_ATTACHMENT_REFERENCE.test(value.trim())) {
    throw new ApprovalError(
      "INPUT_INVALID",
      `attachment reference is not supported by the direct send path: ${value}; ` +
      "use zy-mail draft create with rs_ / email_attachment:<id> references",
    );
  }
  return value;
}

const STORE_VERSION = 1;
const DEFAULT_TTL_MS = 10 * 60 * 1000;

export class ApprovalError extends Error {
  constructor(code, message, { retryable = false } = {}) {
    super(message);
    this.name = "ApprovalError";
    this.code = code;
    this.retryable = retryable;
  }
}

function safeString(value) {
  return typeof value === "string" ? value : String(value ?? "");
}

function normalizeList(value, field) {
  if (value === undefined || value === null) return [];
  const values = typeof value === "string" ? value.split(",") : value;
  if (!Array.isArray(values) || values.some((item) => typeof item !== "string")) {
    throw new ApprovalError("INPUT_INVALID", `${field} must be a string or an array of strings`);
  }
  return values.map((item) => item.trim()).filter(Boolean);
}

function wrapBody(value) {
  const body = safeString(value);
  if (body.trim().startsWith("<")) return body;
  return `<p>${body.replace(/\n/g, "<br>\n")}</p>`;
}

function replyAlias(request) {
  const hasReplyTo = Object.prototype.hasOwnProperty.call(request, "replyTo");
  const hasReplyToAlias = Object.prototype.hasOwnProperty.call(request, "reply_to");
  if (hasReplyTo && hasReplyToAlias) {
    throw new ApprovalError("INPUT_INVALID", "replyTo and reply_to cannot both be present");
  }
  return {
    provided: hasReplyTo || hasReplyToAlias,
    value: hasReplyTo ? request.replyTo : request.reply_to,
  };
}

function isForwardSubject(subject) {
  return /^(?:转发\s*[:：]|fw\s*:|fwd\s*:)/i.test(safeString(subject).trim());
}

function normalizeMode(request, subject, replyTo) {
  const provided = Object.prototype.hasOwnProperty.call(request, "mode");
  const mode = provided
    ? safeString(request.mode).trim().toLowerCase()
    : (replyTo ? "reply" : "new");
  if (!["new", "reply", "threaded-forward"].includes(mode)) {
    throw new ApprovalError("INPUT_INVALID", "mode must be new, reply, or threaded-forward");
  }
  if (mode === "new" && replyTo) {
    throw new ApprovalError("INPUT_INVALID", "mode new cannot be combined with replyTo");
  }
  if ((mode === "reply" || mode === "threaded-forward") && !replyTo) {
    throw new ApprovalError("INPUT_INVALID", `mode ${mode} requires replyTo`);
  }
  if (!provided && !replyTo && isForwardSubject(subject)) {
    throw new ApprovalError("INPUT_INVALID", "a forward-looking subject requires an explicit mode or reply target");
  }
  return mode;
}

function protectedRecipientFlag(recipients, policy) {
  return recipients
    .flatMap((value) => value)
    .some((address) => isProtectedRecipient(address, policy));
}

/** Normalize the fields whose changes must invalidate a send approval. */
export function normalizeSendRequest(request, { checkPolicy = true, policy, allowInheritedSubject = false } = {}) {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    throw new ApprovalError("INPUT_INVALID", "send request must be an object");
  }
  const allowed = new Set([
    "to", "cc", "bcc", "subject", "html", "body", "attachments",
    "replyTo", "reply_to", "mode",
  ]);
  const unknown = Object.keys(request).filter((key) => !allowed.has(key));
  if (unknown.length) throw new ApprovalError("INPUT_INVALID", `unknown send field: ${unknown.join(", ")}`);

  const to = normalizeList(request.to, "to");
  const cc = normalizeList(request.cc, "cc");
  const bcc = normalizeList(request.bcc, "bcc");
  if (!to.length) throw new ApprovalError("INPUT_INVALID", "to is required");
  const subject = request.subject;
  const reply = replyAlias(request);
  if (reply.provided && (typeof reply.value !== "string" || !reply.value.trim())) {
    throw new ApprovalError("INPUT_INVALID", "replyTo must be a non-empty Coremail api_mid");
  }
  const replyTo = reply.provided ? reply.value.trim() : null;
  const mode = normalizeMode(request, subject, replyTo);
  const inheritableSubject = allowInheritedSubject && canInheritDraftSubject(mode)
    && (subject === undefined || subject === null || (typeof subject === "string" && !subject.trim()));
  if (!inheritableSubject && (typeof subject !== "string" || !subject.trim())) {
    throw new ApprovalError("INPUT_INVALID", "subject is required");
  }
  const bodyValue = request.html || request.body || "";
  const attachments = normalizeList(request.attachments, "attachments");
  // Reject non-local references here, not only at staging time, so a preview
  // can never mint an approval token for a request that is guaranteed to fail.
  for (const attachment of attachments) assertLocalAttachmentSource(attachment);
  const allRecipients = [...to, ...cc, ...bcc];

  return {
    operation: "send",
    to,
    cc,
    bcc,
    subject,
    html: wrapBody(bodyValue),
    attachments,
    mode,
    replyTo,
    force_required: checkPolicy ? protectedRecipientFlag(allRecipients, policy ?? assertRecipientPolicyAvailable()) : false,
  };
}

function normalizeMid(value) {
  return safeString(value).trim().replace(/^1:/, "");
}

/** Normalize a recall target after the caller has resolved local IDs. */
export function normalizeRecallRequest(request) {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    throw new ApprovalError("INPUT_INVALID", "recall request must be an object");
  }
  const allowed = new Set(["mid", "id", "emailId", "email_id", "mboxa"]);
  const unknown = Object.keys(request).filter((key) => !allowed.has(key));
  if (unknown.length) throw new ApprovalError("INPUT_INVALID", `unknown recall field: ${unknown.join(", ")}`);
  const mid = normalizeMid(request.mid);
  const rawId = request.id ?? request.emailId ?? request.email_id ?? null;
  const emailId = rawId === null || rawId === undefined ? null : Number(rawId);
  if (!mid && (!Number.isInteger(emailId) || emailId <= 0)) {
    throw new ApprovalError("INPUT_INVALID", "recall requires a Coremail mid or a positive local email ID");
  }
  return {
    operation: "recall",
    mid: mid || null,
    email_id: emailId,
    mboxa: safeString(request.mboxa).trim(),
  };
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
  }
  return value;
}

/** Stable, versioned serialization of the security-relevant request. */
export function canonicalRequest(request, { policy } = {}) {
  if (request?.operation === "recall" || request?.kind === "recall" || request?.action === "recall") {
    const source = { ...request };
    delete source.operation;
    delete source.kind;
    delete source.action;
    return JSON.stringify(stableValue({ schema_version: 1, ...normalizeRecallRequest(source) }));
  }
  const snapshot = policy ?? assertRecipientPolicyAvailable();
  const normalized = normalizeInternalSendRequest(request, snapshot);
  return JSON.stringify(stableValue({
    schema_version: 2,
    ...normalized,
    recipient_policy_hash: createHash("sha256").update(JSON.stringify(stableValue(snapshot.document))).digest("hex"),
  }));
}

export function contentDigest(request, options) {
  return createHash("sha256").update(canonicalRequest(request, options)).digest("hex");
}

function epochMs(value) {
  const parsed = value instanceof Date ? value.getTime() : new Date(value ?? Date.now()).getTime();
  if (!Number.isFinite(parsed)) throw new ApprovalError("INPUT_INVALID", "approval timestamp is invalid");
  return parsed;
}

function tokenHash(token) {
  return createHash("sha256").update(token).digest("hex");
}

function storePathFor(storePath) {
  return storePath || paths.approvalStore;
}

function lockPathFor(storePath) {
  return `${storePath}.lock`;
}

function readRecords(storePath) {
  if (!existsSync(storePath)) return [];
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(storePath, "utf8"));
  } catch {
    throw new ApprovalError("APPROVAL_STORE_INVALID", "approval store is invalid; refusing to continue");
  }
  if (!parsed || parsed.schema_version !== STORE_VERSION || !Array.isArray(parsed.records)) {
    throw new ApprovalError("APPROVAL_STORE_INVALID", "approval store is invalid; refusing to continue");
  }
  return parsed.records;
}

function writeRecords(storePath, records) {
  mkdirSync(dirname(storePath), { recursive: true });
  const tempPath = `${storePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tempPath, `${JSON.stringify({ schema_version: STORE_VERSION, records }, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tempPath, 0o600);
    replacePath(tempPath, storePath, { platform: process.platform });
    chmodSync(storePath, 0o600);
  } catch (error) {
    try { unlinkSync(tempPath); } catch {}
    throw new ApprovalError("APPROVAL_STORE_WRITE_FAILED", "approval store could not be updated", { retryable: true, cause: error });
  }
}

function withStoreLock(storePath, operation) {
  mkdirSync(dirname(storePath), { recursive: true });
  const lockPath = lockPathFor(storePath);
  let descriptor;
  try {
    descriptor = openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw new ApprovalError("APPROVAL_STORE_BUSY", "approval operation is already in progress", { retryable: true });
    }
    throw new ApprovalError("APPROVAL_STORE_LOCK_FAILED", "approval store could not be locked", { retryable: true });
  }
  try {
    return operation();
  } finally {
    try { closeSync(descriptor); } catch {}
    try { unlinkSync(lockPath); } catch {}
  }
}

function makeToken() {
  return `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
}

function makeHandle() {
  return `${HANDLE_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export function createApprovalToken({ request, forceRequired = false, now = new Date(), ttlMs = DEFAULT_TTL_MS, storePath, policy } = {}) {
  const targetStore = storePathFor(storePath);
  const nowMs = epochMs(now);
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > 24 * 60 * 60 * 1000) {
    throw new ApprovalError("INPUT_INVALID", "approval token lifetime is invalid");
  }
  const digest = contentDigest(request, { policy });
  const token = makeToken();
  const handle = makeHandle();
  const expiresAt = new Date(nowMs + ttlMs).toISOString();
  const record = {
    token_hash: tokenHash(token),
    handle_hash: tokenHash(handle),
    content_digest: digest,
    expires_at: expiresAt,
    force_required: Boolean(forceRequired || request?.force_required),
    created_at: new Date(nowMs).toISOString(),
  };
  withStoreLock(targetStore, () => {
    const records = readRecords(targetStore).filter((entry) => {
      const expires = new Date(entry?.expires_at || 0).getTime();
      return Number.isFinite(expires) && expires > nowMs;
    });
    writeRecords(targetStore, [...records, record]);
  });
  return {
    approval_token: token,
    approval_handle: handle,
    content_digest: digest,
    expires_at: expiresAt,
    force_required: record.force_required,
  };
}

function sameHash(left, right) {
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(right, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function consumeApprovalToken({ token, handle, request, force = false, now = new Date(), storePath } = {}) {
  const byHandle = typeof handle === "string" && handle.length > 0;
  if (byHandle ? !HANDLE_PATTERN.test(handle) : (typeof token !== "string" || !TOKEN_PATTERN.test(token))) {
    throw new ApprovalError("APPROVAL_TOKEN_INVALID", "approval token is invalid");
  }
  const targetStore = storePathFor(storePath);
  const nowMs = epochMs(now);
  const digest = contentDigest(request);
  return withStoreLock(targetStore, () => {
    const records = readRecords(targetStore);
    const hash = tokenHash(byHandle ? handle : token);
    const field = byHandle ? "handle_hash" : "token_hash";
    const index = records.findIndex((entry) => typeof entry?.[field] === "string" && sameHash(entry[field], hash));
    if (index < 0) throw new ApprovalError("APPROVAL_TOKEN_INVALID", "approval token is invalid or already used");
    const record = records[index];
    const expires = new Date(record.expires_at || 0).getTime();
    if (!Number.isFinite(expires) || expires <= nowMs) {
      writeRecords(targetStore, records.filter((_, itemIndex) => itemIndex !== index));
      throw new ApprovalError("APPROVAL_TOKEN_EXPIRED", "approval token has expired");
    }
    if (record.content_digest !== digest) {
      throw new ApprovalError("APPROVAL_CONTENT_MISMATCH", "approval token does not match the current request");
    }
    if (record.force_required && !force) {
      throw new ApprovalError("APPROVAL_FORCE_REQUIRED", "explicit force confirmation is required for this recipient");
    }
    writeRecords(targetStore, records.filter((_, itemIndex) => itemIndex !== index));
    return { ok: true, digest };
  });
}

function redactPreview(value) {
  return safeString(value)
    .replace(/(password|passwd|secret|cookie|sid|authorization|access[_-]?token|refresh[_-]?token)\s*[:=]\s*[^\s<,;]+/gi, "$1=[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/gi, "Bearer [REDACTED]");
}

function previewRecipients(request) {
  return {
    to: request.to,
    cc: request.cc,
    bcc: request.bcc,
  };
}

function normalizeInternalSendRequest(request, policy) {
  const source = { ...request };
  delete source.operation;
  delete source.kind;
  delete source.action;
  delete source.force_required;
  if (source.replyTo === null) delete source.replyTo;
  if (source.reply_to === null) delete source.reply_to;
  return normalizeSendRequest(source, { policy });
}

export function previewSendRequest(request, { now = new Date(), ttlMs = DEFAULT_TTL_MS, storePath, policy } = {}) {
  const snapshot = policy ?? assertRecipientPolicyAvailable();
  const normalized = normalizeInternalSendRequest(request, snapshot);
  const approval = createApprovalToken({
    request: normalized,
    forceRequired: normalized.force_required,
    now,
    ttlMs,
    storePath,
    policy: snapshot,
  });
  return createAgentResult({
    command: "send",
    status: "needs_user_action",
    code: "APPROVAL_REQUIRED",
    message: "Send preview is ready; explicit confirmation is required",
    data: {
      preview: describeSendPreview(normalized, { policy: snapshot }),
      content_digest: approval.content_digest,
      expires_at: approval.expires_at,
      approval_token: approval.approval_token,
      approval_handle: approval.approval_handle,
      force_required: approval.force_required,
    },
    sideEffects: { localRead: true, localWrite: true },
    nextAction: { code: "CONFIRM_AND_RETRY_WITH_APPROVAL_TOKEN" },
    retryable: false,
  });
}

/**
 * The redacted view a human is asked to approve, derived from the request
 * alone.
 *
 * It is deliberately separate from `previewSendRequest`: a caller that only
 * needs to *show* the content must not mint a credential in order to describe
 * it, because a credential it never intended to use is a credential that can
 * leak. The UI approval path uses this and binds the content separately.
 */
export function describeSendPreview(request, { policy } = {}) {
  const normalized = normalizeInternalSendRequest(request, policy);
  return {
    ...previewRecipients(normalized),
    subject: redactPreview(normalized.subject),
    html: redactPreview(normalized.html),
    attachments: normalized.attachments.map((item) => basename(item)),
    mode: normalized.mode,
    reply_to: normalized.replyTo,
  };
}

export { DEFAULT_TTL_MS, TOKEN_PREFIX, TOKEN_PATTERN, HANDLE_PATTERN };
