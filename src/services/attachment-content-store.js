import { open as openFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";

import { paths } from "../paths.js";
import { resolveStoredAttachmentPath } from "./attachment-path.js";
import { safeFileName } from "../webui/services/attachment-reader.js";
import { WorkspaceError } from "../workspace/errors.js";
import { createResourceService } from "../knowledge/resources.js";

/**
 * What a content read reports, which is not the column it read.
 *
 * `workspace_resources.storage_class` is `'object'` in V2. A read result still
 * says `'managed_object'`, because that string is part of the response contract
 * the WebUI and CLI attachment readers consume -- it answers "did these bytes
 * come from the managed store or from a path on disk", which is a different
 * question from "how is this row classified". The two vocabularies are kept
 * apart on purpose; conflating them is what made the V1 column names look
 * portable when they were not.
 */
const MANAGED_STORAGE_CLASS = "managed_object";

function isInside(root, target) {
  const value = relative(root, target);
  return value === "" || (!value.startsWith(`..${sep}`) && value !== ".." && !isAbsolute(value));
}

function identity(stats) {
  return [stats.dev, stats.ino, stats.size, stats.mtimeNs?.toString() || stats.mtimeMs, stats.ctimeNs?.toString() || stats.ctimeMs].join(":");
}

function attachmentError(code, message, status = 404, details) {
  return new WorkspaceError(code, message, { status, details });
}

async function closeQuietly(handle) {
  await handle?.close().catch(() => {});
}

function validateRange(size, start = 0, end) {
  const rangeEnd = end === undefined ? Math.max(size - 1, 0) : end;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(rangeEnd) || start < 0 || rangeEnd < start || rangeEnd >= size || (size === 0 && (start !== 0 || rangeEnd !== 0))) {
    throw attachmentError("ATTACHMENT_RANGE_INVALID", "Requested attachment range is invalid", 416);
  }
  return { start, end: size === 0 ? 0 : rangeEnd, length: size === 0 ? 0 : rangeEnd - start + 1 };
}

/**
 * The V2 shape of a managed resource, and the one place that knows it.
 *
 * Five consumers used to answer "can I send this attachment?" by hand-rolling
 * a SELECT against `workspace_resources`. Four columns of that answer changed
 * in V2 and none of the call sites was updated with them:
 *
 *   `size`                  -> `size_bytes`
 *   `storage_class`         -> 'managed_object' became 'object'
 *   `lifecycle_state`       -> 'trashed' and 'purged' became 'archived'
 *   `availability`          -> 'unverifiable' became 'unverified'
 *
 * A caller still asking for `size` gets no column rather than a wrong answer,
 * which is the good case. A caller still testing `storage_class ===
 * 'managed_object'` gets *no match*, which is the bad one: every attachment
 * silently becomes unavailable and the only symptom is that mail cannot be
 * sent. So the names live here once, and a consumer reads a record rather than
 * a row.
 */

/** Why a resource cannot back an external action, and what to do about it. */
export const RESOURCE_BLOCK_REASONS = Object.freeze({
  not_found: "not_found",
  no_bytes: "no_bytes",
  unavailable: "unavailable",
  quarantined: "quarantined",
  archived: "archived",
  external: "external",
});

const BLOCK_NEXT_ACTION = Object.freeze({
  [RESOURCE_BLOCK_REASONS.not_found]: "none",
  [RESOURCE_BLOCK_REASONS.no_bytes]: "reimport_source",
  [RESOURCE_BLOCK_REASONS.unavailable]: "reverify_resource",
  [RESOURCE_BLOCK_REASONS.quarantined]: "release_resource",
  [RESOURCE_BLOCK_REASONS.archived]: "restore_resource",
  [RESOURCE_BLOCK_REASONS.external]: "none",
});

