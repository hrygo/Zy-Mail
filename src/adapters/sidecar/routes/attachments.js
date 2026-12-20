import { readFileSync } from "node:fs";
import { zipSync } from "fflate";
import { getAttachmentMeta, prepareAttachmentArchive, readAttachment } from "../services/attachment-reader.js";
import { ensureAttachmentDownloaded } from "../../../services/attachment-download.js";
import { getDb, initSchema } from "../../../db/index.js";
import {
  normalizeAttachmentCandidateLimit,
  normalizeAttachmentCandidateQuery,
  searchInboundAttachmentCandidates,
} from "../../../services/attachment-candidates.js";
import { newPublicId } from "../../../workspace/ids.js";

const STATUS_BY_CODE = {
  ATTACHMENT_NOT_FOUND: 404,
  ATTACHMENT_NOT_EXTRACTED: 409,
  ATTACHMENT_MISSING: 404,
  OUTSIDE_ROOT: 403,
  UNSUPPORTED_PREVIEW: 415,
  EMAIL_NOT_FOUND: 404,
  ATTACHMENT_ARCHIVE_UNAVAILABLE: 409,
  ATTACHMENT_ARCHIVE_INCOMPLETE: 409,
  ATTACHMENT_CANDIDATE_QUERY_INVALID: 400,
  ATTACHMENT_CANDIDATE_LIMIT_INVALID: 400,
};

const MESSAGE_BY_CODE = {
  ATTACHMENT_NOT_FOUND: "Attachment not found",
  ATTACHMENT_NOT_EXTRACTED: "Attachment has not been extracted locally",
  ATTACHMENT_MISSING: "Extracted attachment file is missing",
  OUTSIDE_ROOT: "Attachment is outside approved local roots",
  UNSUPPORTED_PREVIEW: "This attachment is available for download only",
  EMAIL_NOT_FOUND: "Email not found",
  ATTACHMENT_ARCHIVE_UNAVAILABLE: "At least two attachments are required",
  ATTACHMENT_ARCHIVE_INCOMPLETE: "Every attachment must be available locally",
  ATTACHMENT_CANDIDATE_QUERY_INVALID: "Attachment candidate query is invalid",
  ATTACHMENT_CANDIDATE_LIMIT_INVALID: "Attachment candidate limit must be an integer",
  ATTACHMENT_ERROR: "Unable to read attachment",
};

const CANDIDATE_QUERY_FIELDS = new Set(["query", "limit"]);

function parseId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function candidateError(code) {
  return Object.assign(new Error(MESSAGE_BY_CODE[code] || MESSAGE_BY_CODE.ATTACHMENT_ERROR), { code });
}

function parseCandidateQuery(query) {
  if (!query || typeof query !== "object" || Array.isArray(query)) {
    throw candidateError("ATTACHMENT_CANDIDATE_QUERY_INVALID");
  }
  const unknown = Object.keys(query).filter((field) => !CANDIDATE_QUERY_FIELDS.has(field));
  if (unknown.length > 0 || Array.isArray(query.query) || Array.isArray(query.limit)) {
    throw candidateError("ATTACHMENT_CANDIDATE_QUERY_INVALID");
  }
  const normalizedQuery = normalizeAttachmentCandidateQuery(query.query);
  if (normalizedQuery === null) throw candidateError("ATTACHMENT_CANDIDATE_QUERY_INVALID");
  const normalizedLimit = normalizeAttachmentCandidateLimit(query.limit);
  if (normalizedLimit === null) throw candidateError("ATTACHMENT_CANDIDATE_LIMIT_INVALID");
  return { query: normalizedQuery, limit: normalizedLimit };
}

export function sendAttachmentError(reply, error) {
  const rawCode = String(error?.code || "ATTACHMENT_ERROR");
  const code = /^[A-Z0-9_]+$/.test(rawCode) ? rawCode : "ATTACHMENT_ERROR";
  return reply.code(STATUS_BY_CODE[code] || 400).send({
    code,
    message: MESSAGE_BY_CODE[code] || MESSAGE_BY_CODE.ATTACHMENT_ERROR,
  });
}

