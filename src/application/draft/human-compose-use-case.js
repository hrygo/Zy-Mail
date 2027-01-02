import { createHash } from "node:crypto";
import { basename, relative, resolve, sep } from "node:path";

import { htmlToText, normalizeRecipientAddress } from "../../domain/text.js";
import { hashCanonical, stableStringify } from "../../domain/canonical.js";
import { WorkspaceError } from "../../domain/errors.js";
import { assertIdempotencyKey, assertPublicId, IDEMPOTENCY_KEY_PATTERN_SOURCE, newPublicId } from "../../domain/ids.js";
import { normalizeHumanComposeMode, normalizeReplyScope } from "../../domain/draft/compose-intent.js";
import { createHumanComposeIntentUseCase } from "./compose-intent-use-case.js";

/**
 * Human compose session use case (application layer).
 *
 * Create/update/read compose sessions, stage and remove attachment bytes,
 * discard (withdraw) or prune sessions, and claim/finish/reconcile send
 * attempts. All I/O — filesystem, sqlite via the injected `db`, idempotency,
 * HTML sanitisation, signature injection and attachment path resolution — is
 * injected by the legacy facade `src/services/human-compose-service.js`.
 */

const MAX_RECIPIENTS = 100;
const MAX_SUBJECT_LENGTH = 998;
const MAX_BODY_LENGTH = 1_000_000;
const MAX_FILENAME_LENGTH = 255;
const MAX_ATTACHMENTS = 20;
const MAX_IDENTIFIER_LENGTH = 998;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;
const HEADER_CONTROL_PATTERN = /[\r\n]/u;
const MEDIA_TYPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/u;
const STATUSES = new Set(["editing", "sending", "sent_verified", "sent_unverified", "failed", "discarded"]);
const EDITABLE_STATUSES = new Set(["editing", "failed"]);
const SEND_RESULT_STATUSES = new Set(["sent_verified", "sent_unverified", "failed_before_accept"]);
const CREATE_FIELDS = new Set(["request_id", "to", "cc", "bcc", "subject", "html_body", "mode", "reply_scope", "source_email_id", "include_attachments"]);
const UPDATE_FIELDS = new Set(["request_id", "expected_version", "to", "cc", "bcc", "subject", "html_body"]);

function composeError(code, message, status = 400, details, retryable = false) {
  return new WorkspaceError(code, message, { status, details, retryable });
}

function assertObject(value, message = "Compose request body is invalid") {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw composeError("COMPOSE_INPUT_INVALID", message);
}

function rejectUnknownFields(value, allowed) {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) throw composeError("COMPOSE_INPUT_INVALID", "Compose request contains unsupported fields", 400, { fields: unknown });
}

function nowIso(clock) {
  const value = typeof clock === "function" ? clock() : clock;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError("Invalid human compose clock value");
  return date.toISOString();
}

function normalizeRequestId(value) {
  try {
    return assertIdempotencyKey(value, "req");
  } catch {
    throw composeError(
      "COMPOSE_REQUEST_ID_INVALID",
      `Compose request_id must match ${IDEMPOTENCY_KEY_PATTERN_SOURCE} — "req_" followed by 8 to 128 letters, digits, hyphens or underscores.`,
    );
  }
}

function normalizeComposeId(value) {
  try {
    return assertPublicId(value, "hc");
  } catch {
    throw composeError("COMPOSE_ID_INVALID", "Compose ID is invalid");
  }
}

function normalizeAttachmentId(value) {
  try {
    return assertPublicId(value, "ha");
  } catch {
    throw composeError("COMPOSE_ATTACHMENT_ID_INVALID", "Compose attachment ID is invalid");
  }
}

function normalizeSendId(value) {
  try {
    return assertPublicId(value, "hs");
  } catch {
    throw composeError("COMPOSE_SEND_ID_INVALID", "Compose send ID is invalid");
  }
}

function expectedVersion(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw composeError("COMPOSE_VERSION_INVALID", "Compose expected_version is invalid");
  return value;
}

function normalizeSubject(value, { required = false } = {}) {
  if (typeof value !== "string" || value.length > MAX_SUBJECT_LENGTH || CONTROL_CHARACTER_PATTERN.test(value) || HEADER_CONTROL_PATTERN.test(value)) {
    throw composeError("COMPOSE_SUBJECT_INVALID", "Compose subject is invalid");
  }
  const normalized = value.trim();
  if (required && !normalized) throw composeError("COMPOSE_SUBJECT_REQUIRED", "发送前必须填写主题");
  return normalized;
}

function normalizeHtml(value, sanitizeHumanComposeHtml) {
  if (typeof value !== "string" || value.length > MAX_BODY_LENGTH || CONTROL_CHARACTER_PATTERN.test(value)) {
    throw composeError("COMPOSE_BODY_INVALID", "Compose body is invalid");
  }
  const html = sanitizeHumanComposeHtml(value);
  if (html.length > MAX_BODY_LENGTH) throw composeError("COMPOSE_BODY_INVALID", "Compose body is too long");
  return { html, text: htmlToText(html) };
}

function signComposeContent(content, withInstalledMailSignature) {
  const html = withInstalledMailSignature(content.html_body);
  if (html === content.html_body) return content;
  if (html.length > MAX_BODY_LENGTH) throw composeError("COMPOSE_BODY_INVALID", "Compose body with signature is too long");
  return { ...content, html_body: html, text_body: htmlToText(html) };
}

function normalizeRecipients(value, field) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_RECIPIENTS) {
    throw composeError("COMPOSE_RECIPIENTS_INVALID", `${field} 收件人列表无效`);
  }
  const normalized = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length > MAX_IDENTIFIER_LENGTH || CONTROL_CHARACTER_PATTERN.test(item)) {
      throw composeError("COMPOSE_RECIPIENT_INVALID", `${field} 包含无效收件人`);
    }
    const address = normalizeRecipientAddress(item);
    if (!address) throw composeError("COMPOSE_RECIPIENT_INVALID", `${field} 包含无效收件人`);
    if (!normalized.includes(address)) normalized.push(address);
  }
  return normalized;
}

function rejectCrossFieldDuplicates(recipientLists) {
  const seen = new Map();
  for (const [field, values] of Object.entries(recipientLists)) {
    for (const value of values) {
      const previous = seen.get(value);
      if (previous && previous !== field) {
        throw composeError("COMPOSE_RECIPIENT_DUPLICATE", "同一地址不能同时出现在多个收件人字段", 400, { address: value, fields: [previous, field] });
      }
      seen.set(value, field);
    }
  }
}

function normalizeContent(input, { allowMissing = false, sanitizeHumanComposeHtml } = {}) {
  assertObject(input);
  const recipients = {
    to: normalizeRecipients(input.to, "To"),
    cc: normalizeRecipients(input.cc, "Cc"),
    bcc: normalizeRecipients(input.bcc, "Bcc"),
  };
  rejectCrossFieldDuplicates(recipients);
  const subject = normalizeSubject(input.subject ?? "");
  const body = normalizeHtml(input.html_body ?? "", sanitizeHumanComposeHtml);
  if (!allowMissing && !Object.hasOwn(input, "html_body")) {
    throw composeError("COMPOSE_BODY_INVALID", "Compose body is required");
  }
  return { ...recipients, subject, html_body: body.html, text_body: body.text };
}

