/**
 * T20 - controlled projection: knowledge never lands on disk by itself.
 *
 * A `create` or `revise` changes rows, never files. A file appears only when
 * a caller asks for it by name -- one revision rendered to one path -- and
 * every such request passes the same guard: the target must live under the
 * configured root, sensitive entries stay inside unless the policy names
 * them explicitly, and an existing file the service did not write is never
 * overwritten. A user edit after the last projection is a conflict the caller
 * reconciles, not a diff the service adopts.
 *
 * The operation ledger from T07 is the receipt. Each projection files one
 * `projection` operation, so a retried request replays the recorded manifest
 * instead of writing the file twice, and a failure leaves a row that says
 * what was attempted and whether it may happen again.
 */
import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { KNOWLEDGE_ERROR_CATALOG, KnowledgeError } from "./errors.js";
import { createOperationService } from "./operations.js";
import { sensitivityRank } from "./policy.js";
import { renderExport } from "./export.js";

const PROJECTION_POLICIES = Object.freeze(["normal-only", "explicit-sensitive"]);
const PROJECTION_FORMATS = Object.freeze(["markdown", "json"]);
export { PROJECTION_POLICIES, PROJECTION_FORMATS };

function sha256Hex(bytes) {
  return "sha256:" + createHash("sha256").update(bytes).digest("hex");
}

function fileNameFor(revisionId, format) {
  return `${revisionId}.${format === "json" ? "json" : "md"}`;
}

/**
 * Decide which file a revision projects to, without touching the disk.
 *
 * Pure: path arithmetic plus policy, no reads, no writes. The route and the
 * batch writer share it so a rejected path is rejected the same way in both
 * places, before any operation row exists.
 */
export function planFile({ root, revision_id, format = "markdown", file_name = null }) {
  if (typeof root !== "string" || root === "" || !isAbsolute(root)) {
    throw new KnowledgeError("INVALID_ARGUMENT", { details: { reason: "projection_root" } });
  }
  if (!PROJECTION_FORMATS.includes(format)) throw new KnowledgeError("INVALID_ARGUMENT");
  if (typeof revision_id !== "string" || revision_id.trim() === "") {
    throw new KnowledgeError("INVALID_ARGUMENT");
  }
  const name = file_name ?? fileNameFor(revision_id, format);
  if (typeof name !== "string" || name === "" || name.includes("..") || isAbsolute(name)
    || name.includes("/") || name.includes("\\") || name.includes(sep)) {
    throw new KnowledgeError("INVALID_ARGUMENT", { details: { reason: "projection_file_name" } });
  }
  const absolute = resolve(root, name);
  const rel = relative(root, absolute);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new KnowledgeError("INVALID_ARGUMENT", { details: { reason: "projection_path" } });
  }
  return { absolute_path: absolute, relative_path: rel, file_name: name };
}

function defaultReadFile() {
  throw new KnowledgeError("INVALID_ARGUMENT", { details: { reason: "projection_reader" } });
}

function defaultWriteFile() {
  throw new KnowledgeError("INVALID_ARGUMENT", { details: { reason: "projection_writer" } });
}

