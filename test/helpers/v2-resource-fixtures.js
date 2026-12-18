/**
 * A V2 database for the tests that exercise resource consumers.
 *
 * The point of these fixtures is that `workspace_resources` has its V2 shape --
 * `size_bytes`, `storage_class = 'object'`, `availability` of `unverified`, and
 * the three lifecycle states. A fixture still on the V1 migration chain would
 * quietly test the wrong table: the consumers under test would refuse every
 * resource for the right reason and prove nothing about the happy path.
 *
 * One table is added back on purpose. `mail-draft-service` still records its
 * idempotency records in `api_idempotency`, which epoch 2 does not carry --
 * moving that store to `workspace_operations` is T19's work, and until it lands
 * the draft tests cannot run on a pure V2 database. Recreating the table here
 * keeps that dependency visible and in one place, rather than leaving a V1
 * fixture in place that would hide the column renames this whole task is
 * about. Nothing in `src/` depends on the table existing; it satisfies a store
 * that T19 retires.
 */
import { createDatabase } from "../../src/db/driver.js";
import { createSchemaV2, readSchemaState } from "../../src/db/schema-v2.js";

/**
 * `api_idempotency`, verbatim from the V1 migration chain.
 *
 * Copied rather than imported so that retiring the V1 chain in T27 does not
 * silently change what these fixtures build.
 */
const LEGACY_IDEMPOTENCY_DDL = `
  CREATE TABLE IF NOT EXISTS api_idempotency (
    operation_id TEXT PRIMARY KEY,
    operation TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('in_progress','completed','tombstoned')),
    result_type TEXT,
    result_id TEXT,
    response_json TEXT,
    expires_at TEXT NOT NULL,
    tombstone_until TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

/**
 * An in-memory V2 database for a resource-consumer test.
 *
 * The epoch is verified rather than assumed. A fixture that quietly fell back
 * to V1 would make every assertion about column names pass or fail for the
 * wrong reason, which is the failure this whole task exists to prevent.
 */
export function createResourceTestDb({ appVersion = "test" } = {}) {
  const db = createDatabase(":memory:");
  const state = createSchemaV2(db, { appVersion });
  db.exec(LEGACY_IDEMPOTENCY_DDL);
  if (readSchemaState(db).state !== "v2") {
    db.close();
    throw new Error("resource test fixture did not reach schema epoch 2");
  }
  void state;
  return db;
}

/**
 * Insert a resource with the V2 column names.
 *
 * `storage_class` follows the hash, and `object_key` is derived from it,
 * because V2 enforces that an object resource carries both. A fixture that
 * inserted `'object'` with a null key would be rejected by the schema, which is
 * the correct outcome rather than something to work around.
 */
export function insertObjectResource(db, {
  resource_id,
  kind = "attachment",
  object_hash = null,
  media_type = "application/octet-stream",
  size_bytes = 0,
  display_name = "",
  sensitivity = "normal",
  availability = "available",
  lifecycle_state = "active",
  created_at = "2026-01-01T00:00:00.000Z",
  updated_at = created_at,
  storage_class = null,
}) {
  // The same key layout the object store writes, so a fixture row and a
  // registered one are not distinguishable by their columns.
  const hex = object_hash ? String(object_hash).replace(/^sha256:/u, "") : null;
  const object_key = hex ? `sha256/${hex.slice(0, 2)}/${hex.slice(2, 4)}/${hex}` : null;
  db.prepare(
    `INSERT INTO workspace_resources
       (resource_id, version, kind, storage_class, object_hash, object_key, media_type, size_bytes,
        display_name, sensitivity, availability, lifecycle_state, retention_json, created_at, updated_at)
     VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?)`,
  ).run(
    resource_id,
    kind,
    storage_class ?? (object_hash ? "object" : "missing"),
    object_hash,
    object_key,
    media_type,
    size_bytes,
    display_name,
    sensitivity,
    availability,
    lifecycle_state,
    created_at,
    updated_at,
  );
  return resource_id;
}
