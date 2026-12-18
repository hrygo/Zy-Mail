import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { ApiSession } from "../auth/api-session.js";
import { paths } from "../paths.js";
import { upsertAttachmentMetadata } from "./attachment-store.js";
import { resolveExistingAttachmentPath } from "./attachment-path.js";
import { replacePath } from "../install/atomic.js";

function remoteIdOf(attachment) {
  return attachment?.id ?? attachment?.remoteId ?? attachment?.remote_id ?? null;
}

export function safeFilename(value) {
  const name = basename(String(value || "attachment"))
    .replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, "_")
    .trim();
  return name || "attachment";
}

function findAttachmentRow(db, emailId, remoteId, filename) {
  if (remoteId !== null && remoteId !== undefined && String(remoteId).trim()) {
    const row = db.prepare(
      "SELECT id, email_id, remote_id, filename, mime_type, size, parsed_path FROM attachments WHERE email_id = ? AND remote_id = ? ORDER BY id LIMIT 1",
    ).get(emailId, String(remoteId));
    if (row) return row;
  }
  return db.prepare(
    "SELECT id, email_id, remote_id, filename, mime_type, size, parsed_path FROM attachments WHERE email_id = ? AND filename = ? ORDER BY id LIMIT 1",
  ).get(emailId, filename);
}

const ATTACHMENT_LOCK_TIMEOUT_MS = 30_000;
const ATTACHMENT_LOCK_STALE_MS = 10 * 60_000;

function lockPathFor(attachmentId) {
  mkdirSync(paths.attachmentLocks, { recursive: true });
  return join(paths.attachmentLocks, `${Number(attachmentId)}.lock`);
}

function lockOwnerAlive(lockPath) {
  let info;
  try {
    info = JSON.parse(readFileSync(lockPath, "utf8"));
  } catch {
    try {
      return Date.now() - statSync(lockPath).mtimeMs < ATTACHMENT_LOCK_STALE_MS;
    } catch {
      return false;
    }
  }

  const pid = Number(info?.pid);
  if (Number.isSafeInteger(pid) && pid > 0) {
    if (pid === process.pid) return true;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (error?.code === "ESRCH") return false;
      return true;
    }
  }

  return Number(info?.createdAt) > 0
    ? Date.now() - Number(info.createdAt) < ATTACHMENT_LOCK_STALE_MS
    : true;
}

async function acquireAttachmentLock(attachmentId, timeoutMs = ATTACHMENT_LOCK_TIMEOUT_MS) {
  const lockPath = lockPathFor(attachmentId);
  const startedAt = Date.now();
  while (true) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
        return { fd, lockPath };
      } catch (writeError) {
        try { closeSync(fd); } catch { /* preserve the write error */ }
        try { unlinkSync(lockPath); } catch { /* preserve the write error */ }
        throw writeError;
      }
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      if (!lockOwnerAlive(lockPath)) {
        try { unlinkSync(lockPath); } catch (unlinkError) {
          if (unlinkError?.code !== "ENOENT") throw unlinkError;
        }
        continue;
      }
      if (Date.now() - startedAt >= timeoutMs) {
        throw new Error(`attachment lock timeout for row ${attachmentId}`);
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
}

/**
 * Serialize all binary materialization for one local attachment row.
 *
 * The lock covers the existence check as well as the download/copy. A second
 * WebUI request or sent-box repair therefore re-checks the row after the
 * first writer finishes instead of downloading and overwriting the same
 * destination concurrently.
 */