function setDisposition(reply, disposition, filename) {
  const encoded = encodeURIComponent(filename).replace(/['()]/g, "");
  reply.header("content-disposition", `${disposition}; filename*=UTF-8''${encoded}`);
}

const RECOVERABLE_DOWNLOAD_ERRORS = new Set([
  "ATTACHMENT_NOT_EXTRACTED",
  "ATTACHMENT_MISSING",
  "OUTSIDE_ROOT",
]);

export async function attachmentRoutes(app, { db, roots, root, sessionFactory } = {}) {
  const database = db || getDb();
  initSchema(database);
  // Loopback-only read (no LocalSession, per AGENTS.md); static path precedes `/api/attachments/:id/*`.
  app.get("/api/attachments/candidates", (request, reply) => {
    try {
      const parsed = parseCandidateQuery(request.query);
      const candidates = searchInboundAttachmentCandidates(database, parsed);
      return reply.header("Cache-Control", "no-store").send({
        schema_version: 1,
        query: parsed.query,
        candidates,
        total: candidates.length,
        request_id: newPublicId("req"),
      });
    } catch (error) {
      return sendAttachmentError(reply, error);
    }
  });

  app.get("/api/attachments/:id/meta", (request, reply) => {
    const id = parseId(request.params.id);
    if (!id) return reply.code(400).send({ code: "INVALID_ID", message: "Attachment ID must be a positive integer" });
    try {
      return getAttachmentMeta(database, id, { roots, root });
    } catch (error) {
      return sendAttachmentError(reply, error);
    }
  });

  app.get("/api/attachments/:id/content", (request, reply) => {
    const id = parseId(request.params.id);
    if (!id) return reply.code(400).send({ code: "INVALID_ID", message: "Attachment ID must be a positive integer" });
    try {
      const result = readAttachment(database, id, { download: false, roots, root });
      reply.type(result.contentType);
      reply.header("x-content-type-options", "nosniff");
      reply.header("content-disposition", "inline");
      return reply.send(result.buffer);
    } catch (error) {
      return sendAttachmentError(reply, error);
    }
  });

  app.get("/api/attachments/:id/download", async (request, reply) => {
    const id = parseId(request.params.id);
    if (!id) return reply.code(400).send({ code: "INVALID_ID", message: "Attachment ID must be a positive integer" });
    try {
      const result = readAttachment(database, id, { download: true, roots, root });
      reply.type(result.contentType);
      reply.header("x-content-type-options", "nosniff");
      setDisposition(reply, "attachment", result.filename);
      return reply.send(result.buffer);
    } catch (error) {
      if (RECOVERABLE_DOWNLOAD_ERRORS.has(error?.code)) {
        const ensured = await ensureAttachmentDownloaded(database, id, { root, sessionFactory });
        if (ensured.status === "downloaded" || ensured.status === "already-local") {
          try {
            const result = readAttachment(database, id, { download: true, roots, root });
            reply.type(result.contentType);
            reply.header("x-content-type-options", "nosniff");
            setDisposition(reply, "attachment", result.filename);
            return reply.send(result.buffer);
          } catch (retryError) {
            return sendAttachmentError(reply, retryError);
          }
        }
        const code = error?.code || "ATTACHMENT_NOT_EXTRACTED";
        return reply.code(STATUS_BY_CODE[code] || 409).send({
          code,
          message: `Attachment is not available locally (on-demand download status: ${ensured.status})`,
        });
      }
      return sendAttachmentError(reply, error);
    }
  });

  app.get("/api/emails/:id/attachments/archive", (request, reply) => {
    const id = parseId(request.params.id);
    if (!id) return reply.code(400).send({ code: "INVALID_ID", message: "Email ID must be a positive integer" });

    let prepared;
    try {
      prepared = prepareAttachmentArchive(database, id, { roots, root });
    } catch (error) {
      return sendAttachmentError(reply, error);
    }

    const zipEntries = {};
    for (const entry of prepared.entries) {
      zipEntries[entry.name] = new Uint8Array(readFileSync(entry.path));
    }
    const archiveBuffer = Buffer.from(zipSync(zipEntries, { level: 6 }));

    reply.type("application/zip");
    reply.header("x-content-type-options", "nosniff");
    setDisposition(reply, "attachment", prepared.filename);
    return reply.send(archiveBuffer);
  });
}
