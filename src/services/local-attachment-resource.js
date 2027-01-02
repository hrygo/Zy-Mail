import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";

import { isAgentHandoffCaller } from "../domain/agent-handoff/cli-command-policy.js";
import { createObjectStore } from "../workspace/object-store.js";
import { createResourceService } from "../knowledge/resources.js";
import { KNOWLEDGE_ERROR_CATALOG } from "../knowledge/errors.js";
import { createOperationIdempotencyAdapter, namespaceForOperation } from "../workspace/operation-idempotency.js";
import { hashCanonical } from "../workspace/canonical.js";
import { IDEMPOTENCY_KEY_PATTERN_SOURCE, isIdempotencyKey } from "../workspace/ids.js";
import { WorkspaceError } from "../workspace/errors.js";
import { sensitivityRank, toPublicSensitivity, toStorageSensitivity } from "../workspace/sensitivity.js";
import {
  hasSymlinkSegmentInsideRoot,
  isPathInsideZymailHome,
  isPathStrictlyInside,
  resolveAgentWorkspaceRoot,
} from "./agent-workspace-path.js";
import { MAX_SEND_ATTACHMENT_BYTES } from "./send-attachments.js";

/**
 * A local import reads a file the caller named explicitly. There is no
 * directory scan and no implicit search path: a path that was not asked for is
 * never opened, so the capability cannot turn into a filesystem crawler.
 */
export const LOCAL_IMPORT_MAX_BYTES = MAX_SEND_ATTACHMENT_BYTES;