export async function withAttachmentLock(attachmentId, callback, { timeoutMs = ATTACHMENT_LOCK_TIMEOUT_MS } = {}) {
  if (!Number.isSafeInteger(Number(attachmentId)) || Number(attachmentId) < 1) {
    throw new TypeError("a positive attachment row id is required");
  }
  if (typeof callback !== "function") throw new TypeError("attachment lock callback is required");

  const lock = await acquireAttachmentLock(Number(attachmentId), timeoutMs);
  try {
    return await callback();
  } finally {
    try { closeSync(lock.fd); } catch { /* the descriptor may already be closed */ }
    try { unlinkSync(lock.lockPath); } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
}

function temporaryPathFor(finalPath) {
  return `${finalPath}.tmp-${process.pid}-${randomUUID()}`;
}

function attachmentCategory(contentType) {
  return String(contentType || "").startsWith("image/") ? "image" : "document";
}

function writeBufferAtomically(finalPath, buffer) {
  const temporaryPath = temporaryPathFor(finalPath);
  try {
    writeFileSync(temporaryPath, buffer);
    replacePath(temporaryPath, finalPath, { platform: process.platform });
  } catch (error) {
    if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
    throw error;
  }
}

function localAttachmentPath(row, root) {
  return resolveExistingAttachmentPath(row.parsed_path, { root });
}

async function downloadOneAttachment({ db, session, emailId, apiMid, attachment, row, root }) {
  return withAttachmentLock(row.id, async () => {
    const current = findAttachmentRow(db, emailId, remoteIdOf(attachment), safeFilename(attachment?.filename));
    if (!current) return { status: "failed", error: "attachment metadata row not found" };
    const existingPath = localAttachmentPath(current, root);
    if (existingPath) return { status: "skipped", path: existingPath };

    const emailDir = join(root, `email-${emailId}`);
    mkdirSync(emailDir, { recursive: true });
    const filename = safeFilename(current.filename || attachment?.filename);
    const finalPath = join(emailDir, `${current.id}-${filename}`);
    try {
      const downloaded = await session.downloadAttachment(apiMid, remoteIdOf(attachment));
      const buffer = Buffer.from(downloaded?.buffer);
      writeBufferAtomically(finalPath, buffer);
      upsertAttachmentMetadata(db, emailId, [{
        remoteId: remoteIdOf(attachment),
        filename,
        mimeType: downloaded.contentType || attachment?.contentType || attachment?.mimeType,
        size: buffer.length,
        parsedPath: finalPath,
        category: attachmentCategory(downloaded.contentType || attachment?.contentType || attachment?.mimeType),
      }], { root });
      return { status: "downloaded", path: finalPath, bytes: buffer.length };
    } catch (error) {
      return { status: "failed", error: error?.message || String(error) };
    }
  });
}

/**
 * Download attachment binaries for freshly persisted mail records.
 *
 * The caller supplies the already initialized Coremail session and DB. Each
 * successful download enriches the existing attachment row with parsed_path,
 * which is the WebUI's gate for exposing a download URL.
 */
export async function downloadAttachmentsForRecords({
  db,
  session,
  records = [],
  root = paths.attachments,
} = {}) {
  if (!db || !session || typeof session.downloadAttachment !== "function") {
    throw new TypeError("db and an initialized attachment-download session are required");
  }

  const result = { downloaded: 0, skipped: 0, failed: 0, errors: [] };
  mkdirSync(root, { recursive: true });

  for (const record of Array.isArray(records) ? records : []) {
    const emailId = Number(record?.emailId);
    const apiMid = record?.apiMid || record?.messageId;
    const attachments = Array.isArray(record?.attachments) ? record.attachments : [];
    if (!Number.isSafeInteger(emailId) || emailId < 1 || !apiMid) {
      // Staying silent here would let a caller read "nothing downloaded, nothing
      // failed" as a healthy fallback. Only report it when attachments were
      // expected, so records that simply carry no parts stay quiet. See ISS-048 C12.
      if (attachments.length > 0) {
        result.failed++;
        result.errors.push({
          emailId: Number.isSafeInteger(emailId) ? emailId : null,
          filename: null,
          error: "record identifiers unavailable",
        });
      }
      continue;
    }

    for (const attachment of attachments) {
      const remoteId = remoteIdOf(attachment);
      const filename = safeFilename(attachment?.filename);
      if (remoteId === null || remoteId === undefined || !String(remoteId).trim()) {
        result.failed++;
        result.errors.push({ emailId, filename, error: "missing Coremail attachment id" });
        continue;
      }

      let row = findAttachmentRow(db, emailId, remoteId, filename);
      if (!row) {
        upsertAttachmentMetadata(db, emailId, [{
          remoteId,
          filename,
          mimeType: attachment?.contentType ?? attachment?.mimeType,
          size: attachment?.contentLength ?? attachment?.size,
        }], { root });
        row = findAttachmentRow(db, emailId, remoteId, filename);
      }
      if (!row) {
        result.failed++;
        result.errors.push({ emailId, filename, error: "attachment metadata row not found" });
        continue;
      }
      try {
        const outcome = await downloadOneAttachment({ db, session, emailId, apiMid, attachment, row, root });
        if (outcome.status === "downloaded") result.downloaded++;
        else if (outcome.status === "skipped") result.skipped++;
        else {
          result.failed++;
          result.errors.push({ emailId, filename, error: outcome.error || "attachment download failed" });
        }
      } catch (error) {
        result.failed++;
        result.errors.push({ emailId, filename, error: error?.message || String(error) });
      }
    }
  }

  return result;
}

/**
 * Re-download attachment binaries for mail that is already in the database.
 *
 * Metadata-only rows are intentionally selected from SQLite instead of being
 * tied to a fresh mailbox fetch. This closes the deduplication gap where an
 * existing sent mail was skipped before its attachment could be downloaded.
 */
export function collectAttachmentDownloadRecords(db, { direction, since } = {}) {
  if (!db) throw new TypeError("a database is required to collect attachment downloads");

  const clauses = [
    "a.remote_id IS NOT NULL",
    "TRIM(a.remote_id) <> ''",
    "(e.api_mid IS NOT NULL OR e.message_id IS NOT NULL)",
  ];
  const params = [];
  if (direction) {
    if (!["inbound", "outbound"].includes(direction)) throw new TypeError("invalid attachment download direction");
    clauses.push("e.direction = ?");
    params.push(direction);
  }
  if (since) {
    clauses.push("date(e.date, '+8 hours') >= ?");
    params.push(since);
  }

  const rows = db.prepare(`
    SELECT e.id AS email_id, e.api_mid, e.message_id,
           a.remote_id, a.filename, a.mime_type, a.size
    FROM attachments a
    JOIN emails e ON e.id = a.email_id
    WHERE ${clauses.join(" AND ")}
    ORDER BY e.id, a.id
  `).all(...params);

  const records = new Map();
  for (const row of rows) {
    let record = records.get(row.email_id);
    if (!record) {
      record = {
        emailId: row.email_id,
        apiMid: row.api_mid,
        messageId: row.message_id,
        attachments: [],
      };
      records.set(row.email_id, record);
    }
    record.attachments.push({
      id: row.remote_id,
      filename: row.filename,
      mimeType: row.mime_type,
      size: row.size,
    });
  }
  return Array.from(records.values());
}

export async function downloadPendingAttachments({ db, session, direction, since, root } = {}) {
  return downloadAttachmentsForRecords({
    db,
    session,
    root,
    records: collectAttachmentDownloadRecords(db, { direction, since }),
  });
}

/**
 * On-demand single-attachment download for the WebUI download route.
 *
 * Covers metadata-only rows (parsed_path NULL) that predate attachment
 * downloads — e.g. mail captured by webui-sync before mailbox-sync started
 * pulling binaries. Never launches a browser: only a persisted Coremail
 * session is used, matching the image proxy's fail-fast policy.
 *
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {number} attachmentId - local attachments.id
 * @param {object} [options]
 * @param {string} [options.root] - attachment root (default paths.attachments)
 * @param {number} [options.maxBytes] - refuse when the server-reported or
 *   downloaded size exceeds this cap
 * @param {boolean} [options.force] - replace an existing local file only after
 *   the Coremail download succeeds
 * @returns {Promise<{status: string, path?: string, reason?: string, bytes?: number}>}
 */
export async function ensureAttachmentDownloaded(db, attachmentId, {
  root = paths.attachments,
  maxBytes = 512 * 1024 * 1024,
  sessionFactory = () => new ApiSession(),
  force = false,
} = {}) {
  const row = db.prepare(`
    SELECT a.id, a.email_id, a.remote_id, a.filename, a.mime_type, a.size, a.parsed_path, e.api_mid
    FROM attachments a JOIN emails e ON e.id = a.email_id WHERE a.id = ?
  `).get(attachmentId);
  if (!row) return { status: "unavailable", reason: "attachment row not found" };
  try {
    return await withAttachmentLock(row.id, async () => {
      const current = db.prepare(`
        SELECT a.id, a.email_id, a.remote_id, a.filename, a.mime_type, a.size, a.parsed_path, e.api_mid
        FROM attachments a JOIN emails e ON e.id = a.email_id WHERE a.id = ?
      `).get(attachmentId);
      if (!current) return { status: "unavailable", reason: "attachment row not found" };

      const existingPath = localAttachmentPath(current, root);
      if (existingPath && !force) return { status: "already-local", path: existingPath };

      const remoteId = String(current.remote_id || "").trim();
      const apiMid = String(current.api_mid || "").trim();
      if (!remoteId || !apiMid) return { status: "unavailable", reason: "missing Coremail attachment id or api mid" };
      if (Number(current.size) > maxBytes) return { status: "too-large", reason: `estimated size ${current.size} exceeds ${maxBytes} bytes` };

      const session = sessionFactory();
      if (!session.loadPersisted()) return { status: "no-session", reason: "no persisted Coremail session" };

      const emailDir = join(root, `email-${current.email_id}`);
      mkdirSync(emailDir, { recursive: true });
      const filename = safeFilename(current.filename);
      const finalPath = join(emailDir, `${current.id}-${filename}`);
      const downloaded = await session.downloadAttachment(apiMid, remoteId);
      const buffer = Buffer.from(downloaded?.buffer);
      if (buffer.length > maxBytes) return { status: "too-large", reason: `downloaded size ${buffer.length} exceeds ${maxBytes} bytes` };
      const sha256 = createHash("sha256").update(buffer).digest("hex");
      writeBufferAtomically(finalPath, buffer);
      upsertAttachmentMetadata(db, current.email_id, [{
        remoteId,
        filename,
        mimeType: downloaded.contentType || current.mime_type || "",
        size: buffer.length,
        parsedPath: finalPath,
        category: attachmentCategory(downloaded.contentType || current.mime_type || ""),
      }], { root });
      // A forced repair invalidates text derived from the previous bytes. Keep
      // the new binary authoritative and require summaries to be regenerated
      // rather than leaving a ZIP description attached to repaired HTML.
      if (force) db.prepare("UPDATE attachments SET content_summary = NULL WHERE id = ?").run(current.id);
      return {
        status: existingPath ? "repaired" : "downloaded",
        path: finalPath,
        bytes: buffer.length,
        sha256,
        replaced: Boolean(existingPath),
      };
    });
  } catch (error) {
    return { status: "failed", reason: error?.message || String(error) };
  }
}
