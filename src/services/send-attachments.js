/**
 * Attachment handling for direct sends.
 *
 * A send must upload an immutable local snapshot and then make that same
 * snapshot available under the sent email's own attachment directory. The
 * Coremail download endpoint is a recovery path for readback/mapping gaps,
 * not the normal second copy of every sent attachment.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, join } from "node:path";
import { paths } from "../paths.js";
import { resolveExistingAttachmentPath } from "./attachment-path.js";
import {
  downloadAttachmentsForRecords,
  safeFilename,
  withAttachmentLock,
} from "./attachment-download.js";
import { upsertAttachmentMetadata } from "./attachment-store.js";
import { replacePath } from "../install/atomic.js";
import { assertLocalAttachmentSource } from "../security/approval-token.js";

export const MAX_SEND_ATTACHMENT_BYTES = 25 * 1024 * 1024;

function remoteIdOf(attachment) {
  return attachment?.id ?? attachment?.remoteId ?? attachment?.remote_id ?? null;
}

function attachmentRows(db, emailId) {
  return db.prepare(`
    SELECT id, email_id, remote_id, filename, mime_type, size, parsed_path
    FROM attachments WHERE email_id = ? ORDER BY id
  `).all(emailId);
}

function localPath(row, root) {
  return resolveExistingAttachmentPath(row?.parsed_path, { root });
}

function stagedFilename(filePath) {
  const name = basename(filePath);
  if (!name || name === "." || name === "..") throw new Error(`invalid attachment filename: ${filePath}`);
  return name;
}

/**
 * A source is either the legacy plain path string, or a descriptor that keeps
 * the on-disk path (which may be an opaque compose storage id) separate from
 * the filename the recipient must see.  `human_compose_attachments` stores
 * bytes under `ha_<id>` names, so its path basename is NOT the user's
 * filename and must not be uploaded as one.
 */
function normalizeAttachmentSource(source) {
  if (typeof source === "string") {
    // The approval layer already rejects these before a token is minted; this
    // is the defense-in-depth gate for callers that reach staging directly.
    assertLocalAttachmentSource(source);
    return { path: source, filename: null, mediaType: null };
  }
  if (source && typeof source === "object" && !Array.isArray(source)) {
    return {
      path: source.path,
      filename: source.filename ?? null,
      mediaType: source.mediaType ?? source.media_type ?? null,
    };
  }
  return { path: null, filename: null, mediaType: null };
}

/**
 * Copy each source into a private per-attachment directory before Coremail
 * upload. Per-index directories preserve the original basename even when two
 * source files share a filename, while keeping the staging files distinct.
 */
export function stageAttachmentSources(attachments = [], { stagingRoot = paths.data } = {}) {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return { stageDir: null, attachments: [], manifest: [] };
  }

  mkdirSync(stagingRoot, { recursive: true });
  const stageDir = mkdtempSync(join(stagingRoot, "send-attachments-"));
  const stagedAttachments = [];
  const manifest = [];
  try {
    attachments.forEach((source, index) => {
      const descriptor = normalizeAttachmentSource(source);
      const sourcePath = String(descriptor.path || "").trim();
      if (!sourcePath) throw new Error(`attachment ${index + 1} source path is empty`);
      if (!existsSync(sourcePath)) throw new Error(`attachment source not found: ${sourcePath}`);
      const sourceStat = statSync(sourcePath);
      if (!sourceStat.isFile()) throw new Error(`attachment source is not a regular file: ${sourcePath}`);
      if (sourceStat.size > MAX_SEND_ATTACHMENT_BYTES) {
        throw new Error(`attachment exceeds 25 MB: ${sourcePath}`);
      }

      const filename = descriptor.filename
        ? safeFilename(descriptor.filename)
        : stagedFilename(sourcePath);
      const mediaType = descriptor.mediaType
        ? String(descriptor.mediaType).trim()
        : null;
      const slot = join(stageDir, String(index));
      mkdirSync(slot, { recursive: true });
      const stagedPath = join(slot, filename);
      copyFileSync(sourcePath, stagedPath);
      const stagedStat = statSync(stagedPath);
      // Hand the transport the caller's filename and declared media type, not
      // just the staged path. Without this the upload layer has to re-derive
      // both from an opaque storage name and falls back to octet-stream.
      stagedAttachments.push({ path: stagedPath, filename, mediaType });
      manifest.push({
        index,
        path: stagedPath,
        filename,
        mediaType,
        bytes: stagedStat.size,
        sourcePath,
      });
    });
    return { stageDir, attachments: stagedAttachments, manifest };
  } catch (error) {
    rmSync(stageDir, { recursive: true, force: true });
    throw error;
  }
}

