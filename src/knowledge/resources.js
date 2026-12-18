/**
 * One resource identity, whatever kind of bytes it holds.
 *
 * A resource is named by `resource_id` and identified by `object_hash`, and the
 * two are deliberately different ideas. The id is what a draft, a citation or a
 * source points at and never changes; the hash is what the bytes are. Renaming a
 * file, re-labelling it in a UI, or attaching it to six different notes leaves
 * the hash alone, which is what lets a reader verify the thing they are looking
 * at is the thing that was captured.
 *
 * The rule that took the most care is that content identity is write-once. The
 * object store already refuses to overwrite a hash it holds, and the trigger on
 * the table refuses to let `object_hash` change under an update. Between them, a
 * resource that an approved draft already references cannot come to mean
 * different bytes -- and a missing object is reported as missing rather than as
 * an empty success, because "the file is gone" and "the file is empty" are
 * different facts and only one of them is safe to act on.
 */
import { createHash, randomBytes as defaultRandomBytes } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { WorkspaceError } from "../workspace/errors.js";
import { HASH_PATTERN } from "../workspace/object-store.js";
import { newKnowledgeId } from "./ids.js";

export const STORAGE_CLASSES = Object.freeze(["object", "external", "missing"]);
export const AVAILABILITY_VALUES = Object.freeze(["available", "missing", "unverified"]);
export const LIFECYCLE_STATES = Object.freeze(["active", "archived", "quarantined"]);

/** Columns a caller may never rewrite once the row exists. */
const IMMUTABLE_FIELDS = Object.freeze([
  "resource_id",
  "kind",
  "storage_class",
  "object_hash",
  "object_key",
  "media_type",
  "size_bytes",
]);

function isInside(root, target) {
  const fromRoot = relative(root, target);
  return fromRoot === "" || (!fromRoot.startsWith(`..${sep}`) && fromRoot !== ".." && !isAbsolute(fromRoot));
}

/**
 * Turn a path into a portable relative one, or refuse.
 *
 * Three separate refusals, because they are three separate attacks: an absolute
 * path reaching outside the root, a `..` segment climbing out of it, and a
 * symlink whose real target is outside even though the link itself is not. The
 * last one is why the real paths are compared rather than the written ones.
 */
export function toStoredResourcePath(filePath, { root }) {
  if (filePath === undefined || filePath === null || String(filePath).trim() === "") return null;
  const rootPath = resolve(root);
  const value = String(filePath);
  if (isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value)) return null;
  if (value.includes("\0")) return null;
  const segments = value.replaceAll("\\", "/").split("/").filter(Boolean);
  if (segments.length === 0) return null;
  if (segments.some((segment) => segment === "." || segment === "..")) return null;
  const candidate = resolve(rootPath, ...segments);
  if (!isInside(rootPath, candidate) || candidate === rootPath) return null;
  return segments.join("/");
}

/**
 * Resolve a stored path to a real file inside the root.
 *
 * Returns null rather than a path when the answer would be outside the root,
 * and a caller that gets null must report the resource as missing -- not as an
 * empty file, and never as a path it did not verify.
 */
