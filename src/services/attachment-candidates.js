/**
 * Read-only candidate search for the WebUI draft attachment picker.
 *
 * The draft attachment contract only accepts `rs_…` managed resources or
 * `email_attachment:<id>` references. This module lets the WebUI surface the
 * inbound attachments that can be referenced as `email_attachment:<id>`
 * without exposing any storage path or triggering a remote call.
 */

const DEFAULT_LIMIT = 20;
const MIN_LIMIT = 1;
const MAX_LIMIT = 100;
const MAX_QUERY_LENGTH = 200;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;
const LIKE_ESCAPE_PATTERN = /[\\%_]/gu;

const CANDIDATE_SELECT = `
  SELECT a.id AS attachment_id,
         a.filename AS filename,
         a.mime_type AS media_type,
         a.size AS size,
         a.resource_id AS resource_id,
         e.id AS email_id,
         e.subject AS email_subject,
         e.from_addr AS from_addr,
         e.date AS email_date,
         CASE WHEN a.resource_id IS NOT NULL THEN 1 ELSE 0 END AS registered
    FROM attachments AS a
    JOIN emails AS e ON e.id = a.email_id
   WHERE e.direction = 'inbound'
     AND (? IS NULL OR LOWER(COALESCE(a.filename, '')) LIKE ? ESCAPE '\\')
   ORDER BY e.date DESC, e.id DESC, a.id DESC
   LIMIT ?
`;

/** Trim and validate the optional filename substring. Returns null when invalid. */
export function normalizeAttachmentCandidateQuery(value) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length > MAX_QUERY_LENGTH || CONTROL_CHARACTER_PATTERN.test(trimmed)) return null;
  return trimmed;
}

/**
 * Parse and clamp the requested result limit into 1..100 (default 20).
 * Returns null when the value is present but not an integer.
 */
export function normalizeAttachmentCandidateLimit(value) {
  if (value === undefined || value === null || value === "") return DEFAULT_LIMIT;
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric) || !Number.isInteger(numeric)) return null;
  return Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, numeric));
}

function escapeLike(value) {
  return value.replace(LIKE_ESCAPE_PATTERN, (match) => `\\${match}`);
}

function candidateDto(row) {
  return {
    attachment_id: row.attachment_id,
    filename: row.filename ?? null,
    media_type: row.media_type ?? null,
    size: Number.isSafeInteger(row.size) ? row.size : null,
    resource_id: row.resource_id ?? null,
    email_id: row.email_id,
    email_subject: row.email_subject,
    from_addr: row.from_addr ?? null,
    email_date: row.email_date ?? null,
    registered: Boolean(row.registered),
  };
}

/**
 * List inbound-email attachment candidates, newest first.
 * Returns plain DTOs; callers own the HTTP envelope and status codes.
 */
export function searchInboundAttachmentCandidates(db, { query, limit } = {}) {
  if (!db || typeof db.prepare !== "function") {
    throw new TypeError("Attachment candidate search requires a database handle");
  }
  const normalizedQuery = normalizeAttachmentCandidateQuery(query);
  if (normalizedQuery === null) {
    throw Object.assign(new Error("Attachment candidate query is invalid"), {
      code: "ATTACHMENT_CANDIDATE_QUERY_INVALID",
    });
  }
  const normalizedLimit = normalizeAttachmentCandidateLimit(limit);
  if (normalizedLimit === null) {
    throw Object.assign(new Error("Attachment candidate limit must be an integer"), {
      code: "ATTACHMENT_CANDIDATE_LIMIT_INVALID",
    });
  }
  const pattern = normalizedQuery === "" ? null : `%${escapeLike(normalizedQuery.toLowerCase())}%`;
  const rows = db.prepare(CANDIDATE_SELECT).all(pattern, pattern, normalizedLimit);
  return rows.map(candidateDto);
}