export function cleanupAttachmentSourceStage(stageDir) {
  if (stageDir) rmSync(stageDir, { recursive: true, force: true });
}

function unusedRowForAttachment(rows, attachment, usedRows) {
  const remoteId = remoteIdOf(attachment);
  const remote = remoteId === null || remoteId === undefined ? "" : String(remoteId);
  if (remote) {
    const byRemote = rows.find(row => !usedRows.has(row.id) && String(row.remote_id || "") === remote);
    if (byRemote) return byRemote;
    // A filename match may enrich legacy metadata that has no remote id yet,
    // but it must never steal a row owned by a different Coremail part.
    const filename = safeFilename(attachment?.filename);
    return rows.find(row => (
      !usedRows.has(row.id)
      && !String(row.remote_id || "").trim()
      && safeFilename(row.filename) === filename
    )) || null;
  }
  const filename = safeFilename(attachment?.filename);
  return rows.find(row => !usedRows.has(row.id) && safeFilename(row.filename) === filename) || null;
}

function normalizedPartId(value) {
  const id = remoteIdOf(value);
  return id === null || id === undefined ? "" : String(id).trim();
}

function normalizedAttachmentFilename(value) {
  const filename = value?.filename ?? value?.name;
  if (typeof filename !== "string" || filename.trim() === "") return "";
  return safeFilename(filename);
}

function sourceForUpload({ upload, uploadIndex, sources, attachmentFilename, usedSources }) {
  const sourceIndex = Number.isSafeInteger(Number(upload.sourceIndex))
    ? Number(upload.sourceIndex)
    : uploadIndex;
  const source = sources.find(candidate => candidate.index === sourceIndex);
  if (!source || usedSources.has(source.index)) return null;

  // Upload ids and sent-message part ids can collide while naming different
  // files. An id is only usable when every name we know agrees with the part
  // read back from the server. Missing legacy names are tolerated; a present
  // disagreement is not.
  const uploadFilename = normalizedAttachmentFilename(upload);
  const sourceFilename = normalizedAttachmentFilename(source);
  if (uploadFilename && attachmentFilename && uploadFilename !== attachmentFilename) return null;
  if (sourceFilename && attachmentFilename && sourceFilename !== attachmentFilename) return null;
  return source;
}

function sourceBindingForAttachment(sources, attachment, usedSources, uploadedAttachments) {
  const remoteId = normalizedPartId(attachment);
  const attachmentFilename = normalizedAttachmentFilename(attachment);
  if (remoteId && Array.isArray(uploadedAttachments)) {
    for (let uploadIndex = 0; uploadIndex < uploadedAttachments.length; uploadIndex += 1) {
      const upload = uploadedAttachments[uploadIndex];
      if (normalizedPartId(upload) !== remoteId) continue;
      const source = sourceForUpload({
        upload,
        uploadIndex,
        sources,
        attachmentFilename,
        usedSources,
      });
      if (source) return { source, expectedUpload: true };
    }
  }

  // The part ids carried by the send response and by the sent-message read-back
  // are not guaranteed to share a namespace, and callers that predate upload
  // manifests provide none at all. In both cases the only safe remaining
  // identity is an unambiguous filename match: array position is not an
  // identity because readMessage also returns inline/server-generated parts.
  // Falling back here keeps a genuinely uploaded attachment from being reported
  // as a missing server part (see ISS-048 C5).
  const filename = attachmentFilename;
  const candidates = sources.filter(source => (
    !usedSources.has(source.index) && filename !== "" && normalizedAttachmentFilename(source) === filename
  ));
  return {
    source: candidates.length === 1 ? candidates[0] : null,
    expectedUpload: candidates.length > 0,
  };
}

function sameFileContents(firstPath, secondPath) {
  try {
    const first = statSync(firstPath);
    const second = statSync(secondPath);
    if (!first.isFile() || !second.isFile() || first.size !== second.size) return false;
    return readFileSync(firstPath).equals(readFileSync(secondPath));
  } catch {
    return false;
  }
}

