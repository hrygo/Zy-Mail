/**
 * Unified attachment parser pipeline.
 * Routes files to specialized parsers based on extension.
 */
import { extname } from "node:path";
import { writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { MAX_OFFICE_COMPRESSED_BYTES } from "./office-zip.js";

const PARSERS = {
  xlsx: () => import("./xlsx.js").then(m => m.parse),
  docx: () => import("./docx.js").then(m => m.parse),
  pptx: () => import("./pptx.js").then(m => m.parse),
  pdf:  () => import("./pdf.js").then(m => m.parse),
};

export const MAX_LOCAL_ATTACHMENT_BYTES = MAX_OFFICE_COMPRESSED_BYTES;
const PARSER_CACHE = new Map();

export function isAttachmentParserFormat(format) {
  return typeof format === "string" && Object.hasOwn(PARSERS, format);
}

export function attachmentParserFormat(filename) {
  const format = extname(String(filename ?? "").trim()).slice(1).toLowerCase();
  return isAttachmentParserFormat(format) ? format : null;
}

async function getParser(format) {
  if (PARSER_CACHE.has(format)) return PARSER_CACHE.get(format);
  const fn = await PARSERS[format]();
  PARSER_CACHE.set(format, fn);
  return fn;
}

/**
 * Parse a single attachment file.
 * @param {string|Buffer} filePath - Absolute path, or bytes with meta.filename
 * @param {object} meta - { filename, mimeType, size }
 * @returns {Promise<{text: string, category: string, source_sha256?: string}>}
 */
export async function parseAttachment(filePath, meta = {}) {
  const filename = meta.filename || (typeof filePath === "string" ? filePath : "");
  const format = attachmentParserFormat(filename);
  if (!format) {
    return { text: "", category: "binary", ...(isRasterAttachment(filename) ? { reason: "ocr_required" } : {}) };
  }
  let source = filePath;
  const identity = {};
  if (Buffer.isBuffer(source)) {
    if (source.length > MAX_LOCAL_ATTACHMENT_BYTES) {
      return { text: "", category: "error", reason: "attachment_too_large",
        error: format === "pdf" ? "PDF input exceeds 25 MiB" : "Office ZIP compressed file size exceeds 25 MiB" };
    }
    if (source.buffer instanceof SharedArrayBuffer) {
      return { text: "", category: "error", error: "Attachment input must not use shared memory" };
    }
    // Snapshot synchronously before loading the parser or yielding to the
    // event loop. The returned digest identifies the bytes actually parsed.
    source = Buffer.from(source);
    identity.source_sha256 = createHash("sha256").update(source).digest("hex");
  }

  try {
    const parser = await getParser(format);
    const result = await parser(source, { fullText: meta.fullText === true });
    const extracted = result && typeof result === "object" ? result : { text: String(result || "") };
    return {
      ...(extracted.text && meta.fullText === true ? { parse_complete: true } : {}),
      ...extracted,
      category: extToCategory("." + format),
      ...identity,
    };
  } catch (e) {
    // A failed parse is reported as a failure, not as a sentence that reads like
    // content. Text that says "[Parse error: ...]" is still text to every
    // consumer downstream, and it survives truncation, retries and summaries.
    return { text: "", category: "error", error: e.message, ...(e.reason ? { reason: e.reason } : {}), ...identity };
  }
}

/**
 * Parse all attachments from a parsed email.
 * @param {Array} attachments - PostalMime attachment objects (with .content as ArrayBuffer)
 * @param {string} outDir - Directory to save extracted files
 * @returns {Promise<Array>} - Array of { filename, mimeType, size, text, category, path }
 */
export async function parseAllAttachments(attachments, outDir) {
  if (!attachments || attachments.length === 0) return [];
  mkdirSync(outDir, { recursive: true });

  const results = [];
  for (const att of attachments) {
    const filename = att.filename || "unknown";
    const ext = extname(filename).toLowerCase();
    const size = att.content?.byteLength || att.content?.length || 0;

    // Skip images and small binaries
    if (isImage(ext) || size === 0) {
      results.push({ filename, mimeType: att.mimeType, size, text: "", category: "image", path: null });
      continue;
    }

    // Save to disk (append counter on collision)
    let safeName = filename.replace(/[\\/:*?"<>|]/g, "_");
    let attPath = join(outDir, safeName);
    let counter = 1;
    while (existsSync(attPath)) {
      const ext = extname(safeName);
      const base = ext ? safeName.slice(0, -ext.length) : safeName;
      safeName = `${base}_${counter}${ext}`;
      attPath = join(outDir, safeName);
      counter++;
    }
    writeFileSync(attPath, Buffer.from(att.content));

    // Parse
    const { text, category } = await parseAttachment(attPath, { filename, mimeType: att.mimeType, size });
    results.push({
      filename,
      mimeType: att.mimeType,
      size,
      text: text.slice(0, 16000),
      category,
      path: attPath,
    });
  }
  return results;
}

const SPREADSHEET_EXTS = new Set([".xlsx", ".xls", ".csv"]);
const DOCUMENT_EXTS = new Set([".docx", ".doc"]);
const PRESENTATION_EXTS = new Set([".pptx", ".ppt"]);
const RASTER_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp", ".ico", ".tif", ".tiff"]);

function extToCategory(ext) {
  if (SPREADSHEET_EXTS.has(ext)) return "spreadsheet";
  if (DOCUMENT_EXTS.has(ext)) return "document";
  if (PRESENTATION_EXTS.has(ext)) return "presentation";
  if (ext === ".pdf") return "pdf";
  return "binary";
}

function isImage(ext) {
  return ext === ".svg" || RASTER_EXTS.has(ext);
}

export function isRasterAttachment(filename) {
  return RASTER_EXTS.has(extname(String(filename ?? "").trim()).toLowerCase());
}