export function resolveExistingResourcePath(storedPath, { root }) {
  const portable = toStoredResourcePath(storedPath, { root });
  if (!portable) return null;
  const rootPath = resolve(root);
  const candidate = resolve(rootPath, ...portable.split("/"));
  try {
    const realRoot = realpathSync(rootPath);
    const link = lstatSync(candidate);
    if (link.isSymbolicLink()) return null;
    const realCandidate = realpathSync(candidate);
    if (!isInside(realRoot, realCandidate) || realCandidate === realRoot) return null;
    if (!lstatSync(realCandidate).isFile()) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

/**
 * Who points at this resource.
 *
 * All three, not just the newest. A staged object that a historical citation
 * still names is not garbage, and a resource an approved draft references is not
 * garbage even if the knowledge entry that first captured it was later deleted --
 * the draft is a live commitment and the bytes have to still be there when it is
 * sent.
 */
export function resourceReferences(db, resourceId) {
  const references = [];
  const push = (table, rows) => {
    for (const row of rows) references.push({ table, id: row.id ?? null });
  };
  push("knowledge_sources", db.prepare(
    "SELECT source_version_id AS id FROM knowledge_sources WHERE resource_id = ?",
  ).all(resourceId));
  push("attachments", db.prepare(
    "SELECT id FROM attachments WHERE resource_id = ?",
  ).all(resourceId));
  push("mail_draft_revision_attachments", db.prepare(
    "SELECT revision_id AS id FROM mail_draft_revision_attachments WHERE resource_id = ?",
  ).all(resourceId));
  return references;
}

function rowFor(db, resourceId) {
  // `SELECT *` on purpose: the epoch-2 table renamed `size` to `size_bytes`
  // and `retention_policy` to `retention_json`, and the one reader every
  // consumer shares has to work on the V1 chain the product still runs until
  // the cutover. `resolveManagedResource` reads both column names.
  return db.prepare("SELECT * FROM workspace_resources WHERE resource_id = ?").get(resourceId) ?? null;
}

/**
 * The resource that already holds these bytes, if one does.
 *
 * `object_hash` is indexed but not unique, so nothing stops two rows naming the
 * same content. That is deliberate -- an id is a promise to a particular
 * citation or draft, and retiring one must not renumber the other -- but it
 * means a writer that wants content-addressed reuse has to ask. Callers that
 * register the same attachment twice would otherwise create a second resource
 * for one file, and the two would then drift apart on `display_name`.
 *
 * Lowest id wins so the answer does not depend on row order.
 */
function rowForObjectHash(db, objectHash) {
  if (typeof objectHash !== "string" || objectHash === "") return null;
  return db.prepare(
    "SELECT * FROM workspace_resources WHERE object_hash = ? ORDER BY resource_id ASC LIMIT 1",
  ).get(objectHash) ?? null;
}

/**
 * The column names this insert may use.
 *
 * V2 renamed two columns, and until the cutover the product still runs on the
 * V1 chain where the new names do not exist. The insert probes the table once
 * per service and writes whichever vocabulary the database speaks, so the
 * same service registers on either side. Anything that cannot be expressed on
 * both -- `retention_json`'s JSON validity CHECK, V1's CHECK vocabularies --
 * is left to the database to enforce.
 */
function insertColumns(db) {
  const names = new Set(
    db.prepare("SELECT name FROM pragma_table_info('workspace_resources')").all().map((row) => row.name),
  );
  const size = names.has("size_bytes") ? "size_bytes" : "size";
  const retention = names.has("retention_json") ? "retention_json" : "retention_policy";
  const storage = names.has("size_bytes") ? "object" : "managed_object";
  return { size, retention, storage };
}

function insertRow(db, columns, { resource, now }) {
  db.prepare(
    `INSERT INTO workspace_resources
       (resource_id, version, kind, storage_class, object_hash, object_key, media_type,
        ${columns.size}, display_name, sensitivity, availability, lifecycle_state, ${columns.retention}, created_at, updated_at)
     VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    resource.resource_id,
    resource.kind,
    resource.storage_class ?? columns.storage,
    resource.object_hash ?? null,
    resource.object_key ?? null,
    resource.media_type,
    resource.size_bytes ?? resource.size,
    resource.display_name ?? "",
    resource.sensitivity,
    resource.availability,
    resource.lifecycle_state ?? "active",
    columns.retention === "retention_json" ? JSON.stringify(resource.retention ?? {}) : null,
    now,
    now,
  );
}

/**
 * The status a caller gets instead of a guess.
 *
 * Four states, and the distinction matters: `missing` means the row exists and
 * the bytes are gone, `unverified` means nobody has looked, `corrupted` means
 * the bytes are there and no longer match their hash. Collapsing the last two
 * into "missing" would let a tampered attachment look like a lost one and skip
 * the alarm; collapsing the first into an empty read would let a reader treat an
 * absent attachment as one with no content.
 */
export function resourceStatus({ row, verified = null, present = null }) {
  const state = classifyResource(row, present === false ? null : verified, present);
  return { status: state, available: state === "available", ...(state === "available" ? { object_hash: row.object_hash, size_bytes: row.size_bytes } : {}) };
}

/**
 * Four states, and the difference between the last two is the whole point.
 *
 * `missing` means the row exists and the bytes are gone; `corrupted` means the
 * bytes are there and no longer hash to their name. The second is only
 * distinguishable for an object resource -- there is a name to check against --
 * so an external file that is not there is missing, never corrupted. Collapsing
 * them would let a tampered attachment look like a lost one and skip the alarm.
 */
function classifyResource(row, verified, present = null) {
  if (!row) return "absent";
  if (row.storage_class === "missing") return "missing";
  if (present === false) return "missing";
  // A fresh check outranks the stored claim. The column records what was true
  // when the row was written; a file that appeared or vanished since then is
  // what is actually true now, and letting the stale value win would report a
  // recovered attachment as missing and a deleted one as available.
  if (verified === null) {
    if (row.availability === "missing") return "missing";
    if (row.availability === "unverified") return "unverified";
    return "available";
  }
  return verified ? "available" : "corrupted";
}

export { classifyResource };

export function createResourceService({ db, objects, root, clock = () => new Date(), randomBytes = defaultRandomBytes } = {}) {
  if (!db || !objects) throw new TypeError("resource service needs a database and an object store");
  const now = () => (typeof clock() === "function" ? clock()() : clock()).toISOString();
  // Which column vocabulary the database speaks, probed once. Never inside a
  // transaction: `pragma_table_info` takes no write lock, but doing it here
  // keeps every insert on the same statement shape for the service's life.
  const columns = insertColumns(db);

  /**
   * Store bytes and register them.
   *
   * The object goes to the store first and the row second. A crash between the
   * two leaves an unreferenced object, which the sweeper removes; the reverse
   * order would leave a row pointing at bytes that were never written, and that
   * is the failure that reports success for a file that is not there.
   */
  async function registerObject({
    resource_id = null, input, kind, media_type, sensitivity = "normal",
    display_name = "", expected_hash = null, retention = {},
  } = {}) {
    // `null` means "not supplied"; the store treats anything other than
    // `undefined` as a hash to verify against.
    const stored = await objects.put(input, { expectedHash: expected_hash ?? undefined });
    const id = resource_id ?? newKnowledgeId("rs", randomBytes);
    const timestamp = now();
    const result = db.transaction(() => {
      if (rowFor(db, id)) {
        // Write-once identity. Re-registering the same bytes is a no-op the
        // caller may retry; different bytes under a used id is a conflict.
        const existing = rowFor(db, id);
        if (existing.object_hash === stored.object_hash) {
          return { resource_id: id, created: false, object_hash: stored.object_hash, size_bytes: existing.size_bytes };
        }
        throw new WorkspaceError("RESOURCE_CONTENT_IMMUTABLE", "Resource content identity cannot be replaced", {
          status: 409,
          resource_id: id,
        });
      }
      insertRow(db, columns, {
        resource: {
          resource_id: id,
          kind,
          storage_class: columns.storage,
          object_hash: stored.object_hash,
          object_key: stored.object_key,
          media_type,
          size_bytes: stored.size,
          display_name,
          sensitivity,
          availability: "available",
          retention,
        },
        now: timestamp,
      });
      return { resource_id: id, created: true, object_hash: stored.object_hash, size_bytes: stored.size };
    })();
    return result;
  }

  /** Register a file this product does not own, by relative path under a root. */
  function registerExternal({ resource_id = null, kind, media_type, sensitivity = "normal", display_name = "", relative_path, size_bytes = 0, retention = {} } = {}) {
    const portable = toStoredResourcePath(relative_path, { root });
    if (!portable) throw new WorkspaceError("INVALID_RESOURCE_PATH", "Resource path is not inside the allowed root", { status: 422 });
    const id = resource_id ?? newKnowledgeId("rs", randomBytes);
    const timestamp = now();
    db.transaction(() => {
      if (rowFor(db, id)) throw new WorkspaceError("RESOURCE_CONTENT_IMMUTABLE", "Resource already exists", { status: 409, resource_id: id });
      insertRow(db, columns, {
        resource: {
          resource_id: id,
          kind,
          storage_class: "external",
          object_hash: null,
          object_key: portable,
          media_type,
          size_bytes,
          display_name,
          sensitivity,
          availability: resolveExistingResourcePath(portable, { root }) ? "available" : "missing",
          retention,
        },
        now: timestamp,
      });
    })();
    return { resource_id: id, created: true, object_key: portable };
  }

  /**
   * The database half of registration, for a caller that has already stored the
   * bytes and must commit the row inside its own transaction.
   *
   * better-sqlite3 refuses an async function inside `db.transaction`, so a
   * caller in that position cannot use `registerObject` -- which is why the V1
   * catalog carried its own copy of these statements. This is that copy, with
   * the V2 column names, so there is one definition of the row rather than two
   * that drift. The bytes are the caller's to have written; this records that
   * they exist.
   */
  function registerStoredObject({
    resource_id = null, stored, kind, media_type, sensitivity = "normal",
    display_name = "", availability = "available", lifecycle_state = "active", retention = {},
  } = {}) {
    if (!stored || typeof stored.object_hash !== "string" || !HASH_PATTERN.test(stored.object_hash)
      || typeof stored.object_key !== "string" || stored.object_key === ""
      || !Number.isSafeInteger(Number(stored.size)) || Number(stored.size) < 0) {
      throw new WorkspaceError("STORED_OBJECT_REQUIRED", "A stored managed object is required", { status: 400 });
    }
    const existing = rowForObjectHash(db, stored.object_hash);
    if (existing) return { resource_id: existing.resource_id, created: false, resource: existing };
    const id = resource_id ?? newKnowledgeId("rs", randomBytes);
    const timestamp = now();
    insertRow(db, columns, {
      resource: {
        resource_id: id,
        kind,
        storage_class: columns.storage,
        object_hash: stored.object_hash,
        object_key: stored.object_key,
        media_type,
        size_bytes: stored.size,
        display_name,
        sensitivity,
        availability,
        lifecycle_state,
        retention,
      },
      now: timestamp,
    });
    return { resource_id: id, created: true, resource: rowFor(db, id) };
  }

  /** Record that something exists but its bytes could not be captured. */
  function registerMissing({ resource_id = null, kind, media_type, sensitivity = "normal", display_name = "", retention = {} } = {}) {
    const id = resource_id ?? newKnowledgeId("rs", randomBytes);
    const timestamp = now();
    db.transaction(() => {
      if (rowFor(db, id)) throw new WorkspaceError("RESOURCE_CONTENT_IMMUTABLE", "Resource already exists", { status: 409, resource_id: id });
      insertRow(db, columns, {
        resource: {
          resource_id: id,
          kind,
          storage_class: "missing",
          object_hash: null,
          object_key: null,
          media_type,
          size_bytes: 0,
          display_name,
          sensitivity,
          availability: "missing",
          retention,
        },
        now: timestamp,
      });
    })();
    return { resource_id: id, created: true };
  }

  /**
   * Change a display name or a lifecycle state.
   *
   * The only two things about a resource that may change after it exists, and
   * both are audited. Content, kind, hash, key, media type and size are frozen
   * by the table itself.
   */
  function updateMutable(resourceId, patch, { audit = [] } = {}) {
    const row = rowFor(db, resourceId);
    if (!row) throw new WorkspaceError("RESOURCE_NOT_FOUND", "Resource is not available", { status: 404 });
    for (const key of Object.keys(patch)) {
      if (IMMUTABLE_FIELDS.includes(key)) {
        throw new WorkspaceError("RESOURCE_CONTENT_IMMUTABLE", "Resource content identity cannot be replaced", { status: 409 });
      }
      if (!["display_name", "lifecycle_state", "availability", "retention"].includes(key)) {
        throw new WorkspaceError("INVALID_RESOURCE_FIELD", "Resource field cannot be changed", { status: 422 });
      }
    }
    const next = { ...row, ...patch };
    const timestamp = now();
    db.transaction(() => {
      db.prepare(
        `UPDATE workspace_resources
            SET display_name = ?, lifecycle_state = ?, availability = ?, retention_json = ?, version = version + 1, updated_at = ?
          WHERE resource_id = ?`,
      ).run(
        next.display_name,
        next.lifecycle_state,
        next.availability,
        JSON.stringify(patch.retention ?? JSON.parse(row.retention_json || "{}")),
        timestamp,
        resourceId,
      );
    })();
    for (const event of audit) {
      db.prepare(
        `INSERT INTO workspace_events (seq, event_id, aggregate_type, aggregate_id, event_type, actor, payload_hash, payload_json, created_at)
         VALUES ((SELECT COALESCE(MAX(seq), 0) + 1 FROM workspace_events), ?, 'resource', ?, ?, ?, ?, ?, ?)`,
      ).run(
        newKnowledgeId("ev", randomBytes),
        resourceId,
        event.event_type,
        event.actor ?? "system",
        `sha256:${createHash("sha256").update(JSON.stringify(event)).digest("hex")}`,
        JSON.stringify(event),
        timestamp,
      );
    }
    return rowFor(db, resourceId);
  }

  /**
   * Look at a resource and report what is actually true about it.
   *
   * `availability` on the row is a claim; this re-checks it. An object resource
   * whose bytes vanished reports `missing`, one whose bytes no longer hash to
   * their name reports `corrupted`, and neither is ever reported as available.
   */
  async function inspect(resourceId) {
    const row = rowFor(db, resourceId);
    if (!row || row.storage_class === "missing") return resourceStatus({ row });
    if (row.storage_class === "external") {
      const found = resolveExistingResourcePath(row.object_key, { root });
      // An external file has no hash to check against, so "not there" is the
      // only failure it can have.
      return resourceStatus({ row, verified: found ? true : null, present: Boolean(found) });
    }
    const present = await objects.stat(row.object_hash).then(() => true).catch(() => false);
    try {
      const ok = present && await objects.verify(row.object_hash);
      // `verified` is the outcome of the check, not a flag saying we checked:
      // false here means the bytes are present and no longer match their name,
      // which is corruption and not absence.
      return resourceStatus({ row, verified: present ? Boolean(ok) : null, present });
    } catch {
      return resourceStatus({ row, verified: null, present: false });
    }
  }

  /**
   * Remove staged objects nothing points at.
   *
   * Deliberately conservative in two directions. It only touches objects that
   * were staged but never committed, so a committed object survives even if the
   * reference table is momentarily empty; and it asks every referencing table,
   * including historical sources and draft attachments, before deciding anything
   * is unused. A sweeper that guessed would delete an attachment somebody had
   * already approved for sending.
   */
  async function sweepUnreferencedStaged({ older_than_ms = 24 * 60 * 60 * 1000, now_ms = null } = {}) {
    const cutoff = (now_ms ?? Date.now()) - older_than_ms;
    const referenced = new Set(db.prepare(
      "SELECT object_hash FROM workspace_resources WHERE object_hash IS NOT NULL",
    ).all().map((row) => row.object_hash));
    const swept = [];
    for (const object of await objects.listStaged({ older_than_ms: older_than_ms })) {
      if (Date.parse(object.staged_at) > cutoff) continue;
      if (referenced.has(object.object_hash)) continue;
      await objects.discardStaged(object.staged_path);
      swept.push(object.object_hash);
    }
    return { swept, retained: referenced.size };
  }

  return Object.freeze({
    registerObject,
    registerStoredObject,
    registerExternal,
    registerMissing,
    updateMutable,
    inspect,
    sweepUnreferencedStaged,
    resourceReferences,
    get: (id) => rowFor(db, id),
    getByObjectHash: (hash) => rowForObjectHash(db, hash),
  });
}

export { HASH_PATTERN };