function finalPathFor(row, emailId, root) {
  const filename = safeFilename(row.filename);
  return join(root, `email-${emailId}`, `${row.id}-${filename}`);
}

/**
 * Materialize read-back attachments from the exact bytes uploaded for this
 * send. Existing local files are reused. The shared row lock makes this safe
 * against WebUI on-demand downloads and sent-box reconciliation.
 */
export async function materializeSentAttachmentSources({
  db,
  emailId,
  attachments = [],
  sources = [],
  uploadedAttachments = [],
  root = paths.attachments,
} = {}) {
  if (!db || !Number.isSafeInteger(Number(emailId)) || Number(emailId) < 1) {
    throw new TypeError("db and a valid sent email id are required");
  }

  const result = { materialized: 0, skipped: 0, unresolved: [], errors: [] };
  const rows = attachmentRows(db, Number(emailId));
  const usedRows = new Set();
  const usedSources = new Set();
  mkdirSync(root, { recursive: true });

  for (const attachment of (Array.isArray(attachments) ? attachments : [])) {
    const filename = safeFilename(attachment?.filename);
    const remoteId = remoteIdOf(attachment);
    const row = unusedRowForAttachment(rows, attachment, usedRows);
    if (!row) {
      result.unresolved.push({ filename, remoteId, reason: "attachment metadata row not found" });
      continue;
    }
    usedRows.add(row.id);

    const { source, expectedUpload } = sourceBindingForAttachment(
      sources,
      attachment,
      usedSources,
      uploadedAttachments,
    );
    if (!source) {
      if (expectedUpload) {
        result.unresolved.push({ filename, remoteId, reason: "local upload snapshot unavailable" });
      }
      continue;
    }
    usedSources.add(source.index);
    if (!existsSync(source.path)) {
      result.unresolved.push({ filename, remoteId, reason: "local upload snapshot unavailable" });
      continue;
    }

    try {
      const outcome = await withAttachmentLock(row.id, async () => {
        const current = db.prepare(`
          SELECT id, email_id, remote_id, filename, mime_type, size, parsed_path
          FROM attachments WHERE id = ?
        `).get(row.id);
        if (!current) return { status: "unresolved", reason: "attachment metadata row not found" };
        const existing = localPath(current, root);
        // A previous buggy mapping could leave an existing file that belongs to
        // a different uploaded part. Reuse is safe only when the bytes still
        // match the immutable upload snapshot for this read-back attachment.
        if (existing && sameFileContents(existing, source.path)) {
          return { status: "skipped", path: existing };
        }

        const target = finalPathFor(current, emailId, root);
        const targetDir = join(root, `email-${emailId}`);
        mkdirSync(targetDir, { recursive: true });
        const temporary = `${target}.tmp-send-${process.pid}-${Date.now()}`;
        try {
          copyFileSync(source.path, temporary);
          const bytes = statSync(temporary).size;
          if (bytes > MAX_SEND_ATTACHMENT_BYTES) {
            throw new Error(`staged attachment exceeds 25 MB: ${source.filename}`);
          }
          // The replacement is atomic on the same filesystem and the row lock keeps
          // the final destination exclusive across send/sync/WebUI writers.
          replacePath(temporary, target, { platform: process.platform });
          upsertAttachmentMetadata(db, emailId, [{
            remoteId: remoteId ?? current.remote_id,
            filename: safeFilename(current.filename || filename),
            mimeType: current.mime_type,
            size: bytes,
            parsedPath: target,
            category: String(current.mime_type || "").startsWith("image/") ? "image" : "document",
          }], { root });
          return { status: "materialized", path: target, bytes };
        } catch (error) {
          try {
            unlinkSync(temporary);
          } catch (cleanupError) {
            if (cleanupError?.code !== "ENOENT") throw cleanupError;
          }
          throw error;
        }
      });
      if (outcome.status === "materialized") result.materialized++;
      else if (outcome.status === "skipped") result.skipped++;
      else result.unresolved.push({ filename, remoteId, reason: outcome.reason || "attachment materialization unavailable" });
    } catch (error) {
      result.errors.push({ filename, remoteId, error: error?.message || String(error) });
      result.unresolved.push({ filename, remoteId, reason: "local materialization failed" });
    }
  }

  for (const source of Array.isArray(sources) ? sources : []) {
    if (!usedSources.has(source.index)) {
      result.unresolved.push({ filename: safeFilename(source.filename), reason: "server readback did not expose this attachment" });
    }
  }
  return result;
}

