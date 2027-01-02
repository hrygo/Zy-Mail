/**
 * Bounded, read-only access to an attachment's already-extracted local text.
 *
 * Default reads do not start a parser. They return an availability state
 * when no readable text is cached. Explicit parsing uses existing files.
 *
 * Offsets are Unicode code points rather than UTF-16 units. A model paging
 * through a Chinese document with byte or UTF-16 offsets lands in the middle
 * of a surrogate pair often enough to produce replacement characters, and
 * re-reading to recover from that is exactly the round trip this tool is
 * meant to remove.
 */
import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";

import { resolveStoredAttachmentPath, toPortableAttachmentPath } from "./attachment-path.js";
import { isAgentHandoffCaller } from "../domain/agent-handoff/cli-command-policy.js";
import { assertEmailNotSpam } from "./agent-spam-guard.js";
import { paths } from "../paths.js";

export const DEFAULT_ATTACHMENT_CHARS = 8_000;
export const MAX_ATTACHMENT_CHARS = 20_000;
const MAX_TEXT_BYTES = 32 * 1024 * 1024;
const HASH_CHUNK_BYTES = 64 * 1024;

export class AttachmentReadError extends Error {
  constructor(message, { code, status = 400, details = null } = {}) {
    super(message);
    this.name = "AttachmentReadError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function fail(code, message, status, details) {
  throw new AttachmentReadError(message, { code, status, details });
}

function normalizeAttachmentId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) {
    fail("ATTACHMENT_ID_INVALID", "attachment_id must be a positive integer", 400);
  }
  return id;
}

function normalizeBound(value, fallback, maximum, name) {
  if (value === undefined || value === null) return fallback;
  const bound = Number(value);
  if (!Number.isSafeInteger(bound) || bound < 0) {
    fail("ATTACHMENT_BOUND_INVALID", `${name} must be a non-negative integer`, 400);
  }
  return Math.min(bound, maximum);
}

function isInside(root, candidate) {
  const fromRoot = relative(root, candidate);
  return fromRoot === "" || (!fromRoot.startsWith(`..${sep}`) && fromRoot !== ".." && !isAbsolute(fromRoot));
}

function safeFilename(value) {
  const raw = String(value || "").split(/[\\/]/).pop() || "";
  const cleaned = raw.replace(/[\u0000-\u001f\u007f"\\/]+/g, "_").trim().slice(0, 200);
  return cleaned || "attachment";
}

function safeMimeType(value) {
  const text = String(value || "").replace(/[\0\r\n]+/g, " ").trim();
  return text || null;
}

function safeSize(value) {
  if (value === null || value === undefined || value === "") return null;
  const size = Number(value);
  return Number.isSafeInteger(size) && size >= 0 ? size : null;
}

function safeCategory(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/[\0\r\n]+/g, " ").trim();
  return text || null;
}

const SNIFF_BYTES = 4_096;
const MIN_PRINTABLE_RATIO = 0.9;
const MAGIC_KINDS = [
  { kind: "pdf", test: (buffer) => buffer.subarray(0, 5).toString("latin1") === "%PDF-" },
  { kind: "ooxml", test: (buffer) => buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04 },
  { kind: "ole", test: (buffer) => buffer[0] === 0xd0 && buffer[1] === 0xcf && buffer[2] === 0x11 && buffer[3] === 0xe0 },
  {
    kind: "image",
    test: (buffer) => (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff)
      || (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47)
      || buffer.subarray(0, 4).toString("latin1") === "GIF8"
      || (buffer.subarray(0, 4).toString("latin1") === "RIFF" && buffer.subarray(8, 12).toString("latin1") === "WEBP")
      || buffer.subarray(0, 4).toString("latin1") === "II*\0"
      || buffer.subarray(0, 4).toString("latin1") === "MM\0*",
  },
];

/**
 * Judge a payload by its bytes, not by the name it was stored under.
 *
 * `parsed_path` is supposed to point at extracted text, but an attachment that
 * was downloaded and never parsed still has that column set — to the original
 * PDF or Word file. Decoding those bytes as UTF-8 succeeds and yields megabytes
 * of binary noise, so the reader has to classify before it decodes.
 */
export function classifyAttachmentBytes(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input ?? []);
  if (buffer.length === 0) return { binary: false, kind: "text", printable_ratio: 1 };
  const sample = buffer.subarray(0, SNIFF_BYTES);
  let printable = 0;
  let hasNul = false;
  for (const byte of sample) {
    if (byte === 0) hasNul = true;
    if (byte === 0x09 || byte === 0x0a || byte === 0x0d || (byte >= 0x20 && byte !== 0x7f)) printable += 1;
  }
  const printableRatio = printable / sample.length;
  for (const { kind, test } of MAGIC_KINDS) {
    if (test(buffer)) return { binary: true, kind, printable_ratio: printableRatio };
  }
  if (hasNul || printableRatio < MIN_PRINTABLE_RATIO) {
    return { binary: true, kind: "binary", printable_ratio: printableRatio };
  }
  return { binary: false, kind: "text", printable_ratio: printableRatio };
}

