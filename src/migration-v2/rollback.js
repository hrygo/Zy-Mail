/**
 * Going back, with the new data still in hand.
 *
 * Before writes are opened, rolling back is a mechanical act: the verified
 * backup is restored at the canonical path by the same atomic rename the
 * activation used, and the marker that was holding the application closed is
 * cleared.
 *
 * After writes are opened it is not a mechanical act at all. The V2 database is
 * the only place the new knowledge exists -- there is no V2-to-V1 converter in
 * this project, and the migration was explicitly allowed to drop backwards
 * compatibility. So the rule is: never overwrite a database that has been
 * written to. When business writes are detected, this module saves a complete
 * snapshot (and the sidecars) where the operator asked, records exactly what it
 * found, and refuses. Keeping the new data and stopping is the correct outcome;
 * silently returning to V1 would delete it.
 *
 * The judgement is made on business rows, not on bytes. Opening a database
 * read-write changes its header and may materialise a WAL, so "the file hash
 * moved" is not evidence that anybody wrote knowledge -- while a row created or
 * updated after activation is.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";

import { createDatabase } from "../db/driver.js";
import {
  clearMigrationMarker,
  readMigrationMarker,
  writeMigrationMarker,
} from "../db/index.js";
import { SCHEMA_V2_MIGRATION_ID } from "../db/schema-v2.js";
import { replacePath } from "../install/atomic.js";
import { MigrationError } from "./errors.js";
import { clearJournalSidecars } from "./activate.js";

export const ROLLBACK_SNAPSHOT_FILE = "v2-snapshot.json";

/** Tables whose new or changed rows mean somebody wrote V2 knowledge. */
export const WRITE_EVIDENCE_TABLES = Object.freeze([
  Object.freeze({ table: "knowledge_entries", column: "created_at" }),
  Object.freeze({ table: "knowledge_entries", column: "updated_at" }),
  Object.freeze({ table: "knowledge_revisions", column: "created_at" }),
  Object.freeze({ table: "workspace_operations", column: "created_at" }),
  Object.freeze({ table: "workspace_events", column: "created_at" }),
  Object.freeze({ table: "workspace_resources", column: "created_at" }),
  Object.freeze({ table: "attachments", column: "created_at" }),
  Object.freeze({ table: "emails", column: "created_at" }),
]);

async function sha256File(path) {
  const { createReadStream } = await import("node:fs");
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return `sha256:${digest.digest("hex")}`;
}

