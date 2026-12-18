import { stableStringify } from "../workspace/canonical.js";
import { KnowledgeError } from "./errors.js";
import { createOperationService } from "./operations.js";

const FORMATS = Object.freeze(["markdown", "json"]);
const LARGE_MANIFEST_BYTES = 64 * 1024;
export { FORMATS as EXPORT_FORMATS, LARGE_MANIFEST_BYTES };

function requireRevision(db, ids) {
  const revision = db.prepare(
    "SELECT revision_id, entry_id, revision_no, title, claim, document_json, content_hash FROM knowledge_revisions WHERE revision_id = ?"
  ).get(ids.revision_id);
  if (!revision || revision.entry_id !== ids.entry_id) {
    throw new KnowledgeError("OBJECT_NOT_AVAILABLE", { details: { entry_id: ids.entry_id, revision_id: ids.revision_id } });
  }
  return revision;
}

function blocksOf(revision) {
  try {
    const doc = JSON.parse(revision.document_json || "{}");
    if (Array.isArray(doc.blocks)) return doc.blocks;
  } catch (err) { void err; }
  return [];
}

function renderMarkdown(revision) {
  const lines = ["# " + revision.title, "", revision.claim, ""];
  for (const block of blocksOf(revision)) {
    if (block && typeof block.text === "string" && block.text !== "") lines.push(block.text, "");
  }
  lines.push("---", "revision_id: " + revision.revision_id, "content_hash: " + revision.content_hash, "");
  return Buffer.from(lines.join("\n"), "utf8");
}

function renderJson(revision) {
  return Buffer.from(stableStringify({
    revision_id: revision.revision_id,
    entry_id: revision.entry_id,
    revision_no: revision.revision_no,
    title: revision.title,
    claim: revision.claim,
    document: JSON.parse(revision.document_json || "{}"),
    content_hash: revision.content_hash,
  }), "utf8");
}

export function renderExport(db, args) {
  const format = args.format ?? "markdown";
  if (!FORMATS.includes(format)) throw new KnowledgeError("INVALID_ARGUMENT");
  const revision = requireRevision(db, { entry_id: args.entry_id, revision_id: args.revision_id });
  const bytes = format === "json" ? renderJson(revision) : renderMarkdown(revision);
  return { bytes, content_hash: revision.content_hash, media_type: format === "json" ? "application/json" : "text/markdown" };
}

export function createExportService(args) {
  const db = args.db;
  const resources = args.resources ?? null;
  const clock = args.clock ?? (() => Date.now());
  if (!db) throw new TypeError("export service needs a database");
  const ops = args.operations || createOperationService({ db, clock });

  async function exportRevision(run) {
    const scopeId = run.scope_id ?? "local";
    const principalId = run.principal_id ?? "local_user";
    const format = run.format ?? "markdown";
    if (!FORMATS.includes(format)) throw new KnowledgeError("INVALID_ARGUMENT");
    const revision = requireRevision(db, { entry_id: run.entry_id, revision_id: run.revision_id });
    const key = run.request_key ?? ("export:" + run.revision_id + ":" + format);
    const state = ops.begin({
      scope_id: scopeId, principal_id: principalId,
      kind: "export", action: format,
      request_key: key,
      request: { entry_id: run.entry_id, revision_id: run.revision_id, format },
    });
    if (state.status === "replay" || state.status === "existing") return { replayed: true, result: state.response };
    if (state.status === "in_progress") throw new KnowledgeError("IDEMPOTENCY_IN_PROGRESS");
    const lease = ops.claimLease(state.operation.operation_id);
    try {
      const rendered = renderExport(db, { entry_id: run.entry_id, revision_id: run.revision_id, format });
      let manifest = { inline: rendered.bytes.toString("utf8") };
      if (rendered.bytes.byteLength > LARGE_MANIFEST_BYTES) {
        if (!resources) throw new KnowledgeError("INVALID_ARGUMENT");
        const entry = db.prepare("SELECT sensitivity FROM knowledge_entries WHERE entry_id = ?").get(run.entry_id);
        const stored = await resources.registerObject({
          kind: "attachment",
          media_type: rendered.media_type,
          input: rendered.bytes,
          sensitivity: entry?.sensitivity ?? "normal",
          display_name: run.revision_id + "." + (format === "json" ? "json" : "md"),
        });
        manifest = { resource_id: stored.resource_id, object_hash: stored.object_hash, size_bytes: stored.size_bytes };
      }
      const result = {
        revision_id: run.revision_id,
        content_hash: revision.content_hash,
        media_type: rendered.media_type,
        size_bytes: rendered.bytes.byteLength,
        manifest,
      };
      ops.succeed(state.operation.operation_id, lease.lease_token, { result, effect_state: "applied" });
      return { replayed: false, result };
    } catch (err) {
      if (err instanceof KnowledgeError) throw err;
      try {
        ops.fail(state.operation.operation_id, lease.lease_token, { code: "UNKNOWN_EXTERNAL_EFFECT", effect_state: "none" });
      } catch (ignored) { void ignored; }
      throw new KnowledgeError("UNKNOWN_EXTERNAL_EFFECT", { details: { revision_id: run.revision_id } });
    }
  }

  return Object.freeze({ exportRevision, renderExport: (a) => renderExport(db, a) });
}
