import { createHash } from "node:crypto";
import { createWriteStream, existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";

import { WorkspaceError } from "../../domain/errors.js";

/**
 * Draft attachment staging adapter (infrastructure layer).
 *
 * Streams managed attachment bytes from the object store into a private,
 * per-send staging directory and cleans that directory up. Filesystem/stream
 * work belongs here; the legacy `src/services/mail-draft-attachments.js`
 * facade injects the attachment-content-store collaborators.
 */

const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;
const STAGE_DIRECTORY_PREFIX = "mail-draft-attachments-";
const STAGE_MARKER_FILENAME = ".zy-mail-managed-stage";
const STAGE_MARKER_CONTENT = "zy-mail-managed-attachment-stage-v1\n";
const HASH_PATTERN = /^sha256:[a-f0-9]{64}$/u;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f]/gu;
const FILENAME_CHARACTER_PATTERN = /[\\/:*?"<>|]/gu;
const MAX_FILENAME_LENGTH = 255;

function attachmentError(code, message, status, details, cause, retryable = false) {
  return new WorkspaceError(code, message, {
    status,
    details,
    cause,
    retryable,
  });
}

function inputError(message = "Managed draft attachment input is invalid", details) {
  return attachmentError("DRAFT_ATTACHMENT_INPUT_INVALID", message, 400, details);
}

function contextFor(index, resourceId) {
  return { index, resource_id: resourceId };
}

function normalizedFilename(value, index) {
  const fallback = `attachment-${index + 1}`;
  if (typeof value !== "string") return fallback;
  const basename = value.replaceAll("\\", "/").split("/").at(-1) || "";
  let safe = basename
    .replace(CONTROL_CHARACTER_PATTERN, "_")
    .replace(FILENAME_CHARACTER_PATTERN, "_")
    .trim();
  if (!safe || safe === "." || safe === "..") return fallback;
  safe = Array.from(safe).slice(0, MAX_FILENAME_LENGTH).join("");
  while (safe && Buffer.byteLength(safe, "utf8") > MAX_FILENAME_LENGTH) safe = safe.slice(0, -1);
  return safe || fallback;
}

function normalizeDescriptor(value, index) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw inputError(undefined, { index });
  const resourceId = value.resource_id;
  const size = value.size;
  const contentHash = value.content_hash;
  if (typeof resourceId !== "string" || resourceId.trim() === "" || /[\u0000-\u001f\u007f-\u009f]/u.test(resourceId)) {
    throw inputError(undefined, contextFor(index, resourceId));
  }
  if (!Number.isSafeInteger(size) || size < 0) throw inputError(undefined, contextFor(index, resourceId));
  if (typeof contentHash !== "string" || !HASH_PATTERN.test(contentHash)) {
    throw inputError(undefined, contextFor(index, resourceId));
  }
  if (value.media_type !== undefined && (typeof value.media_type !== "string" || /[\r\n\u0000-\u001f\u007f-\u009f]/u.test(value.media_type))) {
    throw inputError(undefined, contextFor(index, resourceId));
  }
  return {
    resource_id: resourceId,
    filename: normalizedFilename(value.filename, index),
    size,
    content_hash: contentHash,
    media_type: typeof value.media_type === "string" && value.media_type.trim()
      ? value.media_type.trim()
      : null,
  };
}

function assertDependencies({ db, objectStore }) {
  if (!db || typeof db.prepare !== "function" || !objectStore || typeof objectStore.open !== "function") {
    throw attachmentError("DRAFT_ATTACHMENT_STORAGE_UNAVAILABLE", "Managed attachment storage is unavailable", 503, undefined, undefined, true);
  }
}

function assertMaxBytes(maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw inputError("Managed draft attachment maxBytes is invalid");
  }
}

function normalizedStageRoot(stagingRoot) {
  if (typeof stagingRoot !== "string" || stagingRoot.trim() === "") {
    throw inputError("Managed draft attachment staging root is invalid");
  }
  return resolve(stagingRoot);
}

function managedStageDirectory(stageDir, stagingRoot) {
  if (typeof stageDir !== "string" || stageDir.trim() === "") return null;
  const root = normalizedStageRoot(stagingRoot);
  const candidate = resolve(stageDir);
  if (dirname(candidate) !== root || !basename(candidate).startsWith(STAGE_DIRECTORY_PREFIX)) {
    throw attachmentError("DRAFT_ATTACHMENT_STAGE_INVALID", "Managed attachment stage is invalid", 400);
  }
  if (!existsSync(candidate)) return null;
  let stats;
  let marker;
  try {
    stats = lstatSync(candidate);
    marker = readFileSync(join(candidate, STAGE_MARKER_FILENAME), "utf8");
  } catch (error) {
    throw attachmentError("DRAFT_ATTACHMENT_STAGE_INVALID", "Managed attachment stage is invalid", 400, undefined, error);
  }
  if (!stats.isDirectory() || stats.isSymbolicLink() || marker !== STAGE_MARKER_CONTENT) {
    throw attachmentError("DRAFT_ATTACHMENT_STAGE_INVALID", "Managed attachment stage is invalid", 400);
  }
  return candidate;
}

