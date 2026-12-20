import {
  existsSync,
  closeSync,
  openSync,
  realpathSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { basename, extname, isAbsolute, relative, sep } from "node:path";
import { paths } from "../../../paths.js";
import { resolveStoredAttachmentPath } from "../../../services/attachment-path.js";

export const MAX_ATTACHMENT_TEXT_BYTES = 2 * 1024 * 1024;

const TEXT_EXTENSIONS = new Set([".txt", ".md", ".markdown", ".json", ".log"]);
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".tif", ".tiff", ".avif", ".heic", ".heif"]);
function attachmentError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function sanitizeSummary(value) {
  if (!value) return value;
  return String(value)
    .replace(/\[path\s+ref\]/gi, "[local path omitted]")
    .replace(/file:\/\/[^\s"'<>]+/gi, "[local path omitted]")
    .replace(/[A-Za-z]:[\\/][^\s"'<>]+/g, "[local path omitted]")
    // Absolute POSIX paths under well-known system roots. Whitelisting the
    // first segment keeps relative tokens like "/coremail/s?func=..." (a
    // Coremail URL in job logs) intact for diagnostics while still redacting
    // real local paths such as /Users/alice/... or /Library/Application ... .
    .replace(/(^|[\s("'=])\/(Users|usr|Library|tmp|var|etc|opt|home|private|Applications|Volumes|System|bin|sbin|dev|mnt|media)\/[^\s"'<>)]*/g, "$1[local path omitted]")
    .replace(/(^|[\s("'=])(?:\\\\|\/\/)[^\s"'<>)]*/g, "$1[local path omitted]");
}

function isInside(root, target) {
  const fromRoot = relative(root, target);
  return fromRoot === "" || (!fromRoot.startsWith(`..${sep}`) && fromRoot !== ".." && !isAbsolute(fromRoot));
}

function normalizeRoots(roots) {
  const values = roots || [paths.attParsed, paths.attachments];
  return values
    .map((root) => typeof root === "string" ? root : root?.path)
    .filter(Boolean);
}

function safeFileName(filename) {
  const value = basename(String(filename || "attachment"))
    .replace(/[\u0000-\u001f\u007f"\\/]+/g, "_")
    .trim();
  return value || "attachment";
}

function sniffFtypBrand(bytes) {
  // ISO BMFF container (AVIF/HEIC/HEIF): box size + "ftyp" at offset 4,
  // followed by the brand (first 4 bytes after "ftyp").
  if (bytes.length < 16) return null;
  if (bytes.subarray(4, 8).toString("ascii") !== "ftyp") return null;
  const brand = bytes.subarray(8, 12).toString("ascii");
  if (brand === "avif" || brand === "avis") return "image/avif";
  if (["heic", "heix", "hevc", "hevx", "mif1", "msf1"].includes(brand)) return "image/heic";
  return null;
}

export function sniffMime(buffer) {
  const bytes = Buffer.from(buffer || []);
  if (bytes.subarray(0, 4).equals(Buffer.from([0x25, 0x50, 0x44, 0x46]))) return "application/pdf";
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (bytes.subarray(0, 6).toString() === "GIF87a" || bytes.subarray(0, 6).toString() === "GIF89a") return "image/gif";
  if (bytes.subarray(0, 12).toString("ascii", 0, 4) === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (bytes.subarray(0, 2).toString("ascii") === "BM") return "image/bmp";
  if (bytes.subarray(0, 4).equals(Buffer.from([0x00, 0x00, 0x01, 0x00]))) return "image/x-icon";
  if (bytes.subarray(0, 4).equals(Buffer.from([0x49, 0x49, 0x2a, 0x00])) || bytes.subarray(0, 4).equals(Buffer.from([0x4d, 0x4d, 0x00, 0x2a]))) return "image/tiff";
  const ftyp = sniffFtypBrand(bytes);
  if (ftyp) return ftyp;
  return null;
}

function sniffPath(path) {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(512);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
    return sniffMime(buffer.subarray(0, bytesRead));
  } finally {
    closeSync(fd);
  }
}

export function effectivePreviewKind(filename, mimeType, path) {
  const declared = classifyPreview(filename, mimeType);
  if (declared === "none" && path) {
    const actual = sniffPath(path);
    if (actual?.startsWith("image/")) return "image";
  }
  if (declared !== "image") return declared;
  const actual = sniffPath(path);
  return actual?.startsWith("image/") ? "image" : "none";
}

/** Classify a filename/MIME pair for a safe local preview. */
export function classifyPreview(filename = "", mimeType = "") {
  const ext = extname(String(filename)).toLowerCase();
  const mime = String(mimeType || "").split(";", 1)[0].toLowerCase();
  if (ext === ".svg" || mime === "image/svg+xml" || ext === ".html" || ext === ".htm") return "none";
  if (mime === "application/pdf" || ext === ".pdf") return "none";
  if (mime.startsWith("text/") || mime === "application/json" || TEXT_EXTENSIONS.has(ext)) return "text";
  if (mime.startsWith("image/") && mime !== "image/svg+xml") return "image";
  if (IMAGE_EXTENSIONS.has(ext)) return "image";
  return "none";
}

function rowFor(db, id) {
  const row = db.prepare(`
    SELECT a.id, a.email_id, a.remote_id, a.filename, a.mime_type, a.size, a.parsed_path, a.content_summary, a.category,
           e.api_mid
    FROM attachments a LEFT JOIN emails e ON e.id = a.email_id WHERE a.id = ?
  `).get(id);
  if (!row) throw attachmentError("ATTACHMENT_NOT_FOUND", "Attachment not found");
  return row;
}

export function getAttachmentRows(db, emailId) {
  return db.prepare(`
    SELECT a.id, a.email_id, a.remote_id, a.filename, a.mime_type, a.size, a.parsed_path, a.content_summary, a.category,
           e.api_mid
    FROM attachments a LEFT JOIN emails e ON e.id = a.email_id
    WHERE a.email_id = ? ORDER BY a.id
  `).all(emailId);
}

function archiveError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function uniqueArchiveName(filename, usedNames) {
  const safeName = safeFileName(filename);
  const extension = extname(safeName);
  const stem = extension ? safeName.slice(0, -extension.length) : safeName;
  let candidate = safeName;
  let suffix = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${stem} (${suffix})${extension}`;
    suffix += 1;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

function archiveFilename(subject, emailId) {
  const normalized = Array.from(String(subject || "")
    .replace(/[\u0000-\u001f\u007f"\\/]+/g, "_")
    .replace(/\s+/g, " ")
    .trim())
    .slice(0, 80)
    .join("");
  return `${normalized || `邮件附件-${emailId}`}-附件.zip`;
}

export function prepareAttachmentArchive(db, emailId, { roots, root = paths.attachments } = {}) {
  const email = db.prepare("SELECT id, subject FROM emails WHERE id = ?").get(emailId);
  if (!email) throw archiveError("EMAIL_NOT_FOUND", "Email not found");

  const rows = getAttachmentRows(db, emailId);
  if (rows.length < 2) {
    throw archiveError("ATTACHMENT_ARCHIVE_UNAVAILABLE", "At least two attachments are required");
  }

  const usedNames = new Set();
  const entries = rows.map((row) => {
    let local;
    try {
      local = resolveLocalPath(row, roots, root);
    } catch {
      throw archiveError("ATTACHMENT_ARCHIVE_INCOMPLETE", "Every attachment must be available locally");
    }
    if (local.state !== "available") {
      throw archiveError("ATTACHMENT_ARCHIVE_INCOMPLETE", "Every attachment must be available locally");
    }
    return {
      path: local.path,
      name: uniqueArchiveName(row.filename, usedNames),
    };
  });

  return {
    filename: archiveFilename(email.subject, email.id),
    entries,
  };
}

function resolveLocalPath(row, roots, root = paths.attachments) {
  if (!row.parsed_path) return { state: "not_extracted", path: null };
  const storedPath = resolveStoredAttachmentPath(row.parsed_path, { root });
  if (!storedPath || !existsSync(storedPath)) return { state: "missing", path: null };
  const realPath = realpathSync(storedPath);
  const realRoots = normalizeRoots(roots)
    .filter((root) => existsSync(root))
    .map((root) => realpathSync(root));
  if (!realRoots.some((root) => isInside(root, realPath))) {
    throw attachmentError("OUTSIDE_ROOT", "Attachment is outside approved local roots");
  }
  if (!statSync(realPath).isFile()) return { state: "missing", path: null };
  return { state: "available", path: realPath };
}

function publicMeta(row, local) {
  const available = local.state === "available";
  const onDemandDownloadable = Boolean(row.remote_id && row.api_mid);
  const downloadable = available || onDemandDownloadable;
  const previewKind = available
    ? effectivePreviewKind(row.filename, row.mime_type, local.path)
    : classifyPreview(row.filename, row.mime_type);
  const availability = !available
    ? local.state === "not_extracted" ? "not_extracted" : "missing"
    : previewKind === "none" ? "download" : "preview";
  return {
    id: row.id,
    email_id: row.email_id,
    remote_id: row.remote_id || undefined,
    filename: safeFileName(row.filename),
    mime_type: row.mime_type || undefined,
    size: row.size ?? undefined,
    content_summary: sanitizeSummary(row.content_summary) || undefined,
    category: row.category || undefined,
    availability,
    preview_kind: previewKind,
    downloadable,
    content_url: available && previewKind !== "none" ? `/api/attachments/${row.id}/content` : undefined,
    download_url: downloadable ? `/api/attachments/${row.id}/download` : undefined,
  };
}

export function getAttachmentMeta(db, id, { roots, root = paths.attachments } = {}) {
  const row = rowFor(db, id);
  return getAttachmentMetaFromRow(row, { roots, root });
}

/**
 * Build public metadata from an already-fetched attachments row, avoiding a
 * per-attachment SELECT when the caller (e.g. getEmail) holds the rows.
 */
export function getAttachmentMetaFromRow(row, { roots, root = paths.attachments } = {}) {
  let local;
  try {
    local = resolveLocalPath(row, roots, root);
  } catch (error) {
    if (error.code !== "OUTSIDE_ROOT") throw error;
    local = { state: "missing", path: null };
  }
  return publicMeta(row, local);
}

export function readAttachment(db, id, { download = false, roots, root = paths.attachments } = {}) {
  const row = rowFor(db, id);
  const local = resolveLocalPath(row, roots, root);
  if (local.state === "not_extracted") throw attachmentError("ATTACHMENT_NOT_EXTRACTED", "Attachment has not been extracted locally");
  if (local.state === "missing") throw attachmentError("ATTACHMENT_MISSING", "Extracted attachment file is missing");

  const previewKind = classifyPreview(row.filename, row.mime_type);
  const effectiveKind = effectivePreviewKind(row.filename, row.mime_type, local.path);
  if (!download && effectiveKind === "none") {
    throw attachmentError("UNSUPPORTED_PREVIEW", "This attachment is available for download only");
  }
  const buffer = readFileSync(local.path);
  const sniffed = sniffMime(buffer);
  const contentType = effectiveKind === "text"
      ? "text/plain; charset=utf-8"
      : sniffed || (previewKind === "image" ? row.mime_type : row.mime_type) || "application/octet-stream";
  return {
    buffer,
    contentType,
    filename: safeFileName(row.filename),
    previewKind: effectiveKind,
    download,
  };
}

export { safeFileName };