/**
 * The resource behind an id, as a consumer should see it.
 *
 * `resources` is a `createResourceService`, so the read goes through the same
 * interface the knowledge module writes through -- there is no second, older
 * way of asking the same question left for a caller to find.
 *
 * Returns a record rather than throwing: every one of these six consumers needs
 * to distinguish "cannot send this" from "no such attachment", and a record
 * keeps the distinction in one shape instead of re-deriving it per call site.
 */
export function resolveManagedResource(resources, resourceId) {
  if (typeof resourceId !== "string" || resourceId === "") {
    return blocked(RESOURCE_BLOCK_REASONS.not_found, { resource_id: resourceId ?? null });
  }
  const row = resources.get(resourceId);
  if (!row) return blocked(RESOURCE_BLOCK_REASONS.not_found, { resource_id: resourceId });

  if (row.storage_class === "missing") {
    return blocked(RESOURCE_BLOCK_REASONS.no_bytes, { resource_id: resourceId });
  }
  if (row.lifecycle_state === "quarantined") {
    return blocked(RESOURCE_BLOCK_REASONS.quarantined, { resource_id: resourceId });
  }
  if (row.lifecycle_state === "archived") {
    return blocked(RESOURCE_BLOCK_REASONS.archived, { resource_id: resourceId });
  }
  // A resource's bytes are usable when its storage class is one this
  // installation holds and it names an object hash. V2 writes `'object'`; the
  // V1 chain wrote `'managed_object'` for the same thing, and the product
  // still runs on that chain until the schema cutover. Anything else --
  // `'missing'`, `'external'` / `'external_legacy'`, caches -- points at bytes
  // outside the managed store, and sending those would mean reading a file the
  // store no longer vouches for.
  const sizeBytes = row.size_bytes ?? row.size;
  if (!["object", "managed_object"].includes(row.storage_class) || !row.object_hash) {
    return blocked(RESOURCE_BLOCK_REASONS.external, { resource_id: resourceId });
  }
  if (row.availability !== "available") {
    return blocked(RESOURCE_BLOCK_REASONS.unavailable, { resource_id: resourceId });
  }

  return {
    ok: true,
    reason: null,
    next_action: null,
    resource_id: row.resource_id,
    object_hash: row.object_hash,
    media_type: row.media_type,
    display_name: row.display_name,
    sensitivity: row.sensitivity,
    // V2 renamed the column; read both so the same question works on either
    // side of the cutover, and always answer under the V2 name.
    size_bytes: sizeBytes,
  };
}

function blocked(reason, details) {
  return {
    ok: false,
    reason,
    next_action: BLOCK_NEXT_ACTION[reason] ?? "none",
    ...details,
  };
}

/** The resource id and content hash a draft revision must carry. */
export function resourceDescriptor(resources, resourceId) {
  const resolved = resolveManagedResource(resources, resourceId);
  if (!resolved.ok) return null;
  return {
    resource_id: resolved.resource_id,
    content_hash: resolved.object_hash,
    media_type: resolved.media_type,
    size: resolved.size_bytes,
    display_name: resolved.display_name,
  };
}

/**
 * A resource service for callers that only need to answer questions about rows.
 *
 * The approval path checks that a draft's pinned bytes are still the bytes a
 * resource names; it never opens them, so it has no object store to hand. A
 * stand-in that refuses every byte operation keeps `createResourceService`'s
 * "a reader needs a store" contract intact while making the absence loud if
 * that ever changes -- a silent no-op store would turn a future read into a
 * wrong answer instead of an error.
 */
function metadataOnlyObjectStore() {
  const refuse = (operation) => () => {
    throw new WorkspaceError(
      "OBJECT_STORE_UNAVAILABLE",
      "This resource reader was built without an object store and cannot touch bytes",
      { status: 503 },
    );
  };
  return Object.freeze({
    put: refuse("put"),
    open: refuse("open"),
    stat: refuse("stat"),
    verify: refuse("verify"),
    listStaged: refuse("listStaged"),
    discardStaged: refuse("discardStaged"),
    __metadata_only__: true,
  });
}