/**
 * The resource behind one approved attachment, or the reason it cannot be sent.
 *
 * This used to hand-roll its own SELECT and test the V1 column names. On the V2
 * table `storage_class` no longer had the value `'managed_object'`, so the guard
 * matched nothing and every attachment came back "unavailable" -- which reads
 * as "this draft cannot be sent" rather than as "this code is looking at the
 * wrong schema". The comparison now lives in one place.
 */
function rowForResource(resources, descriptor, index, { resolveManagedResource, RESOURCE_BLOCK_REASONS }) {
  let resolved;
  try {
    resolved = resolveManagedResource(resources, descriptor.resource_id);
  } catch (error) {
    throw attachmentError(
      "DRAFT_ATTACHMENT_RESOURCE_LOOKUP_FAILED",
      "Managed attachment resource lookup failed",
      500,
      contextFor(index, descriptor.resource_id),
      error,
    );
  }
  if (!resolved.ok) {
    // A missing reference and an unusable one are different facts: one says the
    // draft points at nothing, the other says there is something there that
    // cannot leave this machine.
    if (resolved.reason === RESOURCE_BLOCK_REASONS.not_found) {
      throw attachmentError(
        "DRAFT_ATTACHMENT_NOT_FOUND",
        "Draft attachment resource is not available",
        404,
        contextFor(index, descriptor.resource_id),
      );
    }
    throw attachmentError(
      "DRAFT_ATTACHMENT_UNAVAILABLE",
      "Draft attachment resource is not available",
      409,
      // The next action travels with the refusal, because a caller that only
      // learns "unavailable" cannot tell a quarantine from a missing import.
      { ...contextFor(index, descriptor.resource_id), next_action: resolved.next_action, reason: resolved.reason },
    );
  }
  if (
    typeof resolved.object_hash !== "string"
    || !HASH_PATTERN.test(resolved.object_hash)
    || !Number.isSafeInteger(Number(resolved.size_bytes))
    || Number(resolved.size_bytes) < 0
  ) {
    throw attachmentError(
      "DRAFT_ATTACHMENT_UNAVAILABLE",
      "Draft attachment resource is not available",
      409,
      contextFor(index, descriptor.resource_id),
    );
  }
  // The approved revision pinned a hash and a size. If the resource has moved
  // since, the bytes that would be sent are not the bytes that were approved,
  // and no caller has a way to notice except this comparison.
  if (
    resolved.object_hash !== descriptor.content_hash
    || Number(resolved.size_bytes) !== descriptor.size
  ) {
    throw attachmentError(
      "DRAFT_ATTACHMENT_SNAPSHOT_MISMATCH",
      "Draft attachment resource no longer matches its immutable revision",
      409,
      contextFor(index, descriptor.resource_id),
    );
  }
  return { object_hash: resolved.object_hash, size: resolved.size_bytes, display_name: resolved.display_name };
}

function tooLargeError(index, resourceId, maxBytes) {
  return attachmentError(
    "DRAFT_ATTACHMENT_TOO_LARGE",
    "Draft attachment exceeds the permitted size",
    413,
    { ...contextFor(index, resourceId), max_bytes: maxBytes },
  );
}

function streamFailureError(index, resourceId, cause) {
  return attachmentError(
    "DRAFT_ATTACHMENT_STREAM_FAILED",
    "Managed attachment stream failed",
    503,
    contextFor(index, resourceId),
    cause,
    true,
  );
}

function corruptedError(index, resourceId, cause) {
  return attachmentError(
    "DRAFT_ATTACHMENT_CONTENT_CORRUPTED",
    "Managed attachment content failed verification",
    422,
    contextFor(index, resourceId),
    cause,
  );
}

function normalizedObjectError(error, index, resourceId) {
  if (error instanceof WorkspaceError) {
    if ([
      "DRAFT_ATTACHMENT_TOO_LARGE",
      "DRAFT_ATTACHMENT_CONTENT_CORRUPTED",
      "DRAFT_ATTACHMENT_STREAM_FAILED",
    ].includes(error.code)) return error;
    if (error.code === "OBJECT_NOT_FOUND") {
      return attachmentError(
        "DRAFT_ATTACHMENT_UNAVAILABLE",
        "Draft attachment resource is not available",
        409,
        contextFor(index, resourceId),
        error,
      );
    }
    if (["OBJECT_CORRUPTED", "OBJECT_HASH_MISMATCH"].includes(error.code)) {
      return corruptedError(index, resourceId, error);
    }
  }
  return streamFailureError(index, resourceId, error);
}