function parseJsonArray(value) {
  try {
    const result = JSON.parse(value || "[]");
    return Array.isArray(result) ? result : [];
  } catch {
    return [];
  }
}

function parseJsonObject(value) {
  try {
    const result = JSON.parse(value || "{}");
    return result && typeof result === "object" && !Array.isArray(result) ? result : {};
  } catch {
    return {};
  }
}

function normalizeSender(sender) {
  const name = typeof sender?.name === "string" ? sender.name.trim() : "";
  const email = typeof sender?.email === "string" ? sender.email.trim() : "";
  return { name, email };
}

function safeStoragePath(root, composeId, attachmentId) {
  const target = resolve(root, composeId, attachmentId);
  const rootPath = resolve(root);
  const relativePath = relative(rootPath, target);
  if (!relativePath || relativePath.startsWith(`..${sep}`) || relativePath === ".." || relativePath.includes(`..${sep}`)) {
    throw composeError("COMPOSE_ATTACHMENT_STORAGE_INVALID", "Compose attachment storage location is invalid", 500, undefined, true);
  }
  return target;
}

function cleanSourceAttachmentFilename(value) {
  const base = basename(String(value || "attachment"))
    .replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, "_")
    .trim()
    .slice(0, MAX_FILENAME_LENGTH);
  return base || "attachment";
}

function safeFilename(value) {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_FILENAME_LENGTH || CONTROL_CHARACTER_PATTERN.test(value)) {
    throw composeError("COMPOSE_ATTACHMENT_NAME_INVALID", "Attachment filename is invalid");
  }
  const name = basename(value.trim());
  if (!name || name === "." || name === ".." || name !== value.trim() || name.includes("\\") || name.includes("/")) {
    throw composeError("COMPOSE_ATTACHMENT_NAME_INVALID", "Attachment filename is invalid");
  }
  return name;
}

function safeMediaType(value) {
  if (value === undefined || value === null || value === "") return "application/octet-stream";
  if (typeof value !== "string" || value.length > 255 || !MEDIA_TYPE_PATTERN.test(value.trim())) {
    throw composeError("COMPOSE_ATTACHMENT_TYPE_INVALID", "Attachment media type is invalid");
  }
  return value.trim().toLowerCase();
}

function intentHashValue(intent = null) {
  return {
    mode: intent?.compose_mode || intent?.mode || "new",
    reply_scope: intent?.reply_scope || intent?.replyScope || "sender",
    source_email_id: intent?.source_email_id ?? intent?.sourceEmailId ?? null,
    reply_to_api_mid: intent?.reply_to_api_mid ?? intent?.replyToApiMid ?? null,
    reply_target_rfc_message_id: intent?.reply_target_rfc_message_id
      ?? intent?.replyTargetRfcMessageId
      ?? null,
  };
}

function contentHash(content, attachments, intent = null) {
  return hashCanonical("human-compose-content", 1, {
    schema_version: 1,
    to: content.to,
    cc: content.cc,
    bcc: content.bcc,
    subject: content.subject,
    html_body: content.html_body,
    intent: intentHashValue(intent),
    attachments: attachments.map((item) => ({
      attachment_id: item.attachment_id,
      filename: item.filename,
      media_type: item.media_type,
      size: item.size,
      content_hash: item.content_hash,
    })),
  });
}

function publicIntent(row) {
  const mode = row.compose_mode || "new";
  const snapshot = parseJsonObject(row.target_snapshot_json);
  return {
    mode,
    reply_scope: row.reply_scope || "sender",
    source_email_id: row.source_email_id ?? null,
    source: mode === "new" ? null : (snapshot.source || null),
  };
}

function publicAttachment(row) {
  return {
    attachment_id: row.attachment_id,
    filename: row.filename,
    media_type: row.media_type,
    size: row.size,
    content_hash: row.content_hash,
    status: "staged",
    created_at: row.created_at,
  };
}

function publicAttempt(row) {
  return {
    schema_version: 1,
    send_id: row.send_id,
    compose_id: row.compose_id,
    request_id: row.request_id,
    state: row.state,
    status: row.result_status,
    server_accepted: row.server_accepted === 1,
    sent_api_mid: row.sent_api_mid || null,
    sent_rfc_message_id: row.sent_rfc_message_id || null,
    verification: parseJsonObject(row.verification_json),
    result: row.result_json ? parseJsonObject(row.result_json) : null,
    error_code: row.error_code || null,
    error_message: row.error_message || null,
    started_at: row.started_at,
    finished_at: row.finished_at || null,
  };
}