export function createProjectionService({
  db,
  operations = null,
  resources = null,
  clock = () => Date.now(),
  policy = {},
  root,
  reader = null,
  writer = null,
} = {}) {
  if (!db) throw new TypeError("projection service needs a database");
  if (typeof root !== "string" || root === "" || !isAbsolute(root)) {
    throw new TypeError("projection service needs an absolute root");
  }
  const sensitivityPolicy = policy.sensitivityPolicy ?? "normal-only";
  if (!PROJECTION_POLICIES.includes(sensitivityPolicy)) {
    throw new TypeError("projection sensitivity policy is invalid");
  }
  const ops = operations || createOperationService({ db, clock });
  const readFile = reader ?? defaultReadFile;
  const writeFile = writer ?? defaultWriteFile;

  function requireEntry(entryId) {
    const entry = db.prepare(
      "SELECT entry_id, sensitivity FROM knowledge_entries WHERE entry_id = ?",
    ).get(entryId) ?? null;
    if (!entry) throw new KnowledgeError("OBJECT_NOT_AVAILABLE", { details: { entry_id: entryId } });
    return entry;
  }

  function checkSensitivity(entry) {
    if (sensitivityRank(entry.sensitivity) <= 0) return;
    if (sensitivityPolicy === "explicit-sensitive") return;
    throw new KnowledgeError("CAPABILITY_DENIED", {
      details: { entry_id: entry.entry_id, sensitivity: entry.sensitivity },
    });
  }

  function keyFor(run) {
    return run.request_key ?? `projection:${run.revision_id}:${run.format ?? "markdown"}:${run.file_name ?? fileNameFor(run.revision_id, run.format ?? "markdown")}`;
  }

  /**
   * Project one revision to one file, through the file guard.
   *
   * `knownFiles` is what the caller projected before: relative path to the
   * bytes the service wrote. An existing file whose bytes match is already
   * there (`up_to_date`, no write). An existing file with different bytes
   * and no record of a prior projection is someone else's file (`refused`).
   * An existing file that moved since the last projection is a user edit
   * (`conflict`) -- reported, never overwritten, never adopted.
   */
  async function project(run) {
    const format = run.format ?? "markdown";
    if (!PROJECTION_FORMATS.includes(format)) throw new KnowledgeError("INVALID_ARGUMENT");
    const entry = requireEntry(run.entry_id);
    checkSensitivity(entry);
    const plan = planFile({ root, revision_id: run.revision_id, format, file_name: run.file_name ?? null });
    const scopeId = run.scope_id ?? "local";
    const principalId = run.principal_id ?? "local_user";
    const requestKey = keyFor({ ...run, format, file_name: plan.file_name });
    const state = ops.begin({
      scope_id: scopeId,
      principal_id: principalId,
      kind: "projection",
      action: format,
      request_key: requestKey,
      request: { entry_id: run.entry_id, revision_id: run.revision_id, format, file_name: plan.file_name, root },
    });
    if (state.status === "replay" || state.status === "existing") {
      return { replayed: true, result: state.response };
    }
    if (state.status === "in_progress") throw new KnowledgeError("IDEMPOTENCY_IN_PROGRESS");
    const lease = ops.claimLease(state.operation.operation_id);
    try {
      const rendered = renderExport(db, { entry_id: run.entry_id, revision_id: run.revision_id, format });
      if (rendered.content_hash == null) throw new KnowledgeError("OBJECT_NOT_AVAILABLE");
      const bytes = rendered.bytes;
      const nextHash = sha256Hex(bytes);
      const known = run.knownFiles?.[plan.relative_path] ?? null;
      let existing = null;
      try {
        existing = await readFile(plan.absolute_path);
      } catch (err) {
        if (err && (err.code === "ENOENT" || err.code === "NOT_FOUND")) existing = null;
        else throw err;
      }
      const existingHash = existing === null || existing === undefined ? null : sha256Hex(existing);
      let outcome = "write";
      let wrote = false;
      if (existingHash === nextHash) {
        outcome = known ? "up_to_date" : "write";
        if (outcome === "write") {
          await writeFile(plan.absolute_path, bytes);
          wrote = true;
        }
      } else if (existingHash === null) {
        await writeFile(plan.absolute_path, bytes);
        wrote = true;
        outcome = "write";
      } else if (known && existingHash === known.bytes_hash) {
        await writeFile(plan.absolute_path, bytes);
        wrote = true;
        outcome = "write";
      } else if (known) {
        outcome = "conflict";
      } else {
        outcome = "refused";
      }
      if (outcome === "conflict") {
        const result = {
          revision_id: run.revision_id,
          relative_path: plan.relative_path,
          outcome,
          wrote,
          expected_hash: known?.bytes_hash ?? null,
          found_hash: existingHash,
          content_hash: nextHash,
        };
        ops.succeed(state.operation.operation_id, lease.lease_token, { result, effect_state: "applied" });
        return { replayed: false, result };
      }
      if (outcome === "refused") {
        throw new KnowledgeError("INVALID_ARGUMENT", {
          details: { relative_path: plan.relative_path, reason: "unowned_existing_file" },
        });
      }
      let manifest = {
        relative_path: plan.relative_path,
        bytes_hash: nextHash,
        size_bytes: bytes.byteLength,
        media_type: rendered.media_type,
        inline: bytes.byteLength <= 64 * 1024,
      };
      if (!manifest.inline) {
        if (!resources) throw new KnowledgeError("INVALID_ARGUMENT");
        const stored = await resources.registerObject({
          kind: "attachment",
          media_type: rendered.media_type,
          input: bytes,
          sensitivity: entry.sensitivity ?? "normal",
          display_name: plan.file_name,
        });
        manifest = {
          ...manifest,
          resource_id: stored.resource_id,
          object_hash: stored.object_hash,
          size_bytes: stored.size_bytes,
        };
      }
      const result = {
        revision_id: run.revision_id,
        relative_path: plan.relative_path,
        outcome: wrote ? "write" : "up_to_date",
        wrote,
        content_hash: nextHash,
        manifest,
      };
      ops.succeed(state.operation.operation_id, lease.lease_token, { result, effect_state: "applied" });
      return { replayed: false, result };
    } catch (err) {
      if (err instanceof KnowledgeError) {
        try {
          const entry = KNOWLEDGE_ERROR_CATALOG[err.code];
          ops.fail(state.operation.operation_id, lease.lease_token, {
            code: err.code,
            effect_state: "none",
            retryable: entry?.retryable ?? false,
          });
        } catch (ignored) { void ignored; }
        throw err;
      }
      try {
        ops.fail(state.operation.operation_id, lease.lease_token, { code: "UNKNOWN_EXTERNAL_EFFECT", effect_state: "unknown" });
      } catch (ignored) { void ignored; }
      throw new KnowledgeError("UNKNOWN_EXTERNAL_EFFECT", { details: { revision_id: run.revision_id } });
    }
  }

  return Object.freeze({ project, planFile: (args) => planFile({ root, ...args }) });
}