function copyTransform({ index, resourceId, maxBytes, digest, state }) {
  return new Transform({
    transform(chunk, encoding, callback) {
      try {
        const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
        if (state.bytes + value.length > maxBytes) {
          callback(tooLargeError(index, resourceId, maxBytes));
          return;
        }
        state.bytes += value.length;
        digest.update(value);
        callback(null, value);
      } catch (error) {
        callback(streamFailureError(index, resourceId, error));
      }
    },
  });
}

async function materializeOne({ descriptor, index, row, stageDir, maxBytes, objectStore }) {
  if (descriptor.size > maxBytes || Number(row.size) > maxBytes) {
    throw tooLargeError(index, descriptor.resource_id, maxBytes);
  }

  let opened;
  try {
    opened = await objectStore.open(descriptor.content_hash);
  } catch (error) {
    throw normalizedObjectError(error, index, descriptor.resource_id);
  }
  if (!opened || !opened.stream) throw streamFailureError(index, descriptor.resource_id);

  const slot = join(stageDir, String(index));
  const temporaryPath = join(slot, ".attachment.tmp");
  const stagedPath = join(slot, descriptor.filename);
  await mkdir(slot, { recursive: false, mode: 0o700 });

  const digest = createHash("sha256");
  const state = { bytes: 0 };
  try {
    await pipeline(
      opened.stream,
      copyTransform({
        index,
        resourceId: descriptor.resource_id,
        maxBytes,
        digest,
        state,
      }),
      createWriteStream(temporaryPath, { flags: "wx", mode: 0o600 }),
    );
    const actualHash = `sha256:${digest.digest("hex")}`;
    if (actualHash !== descriptor.content_hash || state.bytes !== descriptor.size) {
      throw corruptedError(index, descriptor.resource_id);
    }
    await rename(temporaryPath, stagedPath);
    return {
      path: resolve(stagedPath),
      bytes: state.bytes,
    };
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => {});
    throw normalizedObjectError(error, index, descriptor.resource_id);
  }
}

/**
 * Copy the exact bytes referenced by an immutable managed draft revision into
 * a private, per-send staging directory. The helper has no database write path.
 */
export async function stageDraftAttachments({
  db,
  attachments,
  objectStore,
  stagingRoot,
  maxBytes = DEFAULT_MAX_BYTES,
  resolveManagedResource,
  resourceReaderFor,
  RESOURCE_BLOCK_REASONS,
} = {}) {
  assertMaxBytes(maxBytes);
  if (!Array.isArray(attachments)) throw inputError("Managed draft attachments must be an array");
  if (attachments.length === 0) return { stageDir: null, attachments: [], manifest: [] };
  assertDependencies({ db, objectStore });
  const descriptors = [];
  for (let index = 0; index < attachments.length; index += 1) {
    if (!Object.hasOwn(attachments, index)) throw inputError(undefined, { index });
    descriptors.push(normalizeDescriptor(attachments[index], index));
  }
  let stageDir;
  let root;
  try {
    root = normalizedStageRoot(stagingRoot);
    await mkdir(root, { recursive: true, mode: 0o700 });
    stageDir = await mkdtemp(join(root, STAGE_DIRECTORY_PREFIX));
    await chmod(stageDir, 0o700);
    await writeFile(join(stageDir, STAGE_MARKER_FILENAME), STAGE_MARKER_CONTENT, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if (stageDir) await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw attachmentError("DRAFT_ATTACHMENT_STAGE_FAILED", "Managed attachment staging failed", 500, undefined, error);
  }

  const stagedAttachments = [];
  const manifest = [];
  try {
    for (let index = 0; index < descriptors.length; index += 1) {
      const descriptorValue = descriptors[index];
      const resource = rowForResource(resourceReaderFor(db, objectStore), descriptorValue, index, { resolveManagedResource, RESOURCE_BLOCK_REASONS });
      const staged = await materializeOne({
        descriptor: descriptorValue,
        index,
        row: resource,
        stageDir,
        maxBytes,
        objectStore,
      });
      stagedAttachments.push({
        path: staged.path,
        filename: descriptorValue.filename,
        mediaType: descriptorValue.media_type,
      });
      manifest.push({
        index,
        resource_id: descriptorValue.resource_id,
        filename: descriptorValue.filename,
        content_hash: descriptorValue.content_hash,
        bytes: staged.bytes,
        path: staged.path,
      });
    }
    return { stageDir: resolve(stageDir), attachments: stagedAttachments, manifest };
  } catch (error) {
    try {
      cleanupDraftAttachmentStage(stageDir, { stagingRoot: root });
    } catch {
      // Preserve the stable primary error if best-effort cleanup is denied.
    }
    throw error instanceof WorkspaceError
      ? error
      : attachmentError("DRAFT_ATTACHMENT_STAGE_FAILED", "Managed attachment staging failed", 500, undefined, error);
  }
}

export function cleanupDraftAttachmentStage(stageDir, { stagingRoot } = {}) {
  const managedStageDir = managedStageDirectory(stageDir, stagingRoot);
  if (managedStageDir === null) return;
  rmSync(managedStageDir, { recursive: true, force: true });
}