export function createHumanComposeUseCase({
  db,
  clock = () => Date.now(),
  storageRoot,
  attachmentRoot,
  attachmentDownloader = null,
  sender = { name: "", email: "" },
  idempotencyStore = null,
  draftTtlDays = 30,
  trivialDraftTtlDays = 3,
  ephemeralDraftTtlHours = 24,
  emptyDraftTtlDays = Math.max(1, Math.round(ephemeralDraftTtlHours / 24)),
  // Injected collaborators (adapters/ports). The legacy facade wires them.
  existsSync,
  mkdir,
  readFile,
  rm,
  writeFile,
  createOperationIdempotencyAdapter,
  MAX_SEND_ATTACHMENT_BYTES,
  sanitizeHumanComposeHtml,
  withInstalledMailSignature,
  resolveExistingAttachmentPath,
} = {}) {
  if (!db) throw new TypeError("Human compose service requires db");
  for (const [name, value] of Object.entries({
    existsSync,
    mkdir,
    readFile,
    rm,
    writeFile,
    createOperationIdempotencyAdapter,
    sanitizeHumanComposeHtml,
    withInstalledMailSignature,
    resolveExistingAttachmentPath,
  })) {
    if (typeof value !== "function") {
      throw new TypeError(`HumanComposeUseCase requires the ${name} collaborator`);
    }
  }
  if (!Number.isSafeInteger(MAX_SEND_ATTACHMENT_BYTES) || MAX_SEND_ATTACHMENT_BYTES <= 0) {
    throw new TypeError("HumanComposeUseCase requires MAX_SEND_ATTACHMENT_BYTES");
  }
  if (typeof storageRoot !== "string" || !storageRoot || typeof attachmentRoot !== "string" || !attachmentRoot) {
    throw new TypeError("HumanComposeUseCase requires storageRoot and attachmentRoot");
  }
  const MAX_TOTAL_ATTACHMENT_BYTES = MAX_SEND_ATTACHMENT_BYTES;
  const buildIntent = createHumanComposeIntentUseCase({ db });
  const composeStorageRoot = resolve(storageRoot);
  const composeSender = normalizeSender(sender);
  const idempotency = idempotencyStore || createOperationIdempotencyAdapter({ db, clock });

  function getRow(composeId) {
    const row = db.prepare("SELECT * FROM human_compose_sessions WHERE compose_id = ?").get(normalizeComposeId(composeId));
    if (!row) throw composeError("COMPOSE_NOT_FOUND", "Compose session is not available", 404);
    return row;
  }

  function attachmentRows(composeId) {
    return db.prepare(`
      SELECT attachment_id, compose_id, filename, media_type, size, content_hash, storage_key, created_at
        FROM human_compose_attachments
       WHERE compose_id = ?
       ORDER BY created_at ASC, rowid ASC
    `).all(composeId);
  }

  function stripHtmlToPlainText(html) {
    if (typeof html !== "string") return "";
    return html
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
      .replace(/<blockquote\b[^>]*>[\s\S]*?<\/blockquote>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/&(#\d+|#[xX][0-9a-fA-F]+|[a-zA-Z]+);/gi, " ")
      .replace(/[\u200B-\u200D\uFEFF]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function classifyDraftValue(row, attachments = null) {
    let attachmentCount = 0;
    if (attachments !== null) {
      attachmentCount = attachments.length;
    } else {
      attachmentCount = Number(
        db.prepare("SELECT COUNT(*) AS count FROM human_compose_attachments WHERE compose_id = ?")
          .get(row.compose_id)?.count || 0,
      );
    }
    // Any draft with staged attachments has material value
    if (attachmentCount > 0) return "substantive";

    const userText = stripHtmlToPlainText(row.html_body) || (typeof row.text_body === "string" ? row.text_body.trim() : "");
    const isReplyOrForward = row.compose_mode === "reply" || row.compose_mode === "forward" || row.compose_mode === "threaded-forward";
    const userSubject = isReplyOrForward ? "" : (typeof row.subject === "string" ? row.subject.trim() : "");
    const recipients = isReplyOrForward ? [] : parseJsonArray(row.to_json);

    // 1. Ephemeral (0-value / ghost draft):
    // - For reply / forward: user didn't write any body text (pure template)
    if (isReplyOrForward && userText.length === 0) {
      return "ephemeral";
    }
    // - For new mail: no subject, no recipients, and body <= 3 chars (e.g. "", "1", "a")
    if (!isReplyOrForward && userText.length <= 3 && userSubject.length === 0 && recipients.length === 0) {
      return "ephemeral";
    }

    // 2. Trivial (low-value fragment draft):
    // - For reply / forward: user only typed trivial words (< 6 chars like "好的", "收到", "ok")
    if (isReplyOrForward && userText.length < 6) {
      return "trivial";
    }
    // - For new mail:
    //   * has only recipients or empty subject, and body is brief (< 20 chars)
    //   * or completely missing subject and body is < 20 chars
    if (!isReplyOrForward) {
      if (userSubject.length === 0 && userText.length < 20) {
        return "trivial";
      }
      if (userText.length === 0 && (userSubject.length < 5 || recipients.length === 0)) {
        return "trivial";
      }
    }
    // - Abandoned failed send attempt with very short text (< 50 chars)
    if (row.status === "failed" && userText.length < 50) {
      return "trivial";
    }

    // 3. Substantive (meaningful draft):
    return "substantive";
  }

  function isDraftEmpty(row, attachments = null) {
    return classifyDraftValue(row, attachments) === "ephemeral";
  }

  function sessionDto(row) {
    const attachments = attachmentRows(row.compose_id);
    const content = {
      to: parseJsonArray(row.to_json),
      cc: parseJsonArray(row.cc_json),
      bcc: parseJsonArray(row.bcc_json),
      subject: row.subject,
      html_body: row.html_body,
    };
    const intent = publicIntent(row);
    const isStaleDraftCandidate = EDITABLE_STATUSES.has(row.status);
    const draftValue = isStaleDraftCandidate ? classifyDraftValue(row, attachments) : null;
    let ttlMs = null;
    if (isStaleDraftCandidate) {
      if (draftValue === "ephemeral" && ephemeralDraftTtlHours > 0) {
        ttlMs = ephemeralDraftTtlHours * 3600 * 1000;
      } else if (draftValue === "trivial" && trivialDraftTtlDays > 0) {
        ttlMs = trivialDraftTtlDays * 86400000;
      } else if (draftValue === "substantive" && draftTtlDays > 0) {
        ttlMs = draftTtlDays * 86400000;
      }
    }
    const expiresAt = isStaleDraftCandidate && ttlMs !== null
      ? new Date(new Date(row.updated_at).getTime() + ttlMs).toISOString()
      : null;
    return {
      schema_version: 1,
      compose_id: row.compose_id,
      version: row.version,
      status: row.status,
      from: composeSender,
      ...content,
      text_body: row.text_body,
      content_hash: contentHash(content, attachments, row),
      intent,
      attachments: attachments.map(publicAttachment),
      active_send_id: row.active_send_id || null,
      last_send_id: row.last_send_id || null,
      sent_api_mid: row.sent_api_mid || null,
      sent_rfc_message_id: row.sent_rfc_message_id || null,
      last_error_code: row.last_error_code || null,
      last_error_at: row.last_error_at || null,
      created_at: row.created_at,
      updated_at: row.updated_at,
      sent_at: row.sent_at || null,
      discarded_at: row.discarded_at || null,
      draft_value: draftValue,
      expires_at: expiresAt,
    };
  }

  function event({ composeId, eventType, payload = {}, createdAt }) {
    const eventId = newPublicId("he");
    db.prepare(`
      INSERT INTO human_compose_events (event_id, compose_id, event_type, payload_json, actor, created_at)
      VALUES (?, ?, ?, ?, 'local_user', ?)
    `).run(eventId, composeId, eventType, stableStringify(payload), createdAt);
    return eventId;
  }

  function beginOperation(operation, requestId, request) {
    return idempotency.begin({
      operationId: `hcs:${operation}:${requestId}`,
      operation: `human-compose.${operation}`,
      request,
    });
  }

  function completeOperation(operation, requestId, response, resultId, resultType) {
    return idempotency.complete(`hcs:${operation}:${requestId}`, { response, resultId, resultType });
  }

  function tombstoneOperation(operation, requestId) {
    try {
      idempotency.tombstone(`hcs:${operation}:${requestId}`);
    } catch {
      // The original failure is more useful than an idempotency cleanup error.
    }
  }

  async function createSession(input = {}) {
    assertObject(input);
    rejectUnknownFields(input, CREATE_FIELDS);
    const requestId = normalizeRequestId(input.request_id);
    const mode = normalizeHumanComposeMode(input.mode);
    const replyScope = normalizeReplyScope(input.reply_scope, mode);
    const sourceEmailId = input.source_email_id === undefined ? null : input.source_email_id;
    const intent = buildIntent({
      mode,
      replyScope,
      sourceEmailId,
      senderEmail: composeSender.email,
    });
    const requestedContent = normalizeContent({
      ...input,
      to: Object.hasOwn(input, "to") ? input.to : intent.initialContent.to,
      cc: Object.hasOwn(input, "cc") ? input.cc : intent.initialContent.cc,
      bcc: Object.hasOwn(input, "bcc") ? input.bcc : intent.initialContent.bcc,
      subject: Object.hasOwn(input, "subject") ? input.subject : intent.initialContent.subject,
      html_body: input.html_body ?? intent.initialContent.html_body,
    }, { sanitizeHumanComposeHtml });
    const operation = "create";
    const state = beginOperation(operation, requestId, { ...requestedContent, intent: intentHashValue(intent) });
    if (state.status === "replay") return state.response;
    if (state.status === "in_progress") throw composeError("COMPOSE_OPERATION_IN_PROGRESS", "Compose create operation is already in progress", 409, undefined, true);
    let composeId = null;
    try {
      const content = signComposeContent(requestedContent, withInstalledMailSignature);
      composeId = newPublicId("hc");
      const stagedSourceAttachments = [];

      if (input.include_attachments !== false && (mode === "reply" || mode === "forward") && intent.sourceEmailId) {
        const sourceAttRows = db.prepare(`
          SELECT id, email_id, remote_id, filename, mime_type, size, parsed_path
          FROM attachments WHERE email_id = ? ORDER BY id
        `).all(intent.sourceEmailId);

        let runningBytes = 0;
        for (const row of sourceAttRows) {
          if (stagedSourceAttachments.length >= MAX_ATTACHMENTS) break;
          let localPath = resolveExistingAttachmentPath(row.parsed_path, { root: attachmentRoot });
          if (!localPath && typeof attachmentDownloader === "function") {
            try {
              const ensured = await attachmentDownloader(db, row.id, { root: attachmentRoot });
              if (ensured?.path && existsSync(ensured.path)) {
                localPath = ensured.path;
              }
            } catch {
              // 离线或下载失败时跳过
            }
          }
          if (!localPath || !existsSync(localPath)) continue;

          let bytes;
          try {
            bytes = await readFile(localPath);
          } catch {
            continue;
          }
          if (bytes.length > MAX_SEND_ATTACHMENT_BYTES) continue;
          if (runningBytes + bytes.length > MAX_TOTAL_ATTACHMENT_BYTES) break;
          runningBytes += bytes.length;

          const attachmentId = newPublicId("ha");
          const target = safeStoragePath(composeStorageRoot, composeId, attachmentId);
          await mkdir(resolve(composeStorageRoot, composeId), { recursive: true });
          await writeFile(target, bytes, { flag: "wx" });

          const digest = createHash("sha256").update(bytes).digest("hex");
          const filename = cleanSourceAttachmentFilename(row.filename);
          const mediaType = row.mime_type && MEDIA_TYPE_PATTERN.test(row.mime_type)
            ? row.mime_type
            : "application/octet-stream";
          stagedSourceAttachments.push({
            attachmentId,
            filename,
            mediaType,
            size: bytes.length,
            digest,
            storageKey: `${composeId}/${attachmentId}`,
          });
        }
      }

      let response;
      db.transaction(() => {
        const createdAt = nowIso(clock);
        db.prepare(`
          INSERT INTO human_compose_sessions (
            compose_id, version, status, to_json, cc_json, bcc_json, subject, html_body,
            text_body, created_at, updated_at, compose_mode, reply_scope, source_email_id,
            reply_to_api_mid, reply_target_rfc_message_id, target_snapshot_json
          ) VALUES (?, 1, 'editing', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          composeId,
          JSON.stringify(content.to),
          JSON.stringify(content.cc),
          JSON.stringify(content.bcc),
          content.subject,
          content.html_body,
          content.text_body,
          createdAt,
          createdAt,
          intent.mode,
          intent.replyScope,
          intent.sourceEmailId,
          intent.replyToApiMid,
          intent.replyTargetRfcMessageId,
          JSON.stringify(intent.source ? { source: intent.source } : {}),
        );

        for (const att of stagedSourceAttachments) {
          db.prepare(`
            INSERT INTO human_compose_attachments (
              attachment_id, compose_id, filename, media_type, size, content_hash, storage_key, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            att.attachmentId,
            composeId,
            att.filename,
            att.mediaType,
            att.size,
            att.digest,
            att.storageKey,
            createdAt,
          );
        }

        const initialAttachments = stagedSourceAttachments.map((att) => ({
          attachment_id: att.attachmentId,
          filename: att.filename,
          media_type: att.mediaType,
          size: att.size,
          content_hash: att.digest,
        }));

        const eventId = event({
          composeId,
          eventType: "created",
          payload: {
            content_hash: contentHash(content, initialAttachments, intent),
            attachments_count: initialAttachments.length,
          },
          createdAt,
        });

        for (const att of initialAttachments) {
          event({
            composeId,
            eventType: "attachment_added",
            payload: {
              attachment_id: att.attachment_id,
              filename: att.filename,
              media_type: att.media_type,
              size: att.size,
              content_hash: att.content_hash,
              version: 1,
            },
            createdAt,
          });
        }

        response = { ...sessionDto(getRow(composeId)), request_id: requestId, event_id: eventId };
        completeOperation(operation, requestId, response, composeId, "human_compose_session");
      })();
      return response;
    } catch (error) {
      if (composeId) {
        await rm(resolve(composeStorageRoot, composeId), { recursive: true, force: true }).catch(() => {});
      }
      tombstoneOperation(operation, requestId);
      throw error;
    }
  }

  async function updateSession(composeId, input = {}) {
    const normalizedComposeId = normalizeComposeId(composeId);
    assertObject(input);
    rejectUnknownFields(input, UPDATE_FIELDS);
    const requestId = normalizeRequestId(input.request_id);
    const version = expectedVersion(input.expected_version);
    const requestedContent = normalizeContent(input, { sanitizeHumanComposeHtml });
    const operation = "update";
    const beforeUpdate = getRow(normalizedComposeId);
    const state = beginOperation(operation, requestId, {
      compose_id: normalizedComposeId,
      expected_version: version,
      ...requestedContent,
      intent: intentHashValue(beforeUpdate),
    });
    if (state.status === "replay") return state.response;
    if (state.status === "in_progress") throw composeError("COMPOSE_OPERATION_IN_PROGRESS", "Compose update operation is already in progress", 409, undefined, true);
    try {
      const content = signComposeContent(requestedContent, withInstalledMailSignature);
      let response;
      db.transaction(() => {
        const current = getRow(normalizedComposeId);
        if (!EDITABLE_STATUSES.has(current.status)) throw composeError("COMPOSE_NOT_EDITABLE", "Compose session cannot be edited in its current state", 409, { status: current.status });
        if (current.version !== version) {
          throw composeError("COMPOSE_VERSION_CONFLICT", "Compose session was updated elsewhere", 409, { current_version: current.version });
        }
        const updatedAt = nowIso(clock);
        const result = db.prepare(`
          UPDATE human_compose_sessions
             SET version = version + 1, status = 'editing', to_json = ?, cc_json = ?, bcc_json = ?,
                 subject = ?, html_body = ?, text_body = ?, last_error_code = NULL, last_error_at = NULL,
                 updated_at = ?
           WHERE compose_id = ? AND version = ?
        `).run(
          JSON.stringify(content.to), JSON.stringify(content.cc), JSON.stringify(content.bcc),
          content.subject, content.html_body, content.text_body, updatedAt, normalizedComposeId, version,
        );
        if (result.changes !== 1) throw composeError("COMPOSE_VERSION_CONFLICT", "Compose session was updated elsewhere", 409);
        const eventId = event({
          composeId: normalizedComposeId,
          eventType: "updated",
          payload: {
            content_hash: contentHash(content, attachmentRows(normalizedComposeId), current),
            version: version + 1,
          },
          createdAt: updatedAt,
        });
        response = { ...sessionDto(getRow(normalizedComposeId)), request_id: requestId, event_id: eventId };
        completeOperation(operation, requestId, response, normalizedComposeId, "human_compose_session");
      })();
      return response;
    } catch (error) {
      tombstoneOperation(operation, requestId);
      throw error;
    }
  }

  async function addAttachment(composeId, input = {}) {
    const normalizedComposeId = normalizeComposeId(composeId);
    assertObject(input);
    const allowed = new Set(["request_id", "expected_version", "filename", "media_type", "bytes"]);
    rejectUnknownFields(input, allowed);
    const requestId = normalizeRequestId(input.request_id);
    const version = expectedVersion(input.expected_version);
    const filename = safeFilename(input.filename);
    const mediaType = safeMediaType(input.media_type);
    if (!Buffer.isBuffer(input.bytes)) throw composeError("COMPOSE_ATTACHMENT_BYTES_INVALID", "Attachment bytes are invalid");
    if (input.bytes.length > MAX_SEND_ATTACHMENT_BYTES) throw composeError("COMPOSE_ATTACHMENT_TOO_LARGE", "单个附件不能超过 25 MB", 413);
    const digest = `sha256:${createHash("sha256").update(input.bytes).digest("hex")}`;
    const operation = "attachment";
    const state = beginOperation(operation, requestId, {
      compose_id: normalizedComposeId,
      expected_version: version,
      filename,
      media_type: mediaType,
      size: input.bytes.length,
      content_hash: digest,
    });
    if (state.status === "replay") return state.response;
    if (state.status === "in_progress") throw composeError("COMPOSE_OPERATION_IN_PROGRESS", "Compose attachment operation is already in progress", 409, undefined, true);

    const attachmentId = newPublicId("ha");
    const target = safeStoragePath(composeStorageRoot, normalizedComposeId, attachmentId);
    try {
      await mkdir(resolve(composeStorageRoot, normalizedComposeId), { recursive: true });
      await writeFile(target, input.bytes, { flag: "wx" });
      let response;
      db.transaction(() => {
        const current = getRow(normalizedComposeId);
        if (!EDITABLE_STATUSES.has(current.status)) throw composeError("COMPOSE_NOT_EDITABLE", "Compose session cannot be edited in its current state", 409, { status: current.status });
        if (current.version !== version) throw composeError("COMPOSE_VERSION_CONFLICT", "Compose session was updated elsewhere", 409, { current_version: current.version });
        const existing = Number(db.prepare("SELECT COALESCE(SUM(size), 0) AS total FROM human_compose_attachments WHERE compose_id = ?").get(normalizedComposeId).total || 0);
        const count = Number(db.prepare("SELECT COUNT(*) AS count FROM human_compose_attachments WHERE compose_id = ?").get(normalizedComposeId).count || 0);
        if (count >= MAX_ATTACHMENTS) throw composeError("COMPOSE_ATTACHMENT_COUNT_LIMIT", "附件数量已达到上限", 400);
        if (existing + input.bytes.length > MAX_TOTAL_ATTACHMENT_BYTES) throw composeError("COMPOSE_ATTACHMENT_TOTAL_TOO_LARGE", "附件总大小不能超过 25 MB", 413);
        const createdAt = nowIso(clock);
        db.prepare(`
          INSERT INTO human_compose_attachments (
            attachment_id, compose_id, filename, media_type, size, content_hash, storage_key, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(attachmentId, normalizedComposeId, filename, mediaType, input.bytes.length, digest, `${normalizedComposeId}/${attachmentId}`, createdAt);
        db.prepare("UPDATE human_compose_sessions SET version = version + 1, updated_at = ? WHERE compose_id = ? AND version = ?")
          .run(createdAt, normalizedComposeId, version);
        const eventId = event({
          composeId: normalizedComposeId,
          eventType: "attachment_added",
          payload: { attachment_id: attachmentId, filename, media_type: mediaType, size: input.bytes.length, content_hash: digest, version: version + 1 },
          createdAt,
        });
        response = { ...sessionDto(getRow(normalizedComposeId)), request_id: requestId, event_id: eventId };
        completeOperation(operation, requestId, response, attachmentId, "human_compose_attachment");
      })();
      return response;
    } catch (error) {
      await rm(target, { force: true }).catch(() => {});
      tombstoneOperation(operation, requestId);
      throw error;
    }
  }

  async function removeAttachment(composeId, attachmentId, input = {}) {
    const normalizedComposeId = normalizeComposeId(composeId);
    const normalizedAttachmentId = normalizeAttachmentId(attachmentId);
    assertObject(input);
    rejectUnknownFields(input, new Set(["request_id", "expected_version"]));
    const requestId = normalizeRequestId(input.request_id);
    const version = expectedVersion(input.expected_version);
    const operation = "attachment-remove";
    const state = beginOperation(operation, requestId, { compose_id: normalizedComposeId, attachment_id: normalizedAttachmentId, expected_version: version });
    if (state.status === "replay") return state.response;
    if (state.status === "in_progress") throw composeError("COMPOSE_OPERATION_IN_PROGRESS", "Compose attachment operation is already in progress", 409, undefined, true);
    let target = null;
    try {
      let response;
      db.transaction(() => {
        const current = getRow(normalizedComposeId);
        if (!EDITABLE_STATUSES.has(current.status)) throw composeError("COMPOSE_NOT_EDITABLE", "Compose session cannot be edited in its current state", 409, { status: current.status });
        if (current.version !== version) throw composeError("COMPOSE_VERSION_CONFLICT", "Compose session was updated elsewhere", 409, { current_version: current.version });
        const row = db.prepare("SELECT storage_key FROM human_compose_attachments WHERE compose_id = ? AND attachment_id = ?")
          .get(normalizedComposeId, normalizedAttachmentId);
        if (!row) throw composeError("COMPOSE_ATTACHMENT_NOT_FOUND", "Compose attachment is not available", 404);
        target = safeStoragePath(composeStorageRoot, normalizedComposeId, normalizedAttachmentId);
        const createdAt = nowIso(clock);
        db.prepare("DELETE FROM human_compose_attachments WHERE compose_id = ? AND attachment_id = ?")
          .run(normalizedComposeId, normalizedAttachmentId);
        db.prepare("UPDATE human_compose_sessions SET version = version + 1, updated_at = ? WHERE compose_id = ? AND version = ?")
          .run(createdAt, normalizedComposeId, version);
        const eventId = event({ composeId: normalizedComposeId, eventType: "attachment_removed", payload: { attachment_id: normalizedAttachmentId, version: version + 1 }, createdAt });
        response = { ...sessionDto(getRow(normalizedComposeId)), request_id: requestId, event_id: eventId };
        completeOperation(operation, requestId, response, normalizedAttachmentId, "human_compose_attachment");
      })();
      if (target) await rm(target, { force: true }).catch(() => {});
      return response;
    } catch (error) {
      tombstoneOperation(operation, requestId);
      throw error;
    }
  }

  async function discardSession(composeId, input = {}) {
    const normalizedComposeId = normalizeComposeId(composeId);
    assertObject(input);
    rejectUnknownFields(input, new Set(["request_id", "expected_version"]));
    const requestId = normalizeRequestId(input.request_id);
    const version = expectedVersion(input.expected_version);
    const operation = "discard";
    const state = beginOperation(operation, requestId, { compose_id: normalizedComposeId, expected_version: version });
    if (state.status === "replay") return state.response;
    if (state.status === "in_progress") throw composeError("COMPOSE_OPERATION_IN_PROGRESS", "Compose discard operation is already in progress", 409, undefined, true);
    try {
      let response;
      db.transaction(() => {
        const current = getRow(normalizedComposeId);
        if (current.status === "sending") throw composeError("COMPOSE_NOT_DISCARDABLE", "发送期间不能放弃 Compose", 409);
        if (!EDITABLE_STATUSES.has(current.status)) throw composeError("COMPOSE_NOT_DISCARDABLE", "当前 Compose 状态不能放弃", 409, { status: current.status });
        if (current.version !== version) throw composeError("COMPOSE_VERSION_CONFLICT", "Compose session was updated elsewhere", 409, { current_version: current.version });
        const discardedAt = nowIso(clock);
        db.prepare(`
          UPDATE human_compose_sessions
             SET version = version + 1, status = 'discarded', updated_at = ?, discarded_at = ?
           WHERE compose_id = ? AND version = ?
        `).run(discardedAt, discardedAt, normalizedComposeId, version);
        const eventId = event({ composeId: normalizedComposeId, eventType: "discarded", payload: { version: version + 1 }, createdAt: discardedAt });
        response = { ...sessionDto(getRow(normalizedComposeId)), request_id: requestId, event_id: eventId };
        completeOperation(operation, requestId, response, normalizedComposeId, "human_compose_session");
      })();
      await rm(resolve(composeStorageRoot, normalizedComposeId), { recursive: true, force: true });
      return response;
    } catch (error) {
      tombstoneOperation(operation, requestId);
      throw error;
    }
  }

  /** Statuses whose staged material is no longer needed: the message is on the server or the draft is gone. */
  const RELEASABLE_STATUSES = new Set(["sent_verified", "discarded"]);

  /**
   * Release the staged attachment material of a finished compose session.
   *
   * A verified delivery means the message already left for the server, so our copy is pure
   * duplication; a discarded draft is gone by definition. The work is idempotent, best effort and
   * never part of any request's success criteria: an interrupted release is retried by the startup
   * sweep (`reconcileStagedMaterial`).
   */
  async function releaseStagedMaterial(composeId) {
    const normalizedComposeId = normalizeComposeId(composeId);
    const current = getRow(normalizedComposeId);
    if (!RELEASABLE_STATUSES.has(current.status)) return false;
    const dir = resolve(composeStorageRoot, normalizedComposeId);
    const existed = existsSync(dir);
    try {
      await rm(dir, { recursive: true, force: true });
    } catch {
      return false;
    }
    if (existed) {
      event({
        composeId: normalizedComposeId,
        eventType: "attachments_released",
        payload: { reason: current.status },
        createdAt: nowIso(clock),
      });
    }
    return existed;
  }

  function pruneStaleSessionsSync({
    draftTtlDays: ttlDays = draftTtlDays,
    trivialDraftTtlDays: trivialTtlDays = trivialDraftTtlDays,
    ephemeralDraftTtlHours: ephemeralTtlHours = ephemeralDraftTtlHours,
    emptyDraftTtlDays: emptyTtlDays = null,
    now = clock,
  } = {}) {
    const nowDate = new Date(typeof now === "function" ? now() : now);
    if (!Number.isFinite(nowDate.getTime())) throw new TypeError("Invalid clock for pruneStaleSessions");

    const effectiveEphemeralHours = emptyTtlDays !== null ? emptyTtlDays * 24 : ephemeralTtlHours;

    const substantiveTtlMs = typeof ttlDays === "number" && ttlDays > 0 ? ttlDays * 86400000 : null;
    const trivialTtlMs = typeof trivialTtlDays === "number" && trivialTtlDays > 0 ? trivialTtlDays * 86400000 : null;
    const ephemeralTtlMs = typeof effectiveEphemeralHours === "number" && effectiveEphemeralHours > 0
      ? effectiveEphemeralHours * 3600 * 1000
      : null;

    if (substantiveTtlMs === null && trivialTtlMs === null && ephemeralTtlMs === null) {
      return { prunedCount: 0, prunedIds: [] };
    }

    const substantiveCutoff = substantiveTtlMs !== null ? new Date(nowDate.getTime() - substantiveTtlMs).toISOString() : null;
    const trivialCutoff = trivialTtlMs !== null ? new Date(nowDate.getTime() - trivialTtlMs).toISOString() : null;
    const ephemeralCutoff = ephemeralTtlMs !== null ? new Date(nowDate.getTime() - ephemeralTtlMs).toISOString() : null;

    // Use the most recent (maximum) cutoff across the enabled tiers to scan candidate rows from SQLite
    const cutoffs = [substantiveCutoff, trivialCutoff, ephemeralCutoff].filter(Boolean);
    const queryCutoff = cutoffs.reduce((max, cur) => (cur > max ? cur : max), cutoffs[0]);

    const candidates = db.prepare(`
      SELECT s.compose_id, s.version, s.status, s.subject, s.to_json, s.html_body, s.text_body, s.compose_mode, s.updated_at,
             COUNT(a.attachment_id) AS attachment_count
        FROM human_compose_sessions s
        LEFT JOIN human_compose_attachments a ON a.compose_id = s.compose_id
       WHERE s.status IN ('editing', 'failed')
         AND s.updated_at < ?
       GROUP BY s.compose_id
       ORDER BY s.updated_at ASC
    `).all(queryCutoff);

    const expiredItems = [];
    for (const row of candidates) {
      const attachments = row.attachment_count > 0 ? [{}] : [];
      const tier = classifyDraftValue(row, attachments);
      if (tier === "ephemeral" && ephemeralCutoff && row.updated_at < ephemeralCutoff) {
        expiredItems.push({ ...row, reason: "ephemeral_ttl_expired" });
      } else if (tier === "trivial" && trivialCutoff && row.updated_at < trivialCutoff) {
        expiredItems.push({ ...row, reason: "trivial_ttl_expired" });
      } else if (tier === "substantive" && substantiveCutoff && row.updated_at < substantiveCutoff) {
        expiredItems.push({ ...row, reason: "substantive_ttl_expired" });
      }
    }

    if (expiredItems.length === 0) {
      return { prunedCount: 0, prunedIds: [] };
    }

    const prunedIds = [];
    const timestamp = nowIso(now);
    db.transaction(() => {
      for (const item of expiredItems) {
        const result = db.prepare(`
          UPDATE human_compose_sessions
             SET version = version + 1, status = 'discarded', updated_at = ?, discarded_at = ?
           WHERE compose_id = ? AND version = ? AND status IN ('editing', 'failed')
        `).run(timestamp, timestamp, item.compose_id, item.version);
        if (result.changes === 1) {
          event({
            composeId: item.compose_id,
            eventType: "discarded",
            payload: { version: item.version + 1, reason: item.reason },
            createdAt: timestamp,
          });
          prunedIds.push(item.compose_id);
        }
      }
    })();

    for (const composeId of prunedIds) {
      void releaseStagedMaterial(composeId).catch(() => {});
    }

    return { prunedCount: prunedIds.length, prunedIds };
  }

  async function pruneStaleSessions(options = {}) {
    const result = pruneStaleSessionsSync(options);
    for (const composeId of result.prunedIds) {
      try {
        await releaseStagedMaterial(composeId);
      } catch {
        // Keep sweeping: directory cleanup failure should not throw
      }
    }
    return result;
  }

  /** Startup sweep: retry every release that never completed (crash mid-send, failed rm, older sessions). */
  async function reconcileStagedMaterial() {
    await pruneStaleSessions().catch(() => {});
    const rows = db.prepare("SELECT compose_id FROM human_compose_sessions WHERE status IN ('sent_verified', 'discarded')").all();
    let released = 0;
    for (const row of rows) {
      try {
        if (await releaseStagedMaterial(row.compose_id)) released += 1;
      } catch {
        // Keep sweeping: one unreadable directory must not stop the others.
      }
    }
    return released;
  }

  function listSessions({ status = null, limit = 50, source_email_id = null } = {}) {
    try {
      pruneStaleSessionsSync();
    } catch {
      // Best-effort pruning before list
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw composeError("COMPOSE_PAGE_SIZE_INVALID", "Compose page size is invalid");
    const statuses = status === null || status === undefined || status === ""
      ? []
      : Array.isArray(status) ? status : [status];
    if (statuses.some((item) => !STATUSES.has(item))) throw composeError("COMPOSE_STATUS_INVALID", "Compose status is invalid");
    let sourceEmailId = null;
    if (source_email_id !== null && source_email_id !== undefined) {
      if (!Number.isSafeInteger(source_email_id) || source_email_id < 1) {
        throw composeError("INVALID_ARGUMENT", "Compose source_email_id is invalid");
      }
      sourceEmailId = source_email_id;
    }
    const conditions = [];
    const params = [];
    if (statuses.length) {
      conditions.push(`status IN (${statuses.map(() => "?").join(",")})`);
      params.push(...statuses);
    }
    if (sourceEmailId !== null) {
      conditions.push("source_email_id = ?");
      params.push(sourceEmailId);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = db.prepare(`SELECT * FROM human_compose_sessions ${where} ORDER BY updated_at DESC, compose_id DESC LIMIT ?`).all(...params, limit);
    return {
      schema_version: 1,
      items: rows.map(sessionDto),
      total: rows.length,
      next: null,
    };
  }

  function getSession(composeId) {
    return sessionDto(getRow(composeId));
  }

  function attachmentSources(composeId) {
    const normalizedComposeId = normalizeComposeId(composeId);
    const rows = attachmentRows(normalizedComposeId);
    return rows.map((row) => {
      const path = safeStoragePath(composeStorageRoot, normalizedComposeId, row.attachment_id);
      if (!existsSync(path)) throw composeError("COMPOSE_ATTACHMENT_MISSING", "Compose attachment material is missing", 409, { attachment_id: row.attachment_id }, true);
      return {
        attachment_id: row.attachment_id,
        filename: row.filename,
        media_type: row.media_type,
        size: row.size,
        content_hash: row.content_hash,
        path,
      };
    });
  }

  function claimSend(composeId, { expected_version: version, request_id: requestId, payload_hash: payloadHash } = {}) {
    const normalizedComposeId = normalizeComposeId(composeId);
    const normalizedVersion = expectedVersion(version);
    const normalizedRequestId = normalizeRequestId(requestId);
    if (typeof payloadHash !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(payloadHash)) throw composeError("COMPOSE_PAYLOAD_HASH_INVALID", "Compose send payload hash is invalid");
    const current = getRow(normalizedComposeId);
    if (current.status === "sending" && current.active_send_id) {
      return { kind: "in_progress", send_id: current.active_send_id, session: sessionDto(current) };
    }
    if (!EDITABLE_STATUSES.has(current.status)) throw composeError("COMPOSE_NOT_SENDABLE", "Compose session cannot be sent in its current state", 409, { status: current.status });
    if (current.version !== normalizedVersion) throw composeError("COMPOSE_VERSION_CONFLICT", "Compose session was updated elsewhere", 409, { current_version: current.version });
    const sendId = newPublicId("hs");
    const startedAt = nowIso(clock);
    db.transaction(() => {
      const result = db.prepare(`
        INSERT INTO human_compose_send_attempts (send_id, compose_id, request_id, payload_hash, state, started_at)
        VALUES (?, ?, ?, ?, 'sending', ?)
      `).run(sendId, normalizedComposeId, normalizedRequestId, payloadHash, startedAt);
      if (result.changes !== 1) throw composeError("COMPOSE_SEND_CONFLICT", "Compose send attempt already exists", 409);
      const update = db.prepare(`
        UPDATE human_compose_sessions
           SET version = version + 1, status = 'sending', active_send_id = ?, last_send_id = ?, last_error_code = NULL,
               last_error_at = NULL, updated_at = ?
         WHERE compose_id = ? AND version = ? AND status IN ('editing', 'failed')
      `).run(sendId, sendId, startedAt, normalizedComposeId, normalizedVersion);
      if (update.changes !== 1) throw composeError("COMPOSE_VERSION_CONFLICT", "Compose session was updated elsewhere", 409);
      event({ composeId: normalizedComposeId, eventType: "send_started", payload: { send_id: sendId, version: normalizedVersion + 1 }, createdAt: startedAt });
    })();
    return { kind: "claimed", send_id: sendId, session: getSession(normalizedComposeId) };
  }

  function getSendRow(composeId, sendId) {
    const normalizedComposeId = normalizeComposeId(composeId);
    const normalizedSendId = normalizeSendId(sendId);
    const row = db.prepare("SELECT * FROM human_compose_send_attempts WHERE compose_id = ? AND send_id = ?")
      .get(normalizedComposeId, normalizedSendId);
    if (!row) throw composeError("COMPOSE_SEND_NOT_FOUND", "Compose send attempt is not available", 404);
    return row;
  }

  function finishSend(composeId, sendId, {
    status,
    serverAccepted = false,
    sentApiMid = null,
    sentRfcMessageId = null,
    verification = {},
    result = {},
    errorCode = null,
    errorMessage = null,
  } = {}) {
    const normalizedComposeId = normalizeComposeId(composeId);
    const normalizedSendId = normalizeSendId(sendId);
    if (!SEND_RESULT_STATUSES.has(status)) throw composeError("COMPOSE_SEND_STATUS_INVALID", "Compose send result status is invalid", 500, undefined, true);
    const currentAttempt = getSendRow(normalizedComposeId, normalizedSendId);
    if (currentAttempt.state === "completed") return { session: getSession(normalizedComposeId), attempt: publicAttempt(currentAttempt) };
    const finishedAt = nowIso(clock);
    const sessionStatus = status === "sent_verified" ? "sent_verified" : status === "sent_unverified" ? "sent_unverified" : "failed";
    db.transaction(() => {
      db.prepare(`
        UPDATE human_compose_send_attempts
           SET state = 'completed', result_status = ?, server_accepted = ?, sent_api_mid = ?,
               sent_rfc_message_id = ?, verification_json = ?, result_json = ?, error_code = ?,
               error_message = ?, finished_at = ?
         WHERE compose_id = ? AND send_id = ? AND state = 'sending'
      `).run(
        status,
        serverAccepted ? 1 : 0,
        sentApiMid,
        sentRfcMessageId,
        stableStringify(verification),
        stableStringify(result),
        errorCode,
        errorMessage ? String(errorMessage).slice(0, 300) : null,
        finishedAt,
        normalizedComposeId,
        normalizedSendId,
      );
      db.prepare(`
        UPDATE human_compose_sessions
           SET version = version + 1, status = ?, active_send_id = NULL, sent_api_mid = ?,
               sent_rfc_message_id = ?, last_error_code = ?, last_error_at = ?,
               sent_at = CASE WHEN ? IN ('sent_verified', 'sent_unverified') THEN ? ELSE sent_at END,
               updated_at = ?
         WHERE compose_id = ? AND active_send_id = ? AND status = 'sending'
      `).run(
        sessionStatus,
        sentApiMid,
        sentRfcMessageId,
        errorCode,
        errorCode ? finishedAt : null,
        status,
        status === "sent_verified" || status === "sent_unverified" ? finishedAt : null,
        finishedAt,
        normalizedComposeId,
        normalizedSendId,
      );
      const eventType = status === "sent_verified" ? "send_verified" : status === "sent_unverified" ? "send_unverified" : "send_failed";
      event({ composeId: normalizedComposeId, eventType, payload: { send_id: normalizedSendId, status, server_accepted: Boolean(serverAccepted) }, createdAt: finishedAt });
    })();
    // Release outside the transaction: the send's outcome must not depend on local file cleanup.
    if (sessionStatus === "sent_verified") void releaseStagedMaterial(normalizedComposeId).catch(() => {});
    return { session: getSession(normalizedComposeId), attempt: publicAttempt(getSendRow(normalizedComposeId, normalizedSendId)) };
  }

  function reconcileSend(composeId, sendId, {
    status,
    serverAccepted = true,
    sentApiMid = null,
    sentRfcMessageId = null,
    verification = {},
    result = {},
    errorCode = null,
    errorMessage = null,
  } = {}) {
    const normalizedComposeId = normalizeComposeId(composeId);
    const normalizedSendId = normalizeSendId(sendId);
    if (!SEND_RESULT_STATUSES.has(status)) throw composeError("COMPOSE_SEND_STATUS_INVALID", "Compose send result status is invalid", 500, undefined, true);
    const currentAttempt = getSendRow(normalizedComposeId, normalizedSendId);
    if (currentAttempt.state !== "completed" || currentAttempt.result_status !== "sent_unverified") {
      return { session: getSession(normalizedComposeId), attempt: publicAttempt(currentAttempt) };
    }
    const finishedAt = nowIso(clock);
    const sessionStatus = status === "sent_verified" ? "sent_verified" : "sent_unverified";
    db.transaction(() => {
      db.prepare(`
        UPDATE human_compose_send_attempts
           SET result_status = ?, server_accepted = ?, sent_api_mid = COALESCE(?, sent_api_mid),
               sent_rfc_message_id = COALESCE(?, sent_rfc_message_id), verification_json = ?,
               result_json = ?, error_code = ?, error_message = ?, finished_at = ?
         WHERE compose_id = ? AND send_id = ? AND state = 'completed' AND result_status = 'sent_unverified'
      `).run(
        status,
        serverAccepted ? 1 : 0,
        sentApiMid,
        sentRfcMessageId,
        stableStringify(verification),
        stableStringify(result),
        errorCode,
        errorMessage ? String(errorMessage).slice(0, 300) : null,
        finishedAt,
        normalizedComposeId,
        normalizedSendId,
      );
      db.prepare(`
        UPDATE human_compose_sessions
           SET version = version + 1, status = ?, sent_api_mid = COALESCE(?, sent_api_mid),
               sent_rfc_message_id = COALESCE(?, sent_rfc_message_id), last_error_code = ?,
               last_error_at = ?, sent_at = CASE WHEN ? = 'sent_verified' THEN ? ELSE sent_at END,
               updated_at = ?
         WHERE compose_id = ? AND status = 'sent_unverified'
      `).run(
        sessionStatus,
        sentApiMid,
        sentRfcMessageId,
        errorCode,
        errorCode ? finishedAt : null,
        status,
        status === "sent_verified" ? finishedAt : null,
        finishedAt,
        normalizedComposeId,
      );
      event({ composeId: normalizedComposeId, eventType: status === "sent_verified" ? "send_verified" : "send_unverified", payload: { send_id: normalizedSendId, status, server_accepted: Boolean(serverAccepted), reverified: true }, createdAt: finishedAt });
    })();
    // A re-verified delivery now owns the material on the server side too.
    if (sessionStatus === "sent_verified") void releaseStagedMaterial(normalizedComposeId).catch(() => {});
    return { session: getSession(normalizedComposeId), attempt: publicAttempt(getSendRow(normalizedComposeId, normalizedSendId)) };
  }

  function getSendAttempt(composeId, sendId) {
    return publicAttempt(getSendRow(composeId, sendId));
  }

  // Delivery needs the immutable target binding, while the public session DTO
  // intentionally omits Coremail identifiers. Keep this boundary internal to
  // the human-compose send service so API consumers cannot use it to forge a
  // reply target.
  function getSendContext(composeId) {
    const row = getRow(composeId);
    return {
      session: sessionDto(row),
      intent: {
        mode: row.compose_mode || "new",
        replyScope: row.reply_scope || "sender",
        sourceEmailId: row.source_email_id || null,
        replyToApiMid: row.reply_to_api_mid || null,
        replyTargetRfcMessageId: row.reply_target_rfc_message_id || null,
      },
    };
  }

  return Object.freeze({
    createSession,
    getSession,
    listSessions,
    updateSession,
    addAttachment,
    removeAttachment,
    discardSession,
    attachmentSources,
    claimSend,
    finishSend,
    reconcileSend,
    getSendAttempt,
    getSendContext,
    contentHash,
    releaseStagedMaterial,
    reconcileStagedMaterial,
    pruneStaleSessions,
    pruneStaleSessionsSync,
    classifyDraftValue,
    isDraftEmpty,
  });
}