const READ_CHUNK_BYTES = 256 * 1024;
const MAX_FILENAME_LENGTH = 255;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f]/gu;
const CONTROL_CHARACTER_TEST_PATTERN = /[\u0000-\u001f\u007f-\u009f]/u;
const FILENAME_CHARACTER_PATTERN = /[\\/:*?"<>|]/gu;

// The declared type only travels as far as the transport hint. An unknown
// extension stays octet-stream instead of guessing a type the bytes may not
// have; the recipient's client is the authority on rendering either way.
const MIME_BY_EXTENSION = new Map(Object.entries({
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".xml": "application/xml",
  ".zip": "application/zip",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}));

const DEFAULT_MEDIA_TYPE = "application/octet-stream";
const SENSITIVITY_CONFLICT = "ATTACHMENT_SENSITIVITY_CONFLICT";

function importError(code, message, status, details, cause, retryable = false) {
  return new WorkspaceError(code, message, {
    status,
    details,
    retryable,
    ...(cause === undefined ? {} : { cause }),
  });
}

function invalidInput(message, details) {
  return importError("ATTACHMENT_IMPORT_INPUT_INVALID", message, 400, details);
}

function sensitivityConflict() {
  const { message, http_status: status } = KNOWLEDGE_ERROR_CATALOG[SENSITIVITY_CONFLICT];
  return importError(SENSITIVITY_CONFLICT, message, status);
}

function effectiveImportSensitivity(resource, requested) {
  if (sensitivityRank(resource.sensitivity) < sensitivityRank(requested)) throw sensitivityConflict();
  return toPublicSensitivity(resource.sensitivity);
}

export function importMediaTypeFor(filename) {
  return MIME_BY_EXTENSION.get(extname(String(filename || "")).toLowerCase()) || DEFAULT_MEDIA_TYPE;
}

/**
 * Reduce an explicit display name to the single path component the transport
 * will upload. A name is data, not a path: separators are replaced rather than
 * honoured, so `../../etc/passwd` can never escape the staging directory.
 */
export function importDisplayName(value, fallback) {
  if (typeof value !== "string") return fallback;
  const last = value.replaceAll("\\", "/").split("/").at(-1) || "";
  let safe = last
    .replace(CONTROL_CHARACTER_PATTERN, "")
    .replace(FILENAME_CHARACTER_PATTERN, "_")
    .trim();
  if (!safe || safe === "." || safe === "..") return fallback;
  safe = Array.from(safe).slice(0, MAX_FILENAME_LENGTH).join("");
  while (safe && Buffer.byteLength(safe, "utf8") > MAX_FILENAME_LENGTH) safe = safe.slice(0, -1);
  return safe || fallback;
}

function isInside(root, target) {
  const from = relative(root, target);
  return from === "" || (!from.startsWith(`..${sep}`) && from !== ".." && !isAbsolute(from));
}

/**
 * Resolve the caller's path and confine it to the roots the deployment
 * authorized. realpath() runs first so a symlink cannot carry the check outside
 * the root and then be opened by its real location.
 *
 * The confinement is on the *outgoing message*, not on the read. A caller that
 * can already run `cat` gains nothing from being stopped here, but a file that
 * leaves as an attachment leaves quietly: an agent reading a file shows up in
 * its own transcript, an agent mailing one does not. Prompt injection from mail
 * content is the threat that does not care whether the caller holds a shell, so
 * the root list is required by default rather than honoured when present.
 */
async function resolveImportPath(rawPath, roots) {
  if (typeof rawPath !== "string" || rawPath.trim() === "") throw invalidInput("An absolute local file path is required", { field: "path" });
  if (CONTROL_CHARACTER_TEST_PATTERN.test(rawPath)) throw invalidInput("The local file path contains control characters", { field: "path" });
  if (!isAbsolute(rawPath)) throw invalidInput("The local file path must be absolute", { field: "path" });
  // realpath() below would happily resolve a symlink to its target, so the
  // final component is checked first: an import names a file, it does not
  // follow a pointer the caller cannot see the end of.
  const link = await lstat(rawPath).catch((error) => {
    if (error?.code === "ENOENT") throw importError("ATTACHMENT_IMPORT_FILE_NOT_FOUND", "The local file is not available", 404, undefined, error);
    throw importError("ATTACHMENT_IMPORT_PATH_UNREADABLE", "The local file path could not be resolved", 400, undefined, error);
  });
  if (link.isSymbolicLink()) throw importError("ATTACHMENT_IMPORT_SYMLINK_REFUSED", "The local file path is a symbolic link", 400, { field: "path" });
  const canonical = await realpath(rawPath).catch((error) => {
    if (error?.code === "ENOENT") throw importError("ATTACHMENT_IMPORT_FILE_NOT_FOUND", "The local file is not available", 404, undefined, error);
    throw importError("ATTACHMENT_IMPORT_PATH_UNREADABLE", "The local file path could not be resolved", 400, undefined, error);
  });
  if (roots.length > 0) {
    // The roots go through realpath too: /var and /private/var are the same
    // directory on macOS, and comparing a canonical file against an unresolved
    // root would reject every legitimate file.
    const authorized = await Promise.all(roots.map(async (root) => {
      try {
        return await realpath(root);
      } catch {
        return root;
      }
    }));
    if (!authorized.some((root) => isInside(root, canonical))) {
      throw importError("IMPORT_SCOPE_REQUIRED", "The local file is outside the authorized import roots", 403, { authorized_root_count: roots.length });
    }
  }
  return canonical;
}

function normalizedRoots(allowedRoots, { required }) {
  if (allowedRoots !== undefined && allowedRoots !== null && !Array.isArray(allowedRoots)) {
    throw invalidInput("Authorized import roots are invalid", { field: "import_roots" });
  }
  // An absent list and an empty one mean the same thing here, so they take the
  // same branch. Returning early for the absent case is what made the required
  // check unreachable for exactly the caller it exists to catch: the one that
  // named no roots at all.
  const roots = (Array.isArray(allowedRoots) ? allowedRoots : [])
    .filter((value) => typeof value === "string" && value.trim() !== "")
    .map((value) => resolve(value));
  if (required && roots.length === 0) {
    throw importError(
      "IMPORT_SCOPE_REQUIRED",
      "No authorized import root is configured, so no local file can be imported. "
      + "Set attachments.import_roots in config.toml, or opt out explicitly where "
      + "unrestricted local reads are already accepted.",
      403,
      { authorized_root_count: 0 },
    );
  }
  return roots;
}

/**
 * Read through an open handle so the bytes hashed and stored are the bytes the
 * descriptor pointed at. O_NOFOLLOW refuses a symlink at the final component,
 * and the fstat that follows confirms a regular file before a single byte is
 * consumed.
 */
async function readBoundedFile(canonicalPath, maxBytes) {
  let handle;
  try {
    handle = await open(canonicalPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (error?.code === "ELOOP") throw importError("ATTACHMENT_IMPORT_SYMLINK_REFUSED", "The local file path is a symbolic link", 400, undefined, error);
    if (error?.code === "ENOENT") throw importError("ATTACHMENT_IMPORT_FILE_NOT_FOUND", "The local file is not available", 404, undefined, error);
    throw importError("ATTACHMENT_IMPORT_PATH_UNREADABLE", "The local file could not be opened", 400, undefined, error);
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw invalidInput("The local path is not a regular file", { field: "path" });
    if (stats.size > maxBytes) {
      throw importError("ATTACHMENT_IMPORT_TOO_LARGE", "The local file exceeds the import size limit", 413, { max_bytes: maxBytes });
    }
    const chunks = [];
    let total = 0;
    const stream = handle.createReadStream({ autoClose: false, highWaterMark: READ_CHUNK_BYTES });
    for await (const chunk of stream) {
      total += chunk.length;
      // The pre-read stat is a hint, not the limit: a file that grows while it
      // is being read must still stop at the same bound.
      if (total > maxBytes) {
        stream.destroy();
        throw importError("ATTACHMENT_IMPORT_TOO_LARGE", "The local file exceeds the import size limit", 413, { max_bytes: maxBytes });
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close().catch(() => {});
  }
}

function assertRequest(requestId) {
  if (!isIdempotencyKey(requestId, "req")) {
    throw invalidInput(
      `An idempotent import needs a request_id matching ${IDEMPOTENCY_KEY_PATTERN_SOURCE} — `
      + '"req_" followed by 8 to 128 letters, digits, hyphens or underscores.',
      { field: "request_id" },
    );
  }
  return requestId;
}

function assertActor(actor) {
  if (typeof actor !== "string" || actor.trim() === "") {
    throw invalidInput("An actor is required for import provenance", { field: "actor" });
  }
  return actor.trim();
}

// A preparation binds its input before using this lookup. Its derived child
// key names the exact path it requested, so a completed child can be reused
// after the source disappears. Standalone imports still bind by file bytes.
export function readPreparedAttachmentImport({
  db, requestId, actor, sensitivity = "normal", preparationHash, allowHistorical = false,
}) {
  const { kind, action } = namespaceForOperation("attachment_import");
  const row = db.prepare(`SELECT status, response_json, error_code FROM workspace_operations
    WHERE scope_id = 'local' AND principal_id = 'local_user'
      AND kind = ? AND action = ? AND request_key = ?`).get(kind, action, assertRequest(requestId));
  if (!row) return null;
  if (row.error_code === SENSITIVITY_CONFLICT) throw sensitivityConflict();
  if (row.status !== "succeeded") return null;

  const response = row.response_json ? JSON.parse(row.response_json) : null;
  if (!response?.resource_id) {
    throw importError("IDEMPOTENCY_STATE_CONFLICT", "No completed attachment import receipt is available for this request", 409);
  }
  if (!response.preparation_hash && !allowHistorical) return null;
  if ((response.preparation_hash && response.preparation_hash !== preparationHash) || response.actor !== assertActor(actor)) {
    throw importError("IDEMPOTENCY_CONFLICT", "Attachment import belongs to a different preparation or actor", 409);
  }
  const resource = db.prepare("SELECT sensitivity FROM workspace_resources WHERE resource_id = ?").get(response.resource_id);
  if (!resource) throw importError("RESOURCE_NOT_FOUND", "The imported attachment resource is no longer available", 404);
  const { preparation_hash: _binding, ...receipt } = response;
  return { ...receipt, sensitivity: effectiveImportSensitivity(resource, toStorageSensitivity(sensitivity)), replayed: true };
}

/**
 * Import one explicitly named local file as a managed workspace resource so it
 * can be attached to a draft through the same `rs_` reference a registered
 * mail attachment uses.
 *
 * The object store write happens before the database transaction: it touches
 * the filesystem only, and a crash between the two leaves an unreferenced
 * object rather than a resource row pointing at bytes that were never stored.
 */
export async function importLocalAttachment({
  db,
  path,
  filename,
  sensitivity = "normal",
  actor,
  requestId,
  objectStore = createObjectStore(),
  clock = () => Date.now(),
  maxBytes = LOCAL_IMPORT_MAX_BYTES,
  importRoots,
  requireImportRoots = true,
  preparationHash = null,
} = {}) {
  if (!db || typeof db.prepare !== "function") {
    throw importError("ATTACHMENT_IMPORT_DB_REQUIRED", "A database handle is required", 500);
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw invalidInput("The import size limit is invalid", { field: "max_bytes" });
  }
  const operationId = assertRequest(requestId);
  const createdBy = assertActor(actor);
  const storageSensitivity = toStorageSensitivity(sensitivity);
  const agentHandoff = isAgentHandoffCaller();
  let agentWorkspaceRoot = null;
  let roots;
  if (agentHandoff) {
    agentWorkspaceRoot = resolveAgentWorkspaceRoot();
    if (!agentWorkspaceRoot) {
      throw importError(
        "IMPORT_SCOPE_REQUIRED",
        "Agent workspace root could not be verified, so no local file can be imported.",
        403,
        { authorized_root_count: 0 },
      );
    }
    roots = [agentWorkspaceRoot];
  } else {
    roots = normalizedRoots(importRoots, { required: requireImportRoots });
  }
  const canonicalPath = await resolveImportPath(path, roots);
  if (agentHandoff) {
    if (!isPathStrictlyInside(canonicalPath, agentWorkspaceRoot)) {
      throw importError("IMPORT_SCOPE_REQUIRED", "The local file is outside the authorized agent workspace", 403, { authorized_root_count: 1 });
    }
    if (isPathInsideZymailHome(canonicalPath)) {
      throw importError("IMPORT_SCOPE_REQUIRED", "The local file inside ZYMAIL_HOME is forbidden", 403, { authorized_root_count: 1 });
    }
    if (hasSymlinkSegmentInsideRoot(agentWorkspaceRoot, path)) {
      throw importError("ATTACHMENT_IMPORT_SYMLINK_REFUSED", "The local file path traverses a symbolic link", 400, { field: "path" });
    }
    let resolvedReal;
    try {
      resolvedReal = await realpath(resolve(path));
    } catch {
      throw importError("ATTACHMENT_IMPORT_SYMLINK_REFUSED", "The local file path could not be verified", 400, { field: "path" });
    }
    if (resolvedReal !== canonicalPath) {
      throw importError("ATTACHMENT_IMPORT_SYMLINK_REFUSED", "The local file path traverses a symbolic link", 400, { field: "path" });
    }
  }
  const displayName = importDisplayName(filename, basename(canonicalPath));
  const mediaType = importMediaTypeFor(displayName);

  const bytes = await readBoundedFile(canonicalPath, maxBytes);
  const stored = await objectStore.put(bytes);
  const requestHash = hashCanonical("local-attachment-import", 1, {
    object_hash: stored.object_hash,
    filename: displayName,
    media_type: mediaType,
    sensitivity,
    actor: createdBy,
  });

  const idempotency = createOperationIdempotencyAdapter({ db, clock });
  const resources = createResourceService({ db, objects: objectStore, root: null });
  const state = idempotency.begin({ operationId, operation: "attachment_import", requestHash });
  if (state.status === "replay") {
    if (state.error_code === SENSITIVITY_CONFLICT) throw sensitivityConflict();
    if (!state.response?.resource_id) {
      throw importError("IDEMPOTENCY_STATE_CONFLICT", "No completed attachment import receipt is available for this request", 409);
    }
    // Older receipts could record the requested level for a reused resource.
    const resource = resources.get(state.response.resource_id);
    if (!resource) throw importError("RESOURCE_NOT_FOUND", "The imported attachment resource is no longer available", 404);
    const { preparation_hash: _binding, ...receipt } = state.response;
    return { ...receipt, sensitivity: effectiveImportSensitivity(resource, storageSensitivity), replayed: true };
  }
  if (state.status === "in_progress") {
    throw importError("ATTACHMENT_IMPORT_IN_PROGRESS", "An identical import is already in progress", 409, { request_id: operationId }, undefined, true);
  }

  try {
    let response;
    db.transaction(() => {
      const now = new Date(typeof clock === "function" ? clock() : Date.now()).toISOString();
      // The bytes are already stored, so this commits only the row -- which is
      // what lets the import stay inside one transaction with the display-name
      // decision below. A rollback undoes the registration too, rather than
      // leaving a resource nothing points at.
      const { resource_id: resourceId, created, resource } = resources.registerStoredObject({
        kind: "attachment",
        media_type: mediaType,
        stored,
        sensitivity: storageSensitivity,
        display_name: displayName,
      });
      const effectiveSensitivity = effectiveImportSensitivity(resource, storageSensitivity);
      // A resource is content addressed, so the same bytes imported a second
      // time land on the same resource. Overwriting its display name would
      // silently rename the first import everywhere, so a different name for
      // identical content is reported instead of being merged.
      if (resource.display_name && resource.display_name !== displayName) {
        throw importError(
          "ATTACHMENT_NAME_CONFLICT",
          "These exact bytes are already imported under a different name",
          409,
          { resource_id: resourceId, existing_filename: resource.display_name },
        );
      }
      if (!resource.display_name) {
        resources.updateMutable(resourceId, { display_name: displayName });
      }
      response = {
        resource_id: resourceId,
        filename: displayName,
        media_type: mediaType,
        size: stored.size,
        content_hash: stored.object_hash,
        sensitivity: effectiveSensitivity,
        actor: createdBy,
        request_id: operationId,
        imported_at: now,
        resource_status: created ? "created" : "reused",
        // Whether this import was confined to a configured directory. An empty
        // list means it was not, and that used to be indistinguishable from a
        // file that happened to sit inside a root. The caller — an agent
        // choosing the path — is the only one who can act on it, so the fact
        // travels with the receipt rather than staying in the config.
        import_root_scoped: roots.length > 0,
      };
      idempotency.complete(operationId, {
        response: preparationHash ? { ...response, preparation_hash: preparationHash } : response,
        resultId: resourceId,
        resultType: "workspace_resource",
      });
    })();
    return response;
  } catch (error) {
    idempotency.tombstone(operationId, { errorCode: error?.code === SENSITIVITY_CONFLICT ? SENSITIVITY_CONFLICT : undefined });
    throw error;
  }
}