function pendingAttachments(db, emailId, attachments, root) {
  const rows = attachmentRows(db, emailId);
  const usedRows = new Set();
  return (Array.isArray(attachments) ? attachments : []).filter(attachment => {
    const row = unusedRowForAttachment(rows, attachment, usedRows);
    if (row) usedRows.add(row.id);
    return !row || !localPath(row, root);
  });
}

// Stable, filename-free labels for the internal reasons. The public result must
// never leak attachment names or paths, but a caller still needs to tell "the
// server never echoed this part" apart from "the local cache copy failed".
const MATERIALIZATION_REASON_CODES = new Map([
  ["server readback did not expose this attachment", "SERVER_READBACK_MISSING"],
  ["attachment metadata row not found", "METADATA_ROW_MISSING"],
  ["local upload snapshot unavailable", "UPLOAD_SNAPSHOT_UNAVAILABLE"],
  ["local materialization failed", "LOCAL_MATERIALIZATION_FAILED"],
  ["attachment download session unavailable", "REMOTE_SESSION_UNAVAILABLE"],
  ["record identifiers unavailable", "REMOTE_RECORD_UNUSABLE"],
]);

function reasonCodesFor({ local, remote, missingFileCount }) {
  const codes = new Set();
  for (const entry of Array.isArray(local?.unresolved) ? local.unresolved : []) {
    codes.add(MATERIALIZATION_REASON_CODES.get(String(entry?.reason || "")) || "LOCAL_UNRESOLVED");
  }
  for (const entry of Array.isArray(local?.errors) ? local.errors : []) {
    codes.add(MATERIALIZATION_REASON_CODES.get(String(entry?.error || "")) || "LOCAL_MATERIALIZATION_ERROR");
  }
  for (const entry of Array.isArray(remote?.errors) ? remote.errors : []) {
    codes.add(MATERIALIZATION_REASON_CODES.get(String(entry?.error || "")) || "REMOTE_DOWNLOAD_ERROR");
  }
  if (missingFileCount > 0) codes.add("LOCAL_FILE_MISSING");
  return [...codes].sort();
}

/**
 * Complete the send-side attachment contract: source-first materialization,
 * then a Coremail download fallback for only the rows still missing locally.
 */
export async function finalizeSentAttachments({
  db,
  session,
  emailId,
  apiMid,
  messageId,
  attachments = [],
  sources = [],
  uploadedAttachments = [],
  root = paths.attachments,
} = {}) {
  const local = await materializeSentAttachmentSources({
    db,
    emailId,
    attachments,
    sources,
    uploadedAttachments,
    root,
  });
  const remote = session && typeof session.downloadAttachment === "function"
    ? await downloadAttachmentsForRecords({
      db,
      session,
      root,
      records: [{ emailId, apiMid, messageId, attachments }],
    })
    : { downloaded: 0, skipped: 0, failed: 0, errors: [{ error: "attachment download session unavailable" }] };

  const pending = pendingAttachments(db, emailId, attachments, root);
  const readbackMissing = local.unresolved
    .filter(item => item.reason === "server readback did not expose this attachment")
    .map(item => ({ filename: item.filename, remoteId: item.remoteId }));
  return {
    status: pending.length === 0 && readbackMissing.length === 0 ? "ready" : "pending",
    total: Array.isArray(sources) ? Math.max(attachments.length, sources.length) : attachments.length,
    materialized: local.materialized,
    localSkipped: local.skipped,
    remoteDownloaded: remote.downloaded,
    remoteSkipped: remote.skipped,
    remoteFailed: remote.failed,
    reason_codes: reasonCodesFor({
      local,
      remote,
      missingFileCount: pending.length,
    }),
    pending: [...pending.map(attachment => ({
      filename: safeFilename(attachment?.filename),
      remoteId: remoteIdOf(attachment),
    })), ...readbackMissing],
    errors: [...local.errors, ...local.unresolved, ...remote.errors],
  };
}
