/**
 * Shared attachment metadata persistence for all acquisition pipelines.
 *
 * The local `attachments.id` is only a SQLite row identifier.  Coremail's
 * attachment/part identifier is persisted separately as `remote_id` so a
 * later fetch or extraction can enrich the same row instead of inserting a
 * duplicate record.
 */
import { toStoredAttachmentPath } from "./attachment-path.js";

function firstNonEmpty(...values) {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    if (typeof value === "string" && value.trim() === "") continue;
    return value;
  }
  return null;
}

function normalizeSize(value) {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Collect metadata from every readMessage attachment, then append optional
 * binary-extraction enrichments. The upsert layer matches duplicate remote
 * IDs, so inline/image rows survive even when binary download is skipped.
 */
export function collectAttachmentMetadataRows(emails = [], binaryRows = []) {
  const rows = [];
  for (const email of Array.isArray(emails) ? emails : []) {
    const metas = Array.isArray(email?.attachment_metas) ? email.attachment_metas : [];
    if (metas.length > 0) {
      for (const meta of metas) {
        rows.push({
          remoteId: meta?.id ?? meta?.remote_id,
          filename: meta?.filename,
          mimeType: meta?.contentType ?? meta?.mime_type,
          size: normalizeSize(meta?.contentLength ?? meta?.size),
          messageId: email.message_id,
        });
      }
      continue;
    }
    const ids = Array.isArray(email?.attachment_ids) ? email.attachment_ids : [];
    for (let i = 0; i < ids.length; i++) {
      rows.push({
        remoteId: ids[i],
        filename: email.attachment_names?.[i],
        size: null,
        messageId: email.message_id,
      });
    }
  }
  return rows.concat(Array.isArray(binaryRows) ? binaryRows : []);
}

export function normalizeAttachmentMetadata(attachment = {}, options = {}) {
  const rawSize = firstNonEmpty(attachment.size, attachment.contentLength);
  const size = normalizeSize(rawSize) ?? normalizeSize(attachment.contentLength);

  return {
    remote_id: firstNonEmpty(attachment.remoteId, attachment.remote_id, attachment.id),
    filename: firstNonEmpty(attachment.filename),
    mime_type: firstNonEmpty(attachment.mimeType, attachment.mime_type, attachment.contentType),
    size,
    parsed_path: toStoredAttachmentPath(firstNonEmpty(attachment.parsedPath, attachment.parsed_path), options),
    content_summary: firstNonEmpty(attachment.contentSummary, attachment.content_summary),
    category: firstNonEmpty(attachment.category),
  };
}

function findExisting(db, emailId, metadata, claimedFilenameRows = new Set()) {
  if (metadata.remote_id) {
    const byRemoteId = db.prepare(
      "SELECT id FROM attachments WHERE email_id = ? AND remote_id = ? ORDER BY id LIMIT 1",
    ).get(emailId, metadata.remote_id);
    if (byRemoteId) return byRemoteId;
  }
  if (metadata.filename) {
    const filenameRows = db.prepare(
      "SELECT id, remote_id FROM attachments WHERE email_id = ? AND filename = ? ORDER BY id",
    ).all(emailId, metadata.filename);
    // A newly discovered remote id should first enrich a metadata-only row.
    // Once enriched, it no longer qualifies for a second distinct part.
    const metadataOnly = metadata.remote_id
      ? filenameRows.find((row) => !String(row.remote_id || "").trim())
      : null;
    if (metadataOnly) return metadataOnly;
    const byFilename = filenameRows.find((row) => !claimedFilenameRows.has(row.id));
    if (byFilename) return byFilename;
  }
  return null;
}

function updateAttachment(db, id, metadata) {
  db.prepare(`
    UPDATE attachments SET
      remote_id = COALESCE(NULLIF(?, ''), remote_id),
      filename = COALESCE(NULLIF(?, ''), filename),
      mime_type = COALESCE(NULLIF(?, ''), mime_type),
      size = COALESCE(NULLIF(?, ''), size),
      parsed_path = COALESCE(NULLIF(?, ''), parsed_path),
      content_summary = COALESCE(NULLIF(?, ''), content_summary),
      category = COALESCE(NULLIF(?, ''), category)
    WHERE id = ?
  `).run(
    metadata.remote_id,
    metadata.filename,
    metadata.mime_type,
    metadata.size,
    metadata.parsed_path,
    metadata.content_summary,
    metadata.category,
    id,
  );
}

function insertAttachment(db, emailId, metadata) {
  const result = db.prepare(`
    INSERT INTO attachments
      (email_id, remote_id, filename, mime_type, size, parsed_path, content_summary, category)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    emailId,
    metadata.remote_id,
    metadata.filename,
    metadata.mime_type,
    metadata.size,
    metadata.parsed_path,
    metadata.content_summary,
    metadata.category,
  );
  return Number(result.lastInsertRowid);
}

/**
 * Insert or enrich attachment metadata for one email.
 *
 * Matching prefers a non-empty Coremail remote id and falls back to the exact
 * filename within the same email.  Empty recaptures never clear previously
 * captured values.
 */
/**
 * Upsert metadata using the caller's current transaction. This deliberately
 * does not open a transaction of its own so an email row and every attachment
 * row can commit or roll back as one unit.
 */
export function upsertAttachmentMetadataInTransaction(db, emailId, attachments = [], options = {}) {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return {
      inserted: 0,
      updated: 0,
      rows: db.prepare("SELECT * FROM attachments WHERE email_id = ? ORDER BY id").all(emailId),
    };
  }

  let inserted = 0;
  let updated = 0;
  // Filename fallback is only an enrichment heuristic. A row claimed by one
  // item in this batch cannot also represent a second attachment with the same
  // basename and a different Coremail part id.
  const claimedFilenameRows = new Set();
  for (const rawAttachment of attachments) {
    const metadata = normalizeAttachmentMetadata(rawAttachment, options);
    const existing = findExisting(db, emailId, metadata, claimedFilenameRows);
    if (existing) {
      updateAttachment(db, existing.id, metadata);
      claimedFilenameRows.add(existing.id);
      updated++;
    } else {
      const insertedId = insertAttachment(db, emailId, metadata);
      claimedFilenameRows.add(insertedId);
      inserted++;
    }
  }

  const rows = db.prepare("SELECT * FROM attachments WHERE email_id = ? ORDER BY id").all(emailId);
  return { inserted, updated, rows };
}

export function upsertAttachmentMetadata(db, emailId, attachments = [], options = {}) {
  const write = db.transaction(() => upsertAttachmentMetadataInTransaction(db, emailId, attachments, options));
  return write();
}