/**
 * Resolve the extracted text on disk without following anything out of the
 * attachment root. A symlinked extract would otherwise let a crafted
 * attachment point the reader at an arbitrary file.
 */
function resolveReadablePath(storedPath, root) {
  if (!toPortableAttachmentPath(storedPath, { root })) {
    return { state: "outside_root", path: null };
  }
  const candidate = resolveStoredAttachmentPath(storedPath, { root });
  if (!candidate) return { state: "outside_root", path: null };
  let realPath;
  try {
    realPath = realpathSync(candidate);
  } catch {
    return { state: "missing", path: null };
  }
  const realRoot = (() => {
    try {
      return realpathSync(root);
    } catch {
      return resolve(root);
    }
  })();
  if (!isInside(realRoot, realPath) || realPath === realRoot) return { state: "outside_root", path: null };
  let stats;
  try {
    stats = statSync(realPath);
  } catch {
    return { state: "missing", path: null };
  }
  if (!stats.isFile()) return { state: "missing", path: null };
  if (stats.size > MAX_TEXT_BYTES) return { state: "too_large", path: realPath, size: stats.size };
  return { state: "available", path: realPath, size: stats.size };
}

/**
 * Sniff the head of a file for magic/printable classification while computing
 * its exact SHA-256 over disk bytes in bounded 64 KiB chunks.
 */