function syncFile(path) {
  let fd;
  try {
    fd = openSync(path, "r");
    fsyncSync(fd);
  } catch {
    /* best effort */
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function nowIso(clock) {
  const value = typeof clock === "function" ? clock() : clock;
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function tableExists(db, table) {
  return Boolean(db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

/**
 * Look for rows that appeared or moved after activation.
 *
 * A row whose `created_at` is later than the activation stamp cannot have come
 * from the migration: the migration stopped writing then. The same is true of an
 * update stamp. Rows still marked running or pending are reported separately,
 * because an interrupted write is a stronger reason to stop than a finished one.
 */
export async function detectV2Writes({ database_path, activated_at = null, activated_sha256 = null } = {}) {
  if (!existsSync(database_path)) {
    return Object.freeze({ writes: true, reason: "database_missing", counts: {}, samples: [] });
  }
  const liveSha = await sha256File(database_path);
  const walPath = `${database_path}-wal`;
  const walBytes = existsSync(walPath) ? statSync(walPath).size : 0;
  const since = typeof activated_at === "string" && activated_at !== "" ? activated_at : null;

  const db = createDatabase(database_path, { readonly: true });
  const counts = {};
  const samples = [];
  let interrupted = 0;
  try {
    for (const { table, column } of WRITE_EVIDENCE_TABLES) {
      if (!tableExists(db, table)) continue;
      if (!since) {
        counts[`${table}.${column}`] = null;
        continue;
      }
      try {
        const total = db.prepare(`SELECT COUNT(*) AS total FROM "${table}" WHERE "${column}" > ?`).get(since).total;
        counts[`${table}.${column}`] = total;
        if (total > 0) {
          const rows = db.prepare(`SELECT rowid AS id FROM "${table}" WHERE "${column}" > ? ORDER BY rowid LIMIT 3`).all(since);
          samples.push({ table, column, rows: rows.map((row) => row.id) });
        }
      } catch {
        counts[`${table}.${column}`] = null;
      }
    }
    if (tableExists(db, "workspace_operations")) {
      interrupted = since
        ? db.prepare(
          `SELECT COUNT(*) AS total
             FROM workspace_operations
            WHERE status IN ('running','pending')
              AND NOT (action = 'legacy_revision' AND status = 'pending' AND (created_at IS NULL OR created_at <= ?))`,
        ).get(since).total
        : db.prepare(
          "SELECT COUNT(*) AS total FROM workspace_operations WHERE status IN ('running','pending')",
        ).get().total;
    }
  } finally {
    db.close();
  }

  const attributed = Object.values(counts).some((value) => Number(value) > 0) || Number(interrupted) > 0;
  const writes = since ? attributed : true;
  return Object.freeze({
    writes,
    reason: writes ? (since ? "rows_after_activation" : "activation_stamp_unknown") : null,
    since,
    counts,
    samples,
    interrupted_operations: Number(interrupted),
    file_changed: activated_sha256 ? liveSha !== activated_sha256 : null,
    live_sha256: liveSha,
    wal_bytes: walBytes,
  });
}

/**
 * Copy the live database and its sidecars somewhere safe.
 *
 * This is what runs before the refusal: the operator gets a complete, dated
 * snapshot of the data that is about to be preserved rather than replaced.
 */
export async function snapshotLiveDatabase({ database_path, snapshot_root, reason = "v2_writes_present", clock = () => new Date() } = {}) {
  mkdirSync(snapshot_root, { recursive: true, mode: 0o700 });
  const stamp = nowIso(clock).replaceAll(":", "").replaceAll("-", "").replace("T", "-").slice(0, 15);
  const snapshotPath = resolve(snapshot_root, `mail.db.v2-${stamp}-${randomUUID().slice(0, 6)}`);
  // Fold committed WAL frames into the snapshot's main file first, so the copy
  // is a single self-contained database.
  try {
    const db = createDatabase(database_path);
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      /* the copy below still carries the sidecars */
    }
    db.close();
  } catch {
    /* an unreadable live file is still copied byte for byte */
  }
  copyFileSync(database_path, snapshotPath);
  syncFile(snapshotPath);
  const sidecars = [];
  for (const suffix of ["-wal", "-shm"]) {
    const source = `${database_path}${suffix}`;
    if (existsSync(source)) {
      const target = `${snapshotPath}${suffix}`;
      copyFileSync(source, target);
      syncFile(target);
      sidecars.push(target);
    }
  }
  const manifest = {
    schema_version: 1,
    reason,
    created_at: nowIso(clock),
    source_database: database_path,
    snapshot: snapshotPath,
    sha256: await sha256File(snapshotPath),
    sidecars,
  };
  const manifestPath = resolve(snapshot_root, ROLLBACK_SNAPSHOT_FILE);
  const { writeFileSync } = await import("node:fs");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  return Object.freeze({ snapshot_path: snapshotPath, manifest_path: manifestPath, manifest });
}

/** Is this file the V1 database the migration started from? */
export function isLegacyDatabase(database_path) {
  const db = createDatabase(database_path, { readonly: true });
  try {
    const migrations = db.prepare("SELECT id FROM schema_migrations").all().map((row) => row.id);
    return {
      legacy: migrations.length > 0 && !migrations.includes(SCHEMA_V2_MIGRATION_ID),
      knowledge_candidates: tableExists(db, "knowledge_candidates"),
      migrations,
    };
  } finally {
    db.close();
  }
}

/**
 * Restore the verified V1 backup, or stop because the new data would be lost.
 *
 * Returns `{ restored: true }` on the mechanical path and throws
 * ACTIVATION_STATE_CONFLICT when writes are present. The refusal is intentional
 * and final for this call: it has already saved the snapshot the operator needs
 * to decide what to do next.
 */
export async function rollbackMigration({
  database_path,
  backup_database_path = null,
  marker_path = null,
  snapshot_root = null,
  confirm_manifest = null,
  expected_manifest_hash = null,
  clock = () => new Date(),
  hooks = {},
} = {}) {
  const marker = readMigrationMarker({ markerPath: marker_path });
  if (!marker) {
    throw new MigrationError("ACTIVATION_STATE_CONFLICT", null, { reason: "no_marker" });
  }
  if (expected_manifest_hash && confirm_manifest !== expected_manifest_hash) {
    throw new MigrationError("ACTIVATION_STATE_CONFLICT", null, {
      reason: "confirm_manifest_mismatch",
      expected: expected_manifest_hash,
      actual: confirm_manifest,
    });
  }
  const detection = await detectV2Writes({
    database_path,
    activated_at: marker.activated_at ?? null,
    activated_sha256: marker.activated_sha256 ?? null,
  });
  hooks.afterDetection?.({ detection });

  if (detection.writes) {
    let snapshot = null;
    if (snapshot_root) {
      snapshot = await snapshotLiveDatabase({ database_path, snapshot_root, reason: detection.reason ?? "v2_writes_present", clock });
    }
    throw new MigrationError("ACTIVATION_STATE_CONFLICT", "the V2 database has been written to; refusing to overwrite it", {
      reason: detection.reason ?? "v2_writes_present",
      counts: detection.counts,
      samples: detection.samples,
      interrupted_operations: detection.interrupted_operations,
      snapshot: snapshot?.snapshot_path ?? null,
      snapshot_manifest: snapshot?.manifest_path ?? null,
      next_action: snapshot ? "review_the_snapshot_and_decide_forward" : "provide_a_snapshot_directory",
    });
  }

  const backup = backup_database_path ?? marker.backup_database_path ?? null;
  if (typeof backup !== "string" || !existsSync(backup)) {
    throw new MigrationError("BACKUP_SOURCE_MISSING", null, { reason: "rollback_backup_missing", backup_database_path: backup });
  }

  writeMigrationMarker({
    ...marker,
    marker_path: undefined,
    status: "rollback_pending",
    rollback_started_at: nowIso(clock),
  }, { markerPath: marker_path });
  hooks.beforeRestore?.({ backup });

  clearJournalSidecars(database_path);
  const staged = resolve(dirname(database_path), `.${basename(database_path)}.rollback-${randomUUID().slice(0, 8)}`);
  copyFileSync(backup, staged);
  syncFile(staged);
  replacePath(staged, database_path);
  hooks.afterRestore?.({ database_path });

  const identity = isLegacyDatabase(database_path);
  if (identity.legacy !== true) {
    writeMigrationMarker({
      ...marker,
      marker_path: undefined,
      status: "failed",
      reason: "rollback_verification",
      restored_migrations: identity.migrations,
    }, { markerPath: marker_path });
    throw new MigrationError("ACTIVATION_STATE_CONFLICT", "the restored file is not the legacy database", {
      reason: "rollback_verification",
      migrations: identity.migrations,
    });
  }

  clearMigrationMarker({ markerPath: marker_path });
  hooks.afterMarkerCleared?.({});
  return Object.freeze({
    ok: true,
    restored: true,
    database_path,
    restored_from: backup,
    restored_at: nowIso(clock),
    knowledge_candidates: identity.knowledge_candidates,
    migrations: identity.migrations.length,
  });
}

/** Remove a snapshot the operator decided not to keep. */
export function discardSnapshot({ snapshot_path }) {
  if (typeof snapshot_path !== "string" || !existsSync(snapshot_path)) return false;
  rmSync(snapshot_path, { force: true });
  rmSync(`${snapshot_path}-wal`, { force: true });
  rmSync(`${snapshot_path}-shm`, { force: true });
  return true;
}