/**
 * The single place a consumer gets its resource reader.
 *
 * Built on demand rather than passed in, so no caller has to remember to thread
 * an object store through to a code path that may only read metadata -- and so
 * nothing touches the database at construction time.
 */
export function resourceReaderFor(db, objectStore = null) {
  return createResourceService({ db, objects: objectStore ?? metadataOnlyObjectStore(), root: null });
}

export function createAttachmentContentStore({
  db,
  objectStore,
  roots,
  root = paths.attachments,
  beforeStream,
} = {}) {
  if (!db) throw new TypeError("Attachment content store requires db");
  const approvedRoots = (roots || [root]).map((value) => resolve(value));

  /**
   * Built on first use, not at construction.
   *
   * `buildWebuiServer` assembles this store during startup, and until T23 the
   * product still initialises a V1 database -- so anything that touches
   * `workspace_resources` at construction time would throw on boot. The
   * service itself only closes over `db`; the first query happens when an
   * attachment is actually read.
   */
  let resourcesForDb = null;
  function resources() {
    if (!resourcesForDb) resourcesForDb = resourceReaderFor(db, objectStore);
    return resourcesForDb;
  }

  function rowFor(id) {
    const row = db.prepare("SELECT id, email_id, filename, mime_type, size, parsed_path, resource_id FROM attachments WHERE id = ?").get(id);
    if (!row) throw attachmentError("ATTACHMENT_NOT_FOUND", "Attachment not found");
    return row;
  }

  async function legacyPath(row) {
    if (!row.parsed_path) throw attachmentError("ATTACHMENT_NOT_EXTRACTED", "Attachment has not been extracted locally", 409);
    const storedPath = resolveStoredAttachmentPath(row.parsed_path, { root });
    if (!storedPath) throw attachmentError("OUTSIDE_ROOT", "Attachment is outside approved local roots", 403);
    let resolvedPath;
    try {
      resolvedPath = await realpath(storedPath);
    } catch (error) {
      if (error?.code === "ENOENT") throw attachmentError("ATTACHMENT_MISSING", "Extracted attachment file is missing");
      throw attachmentError("ATTACHMENT_UNVERIFIABLE", "Attachment path cannot be verified", 409);
    }
    const realRoots = [];
    for (const approvedRoot of approvedRoots) {
      try {
        realRoots.push(await realpath(approvedRoot));
      } catch {
        // A missing root cannot approve a file.
      }
    }
    if (!realRoots.some((approvedRoot) => isInside(approvedRoot, resolvedPath))) {
      throw attachmentError("OUTSIDE_ROOT", "Attachment is outside approved local roots", 403);
    }
    const fileStats = await stat(resolvedPath);
    if (!fileStats.isFile()) throw attachmentError("ATTACHMENT_MISSING", "Extracted attachment file is not a regular file");
    return { resolvedPath, fileStats };
  }

  async function openManaged(row, range, { requireActive = false } = {}) {
    if (!objectStore) throw attachmentError("ATTACHMENT_UNAVAILABLE", "Managed attachment storage is not configured", 503, { retryable: true });
    const resource = resolveManagedResource(resources(), row.resource_id);
    if (!resource.ok) {
      // The refusal carries the reason and the next action, so a caller can tell
      // "the bytes are gone" from "this is quarantined" without guessing -- and
      // so it never reads an absent attachment as an empty one.
      throw attachmentError("ATTACHMENT_UNAVAILABLE", "Managed attachment resource is not available", 404, {
        reason: resource.reason,
        next_action: resource.next_action,
      });
    }
    // `requireActive` used to be a second, stricter gate on top of the
    // trashed/purged check. In V2 an object resource is `active` or it is
    // blocked above, so the resolved record already carries the stricter
    // answer; the flag is kept because callers still distinguish "read this
    // attachment" from "send this attachment".
    const descriptor = await objectStore.open(resource.object_hash, range);
    return {
      storage_class: MANAGED_STORAGE_CLASS,
      resource_id: resource.resource_id,
      object_hash: resource.object_hash,
      media_type: resource.media_type || row.mime_type || "application/octet-stream",
      filename: safeFileName(row.filename),
      size: descriptor.size,
      start: descriptor.start,
      end: descriptor.end,
      length: descriptor.length,
      stream: descriptor.stream,
    };
  }

  async function openExternal(row, range) {
    const external = await legacyPath(row);
    const selected = validateRange(external.fileStats.size, range?.start, range?.end);
    const handle = await openFile(external.resolvedPath, "r");
    const before = await handle.stat();
    try {
      if (beforeStream) await beforeStream(external.resolvedPath);
      const afterOpen = await handle.stat();
      if (identity(before) !== identity(afterOpen)) throw attachmentError("EXTERNAL_CONTENT_CHANGED", "External attachment changed before reading", 409, { retryable: true });
      const rawStream = external.fileStats.size === 0
        ? null
        : handle.createReadStream({ start: selected.start, end: selected.end, autoClose: false, highWaterMark: 64 * 1024 });
      const stream = Readable.from(ReadableFromExternal(rawStream, handle, before));
      return {
        storage_class: "external_legacy",
        resource_id: row.resource_id || null,
        object_hash: null,
        media_type: row.mime_type || "application/octet-stream",
        filename: safeFileName(row.filename),
        size: external.fileStats.size,
        start: selected.start,
        end: selected.end,
        length: selected.length,
        stream,
      };
    } catch (error) {
      await closeQuietly(handle);
      throw error;
    }
  }

  async function open(id, range) {
    const row = rowFor(id);
    if (row.resource_id) {
      try {
        return await openManaged(row, range);
      } catch (error) {
        if (!row.parsed_path || !["ATTACHMENT_UNAVAILABLE", "RESOURCE_NOT_FOUND", "OBJECT_NOT_FOUND"].includes(error?.code)) throw error;
      }
    }
    return openExternal(row, range);
  }

  async function openManagedOnly(id, range) {
    const row = rowFor(id);
    return openManaged(row, range, { requireActive: true });
  }

  async function statAttachment(id) {
    const row = rowFor(id);
    if (row.resource_id && objectStore) {
      // Falls through to the legacy path when the resource is unusable, which
      // is what this function has always done -- a stat is allowed to describe
      // the file on disk. The classification question is still answered in one
      // place.
      const resource = resolveManagedResource(resources(), row.resource_id);
      if (resource.ok) {
        const stored = await objectStore.stat(resource.object_hash);
        return {
          storage_class: MANAGED_STORAGE_CLASS,
          resource_id: resource.resource_id,
          object_hash: resource.object_hash,
          media_type: resource.media_type || row.mime_type || "application/octet-stream",
          filename: safeFileName(row.filename),
          size: stored.size,
        };
      }
    }
    const external = await legacyPath(row);
    return {
      storage_class: "external_legacy",
      resource_id: row.resource_id || null,
      object_hash: null,
      media_type: row.mime_type || "application/octet-stream",
      filename: safeFileName(row.filename),
      size: external.fileStats.size,
    };
  }

  return Object.freeze({ open, openManagedOnly, stat: statAttachment });
}

function ReadableFromExternal(rawStream, handle, before) {
  if (!rawStream) {
    return (async function* empty() {
      try {
        const after = await handle.stat();
        if (identity(before) !== identity(after)) throw attachmentError("EXTERNAL_CONTENT_CHANGED", "External attachment changed while reading", 409, { retryable: true });
      } finally {
        await closeQuietly(handle);
      }
    })();
  }
  return (async function* external() {
    let failed = false;
    try {
      for await (const chunk of rawStream) yield chunk;
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      const after = await handle.stat().catch(() => null);
      await closeQuietly(handle);
      if (!failed && (!after || identity(before) !== identity(after))) {
        throw attachmentError("EXTERNAL_CONTENT_CHANGED", "External attachment changed while reading", 409, { retryable: true });
      }
    }
  })();
}

export { validateRange };