function inspectAttachmentFile(filePath) {
  const fd = openSync(filePath, "r");
  try {
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let head = null;
    let position = 0;
    while (true) {
      // The file may grow after the initial stat; probe only one byte beyond
      // the existing cap instead of following an indefinitely growing file.
      const remaining = MAX_TEXT_BYTES - position;
      const bytesRead = readSync(fd, chunk, 0, Math.min(HASH_CHUNK_BYTES, remaining + 1), position);
      if (bytesRead <= 0) break;
      if (bytesRead > remaining) throw new Error("attachment_too_large");
      const slice = chunk.subarray(0, bytesRead);
      if (head === null) {
        head = Buffer.from(slice.subarray(0, Math.min(bytesRead, SNIFF_BYTES)));
      } else if (head.length < SNIFF_BYTES) {
        const needed = SNIFF_BYTES - head.length;
        head = Buffer.concat([head, slice.subarray(0, Math.min(bytesRead, needed))]);
      }
      hash.update(slice);
      position += bytesRead;
    }
    return {
      head: head ?? Buffer.alloc(0),
      file_sha256: hash.digest("hex"),
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * Cut a window out of a code-point sequence without materialising the sequence.
 *
 * `Array.from(text)` allocates one array slot per code point, so a 30 MB text
 * extract costs hundreds of megabytes of transient memory just to return the
 * first page of it. Walking the string once keeps memory at the window size and
 * still yields the exact total the caller needs for `next_offset`.
 */
function codePointWindow(text, start, limit) {
  let index = 0;
  let slice = "";
  for (const character of text) {
    if (index >= start && index < start + limit) slice += character;
    index += 1;
  }
  return { slice, total: index };
}

function attachmentBase(row, { root = paths.attachments } = {}) {
  const mimeType = safeMimeType(row.mime_type ?? row.media_type);
  const category = safeCategory(row.category);
  return {
    attachment_id: Number(row.attachment_id ?? row.id),
    email_id: row.email_id !== undefined && row.email_id !== null ? Number(row.email_id) : null,
    filename: safeFilename(row.filename),
    mime_type: mimeType,
    media_type: mimeType,
    size: safeSize(row.size),
    parsed_path: toPortableAttachmentPath(row.parsed_path, { root }),
    local_path: null,
    file_sha256: null,
    ...(category ? { category } : {}),
  };
}

function loadAttachmentRow(db, attachmentId) {
  const row = db.prepare(`
    SELECT a.id, a.email_id, a.filename, a.mime_type, a.size, a.parsed_path, a.remote_id, a.category
    FROM attachments a WHERE a.id = ?
  `).get(attachmentId);
  if (!row) fail("ATTACHMENT_NOT_FOUND", "Attachment not found", 404);
  if (isAgentHandoffCaller() && row.email_id !== null && row.email_id !== undefined) {
    assertEmailNotSpam(db, row.email_id);
  }
  return row;
}

/**
 * Answer "can this attachment be read as text, and if not why" without reading
 * its body into memory.
 */
export function describeAttachmentText(db, input = {}, options = {}) {
  return describeAttachmentRow(loadAttachmentRow(db, normalizeAttachmentId(input.attachment_id)), options);
}

/**
 * Same answer for a row the caller already holds.
 *
 * A context read has the attachment row in hand; re-querying it just to sniff
 * the file would double the database work for every attachment.
 */
export function describeAttachmentRow(row, { root = paths.attachments, readSnapshot = null } = {}) {
  const base = attachmentBase(row, { root });
  if (!row.parsed_path || String(row.parsed_path).trim() === "") {
    return { ...base, text_state: "missing", reason: row.remote_id ? "not_cached" : "not_parsed" };
  }
  const resolved = resolveReadablePath(row.parsed_path, root);
  if (resolved.state !== "available") {
    if (resolved.state === "outside_root") {
      fail("ATTACHMENT_OUTSIDE_ROOT", "Attachment is outside approved local roots", 403);
    }
    // An oversized extract is readable-but-refused, not absent: the reader
    // reports `failed` for it, and this answer must not disagree.
    return {
      ...base,
      local_path: resolved.path ?? null,
      text_state: resolved.state === "too_large" ? "failed" : "missing",
      reason: resolved.state === "too_large" ? "attachment_too_large" : "attachment_missing",
    };
  }
  let inspected;
  try {
    if (readSnapshot) {
      const bytes = readSnapshot(row.parsed_path);
      if (!Buffer.isBuffer(bytes) || bytes.length > MAX_TEXT_BYTES) throw new Error('attachment_too_large');
      inspected = { head: bytes.subarray(0, SNIFF_BYTES), file_sha256: createHash('sha256').update(bytes).digest('hex') };
    } else {
      inspected = inspectAttachmentFile(resolved.path);
    }
  } catch (error) {
    if (error?.code === 'ATTACHMENT_LOCAL_PARSE_UNSUPPORTED') throw error;
    return { ...base, local_path: resolved.path, text_state: "failed", reason: "read_failed" };
  }
  const classification = classifyAttachmentBytes(inspected.head);
  if (classification.binary) {
    return {
      ...base,
      local_path: resolved.path,
      file_sha256: inspected.file_sha256,
      text_state: "raw_only",
      reason: `binary_payload:${classification.kind}`,
      payload_kind: classification.kind,
    };
  }
  return {
    ...base,
    local_path: resolved.path,
    file_sha256: inspected.file_sha256,
    text_state: "parsed",
  };
}

/**
 * Single attachment metadata projection shared by `mail context`, `query show`
 * and `query thread`. Outside-root DB remnants never fail a mail read; they
 * degrade to `text_state: "missing"` (`reason: "attachment_outside_root"`) with
 * `parsed_path: null` and `local_path: null`.
 */
export function projectAttachmentRow(row, { root = paths.attachments, sourceRef = null, includeQueryFields = false } = {}) {
  let described;
  try {
    described = describeAttachmentRow(row, { root });
  } catch (error) {
    const outsideRoot = error?.code === "ATTACHMENT_OUTSIDE_ROOT";
    described = {
      ...attachmentBase(row, { root }),
      ...(outsideRoot ? { parsed_path: null, local_path: null } : {}),
      text_state: outsideRoot ? "missing" : "unknown",
      ...(outsideRoot ? { reason: "attachment_outside_root" } : {}),
    };
  }
  return {
    ...described,
    availability: described.parsed_path ? "available" : "not_extracted",
    ...(includeQueryFields ? {
      remote_id: row.remote_id ?? null,
      content_summary: row.content_summary ?? null,
    } : {}),
    ...(sourceRef ? { source_ref: sourceRef } : {}),
  };
}

/**
 * Read text for an attachment that was stored but never parsed.
 *
 * Opt-in, and bounded on purpose. It parses the file that is already on disk
 * with the same parser the pipeline uses; it never downloads, never writes, and
 * never touches the database. Without the flag the reader keeps its original
 * promise -- a read never becomes work -- so a caller that wants cheap
 * behaviour still gets it by default.
 *
 * `parse` is injected rather than imported so this module keeps no dependency
 * on the parser pipeline (and so the CLI, not the reader, owns that decision).
 */
export async function readAttachmentTextWithLocalParse(db, input = {}, { root = paths.attachments, parse, readSnapshot = null,
  includePageSpans = false } = {}) {
  const row = loadAttachmentRow(db, normalizeAttachmentId(input.attachment_id));

  // Decide with a bounded sniff + hash pass, not a second full read.
  const cached = describeAttachmentRow(row, { root, readSnapshot });
  if (cached.text_state !== "raw_only" || typeof parse !== "function") {
    if (readSnapshot) fail("ATTACHMENT_TEXT_UNAVAILABLE", "Attachment snapshot is no longer a raw file", 400);
    if (input.pages) fail("ATTACHMENT_PAGE_RANGE_INVALID", "PDF page range requires an available raw PDF and local parser", 400);
    return readAttachmentText(db, input, { root });
  }

  const pageRange = input.pages;
  let firstPage;
  let lastPage;
  if (pageRange) {
    const parts = /^(\d+)(?:-(\d+))?$/.exec(String(pageRange));
    firstPage = Number(parts?.[1]);
    lastPage = Number(parts?.[2] ?? parts?.[1]);
    if (cached.payload_kind !== "pdf" || !Number.isSafeInteger(firstPage) || !Number.isSafeInteger(lastPage)
      || firstPage < 1 || lastPage < firstPage) {
      fail("ATTACHMENT_PAGE_RANGE_INVALID", "PDF page range requires a raw PDF and a valid page selector", 400);
    }
  }

  const offset = normalizeBound(input.offset, 0, Number.MAX_SAFE_INTEGER, "offset");
  const maxChars = normalizeBound(input.max_chars, DEFAULT_ATTACHMENT_CHARS, MAX_ATTACHMENT_CHARS, "max_chars");
  const base = {
    ...attachmentBase(row, { root }),
    local_path: cached.local_path,
    file_sha256: cached.file_sha256,
    ...(pageRange ? { page_range: pageRange } : {}),
    offset,
    max_chars: maxChars,
  };

  let parsed;
  try {
    parsed = await parse(cached.local_path, {
      filename: row.filename,
      mimeType: row.mime_type,
      size: row.size,
      fullText: true,
    });
  } catch (error) {
    parsed = { reason: error?.reason ?? `parse_failed:${error?.message || "unknown"}` };
  }

  let text = String(parsed?.text || "");
  let pageSpans = Array.isArray(parsed?.page_spans) ? parsed.page_spans : null;
  const pagesTotal = Number.isSafeInteger(parsed?.pages_total) ? parsed.pages_total : null;
  const pageCoverage = pagesTotal !== null ? {
    pages_total: pagesTotal,
    ...(pageSpans ? { pages_without_text: pagesTotal - pageSpans.length } : {}),
  } : {};
  let reason = parsed?.reason;
  // When extraction fails, the page count can be unknown. Keep the parser's
  // reason unless its result establishes that the requested range is invalid.
  if (pageRange && ((pagesTotal !== null && lastPage > pagesTotal) || (text && !pageSpans))) {
    fail("ATTACHMENT_PAGE_RANGE_INVALID", "PDF page range is unavailable or outside the document", 400);
  }
  if (pageRange && pageSpans) {
    pageSpans = pageSpans.filter((span) => span.page >= firstPage && span.page <= lastPage);
    if (pageSpans.length === 0) {
      text = "";
      reason ??= "ocr_required";
    } else {
      const begin = pageSpans[0].start;
      const end = pageSpans.at(-1).end;
      text = codePointWindow(text, begin, end - begin).slice;
      pageSpans = pageSpans.map((span) => ({ ...span, start: span.start - begin, end: span.end - begin }));
    }
  }
  const { slice, total: totalChars } = codePointWindow(text, offset, maxChars);
  if (totalChars === 0) {
    return {
      ...base,
      ...pageCoverage,
      ...attachmentPageWindow(pageSpans, 0, 0),
      availability: "not_parsed",
      text_state: "raw_only",
      ...(cached.payload_kind ? { payload_kind: cached.payload_kind } : {}),
      parsed_via: "local_parse",
      reason: reason ?? (cached.payload_kind === "image" ? "ocr_required"
        : parsed?.error ? `parse_failed:${parsed.error}` : "parser_returned_no_text"),
      text_hash: null,
      text: "",
      total_chars: 0,
      next_offset: null,
      truncated: false,
    };
  }

  const start = Math.min(offset, totalChars);
  const truncated = start + maxChars < totalChars;
  const parserIncomplete = parsed?.parse_complete === false || /…\[truncated(?::[^\]]*)?\]\s*$/.test(text);
  return {
    ...base,
    ...pageCoverage,
    ...attachmentPageWindow(pageSpans, start, start + Array.from(slice).length),
    ...(pageSpans && includePageSpans ? { page_spans: pageSpans } : {}),
    ...(pageSpans || parserIncomplete || parsed?.parse_complete === true ? { parse_complete: !parserIncomplete } : {}),
    availability: "ready",
    text_state: "parsed",
    parsed_via: "local_parse",
    ...(parsed && parsed.category ? { category: parsed.category } : {}),
    text_hash: `sha256:${createHash("sha256").update(text).digest("hex")}`,
    empty: false,
    text: slice,
    total_chars: totalChars,
    next_offset: truncated ? start + maxChars : null,
    truncated: truncated || parserIncomplete,
  };
}

export function attachmentPageWindow(spans, start, end) {
  if (!spans) return {};
  const pages = end <= start ? [] : spans.filter(span => span.start < end && span.end > start).map(span => span.page);
  return { pages_kept: pages.length, pages_returned: pages };
}

export function readAttachmentText(db, input = {}, { root = paths.attachments, includeFullText = false } = {}) {
  const attachmentId = normalizeAttachmentId(input.attachment_id);
  const offset = normalizeBound(input.offset, 0, Number.MAX_SAFE_INTEGER, "offset");
  const maxChars = normalizeBound(
    input.max_chars,
    DEFAULT_ATTACHMENT_CHARS,
    MAX_ATTACHMENT_CHARS,
    "max_chars",
  );

  const row = loadAttachmentRow(db, attachmentId);
  const base = {
    ...attachmentBase(row, { root }),
    offset,
    max_chars: maxChars,
  };

  if (!row.parsed_path || String(row.parsed_path).trim() === "") {
    return {
      ...base,
      availability: row.remote_id ? "not_cached" : "not_parsed",
      text_state: "missing",
      reason: row.remote_id ? "not_cached" : "not_parsed",
      text_hash: null,
      text: "",
      total_chars: 0,
      next_offset: null,
      truncated: false,
    };
  }

  const resolved = resolveReadablePath(row.parsed_path, root);
  if (resolved.state !== "available") {
    if (resolved.state === "outside_root") {
      fail("ATTACHMENT_OUTSIDE_ROOT", "Attachment is outside approved local roots", 403);
    }
    return {
      ...base,
      local_path: resolved.path ?? null,
      // A file that was extracted but is no longer readable is a caching
      // problem, not a parsing one: the extract exists, this process just
      // cannot open it. Reporting `not_parsed` would send the caller to
      // re-parse something that is already parsed.
      availability: resolved.state === "too_large" ? "not_parsed" : "not_cached",
      text_state: resolved.state === "too_large" ? "failed" : "missing",
      reason: resolved.state === "too_large" ? "attachment_too_large" : "attachment_missing",
      text_hash: null,
      text: "",
      total_chars: 0,
      next_offset: null,
      truncated: false,
    };
  }

  let inspected;
  try {
    inspected = inspectAttachmentFile(resolved.path);
  } catch {
    return {
      ...base,
      local_path: resolved.path,
      availability: "not_cached",
      text_state: "failed",
      reason: "read_failed",
      text_hash: null,
      text: "",
      total_chars: 0,
      next_offset: null,
      truncated: false,
    };
  }

  const classification = classifyAttachmentBytes(inspected.head);
  if (classification.binary) {
    return {
      ...base,
      local_path: resolved.path,
      file_sha256: inspected.file_sha256,
      availability: "not_parsed",
      text_state: "raw_only",
      reason: `binary_payload:${classification.kind}`,
      payload_kind: classification.kind,
      text_hash: null,
      text: "",
      total_chars: 0,
      next_offset: null,
      truncated: false,
    };
  }

  let text;
  try {
    text = readFileSync(resolved.path, "utf8");
  } catch {
    return {
      ...base,
      local_path: resolved.path,
      file_sha256: inspected.file_sha256,
      availability: "not_cached",
      text_state: "failed",
      reason: "read_failed",
      text_hash: null,
      text: "",
      total_chars: 0,
      next_offset: null,
      truncated: false,
    };
  }

  // Code points, not code units: see the note at the top of this file. One walk
  // yields both the window and the total, so a large extract is never expanded
  // into a per-code-point array.
  const { slice, total: totalChars } = codePointWindow(text, offset, maxChars);
  const start = Math.min(offset, totalChars);
  const truncated = start + maxChars < totalChars;

  // Earlier PDF parsers persisted a textual omission marker. Preserve its
  // incomplete state even when the current window reaches the cached end.
  const legacyCut = /…\[truncated(?:: kept p1-p(\d+) of (\d+), \d+ page\(s\) omitted)?\]\s*$/.exec(text);
  const result = {
    ...base,
    ...(legacyCut ? { parse_complete: false, ...(legacyCut[2] ? { pages_total: Number(legacyCut[2]) } : {}) } : {}),
    local_path: resolved.path,
    file_sha256: inspected.file_sha256,
    availability: "ready",
    text_state: "parsed",
    text_hash: `sha256:${createHash("sha256").update(text).digest("hex")}`,
    empty: totalChars === 0,
    text: slice,
    total_chars: totalChars,
    next_offset: truncated ? start + maxChars : null,
    truncated: truncated || Boolean(legacyCut),
  };
  if (includeFullText) Object.defineProperty(result, "snapshot_text", { value: text, enumerable: false });
  return result;
}
