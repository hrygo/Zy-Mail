/**
 * The one backup the migration is allowed to trust.
 *
 * A migration that cannot prove its backup is a migration with no way back, so
 * the capture here is deliberately suspicious of everything:
 *
 * - The database is copied through the SQLite backup API. Copying the main
 *   `.db` file is the classic way to lose whatever is still sitting in the WAL,
 *   and a checkpoint first would rewrite the source that the migration is not
 *   allowed to touch.
 * - The source is inventoried twice around the copy. A root that is still
 *   moving is not a snapshot, and a snapshot taken over a live writer is worse
 *   than no snapshot because it looks complete.
 * - A backup that holds the database but not the object bytes is refused by
 *   name (`BACKUP_OBJECTS_MISSING`). The rows point at those files; a backup
 *   without them restores a database full of dangling references.
 * - Everything is verified by re-opening the result, never by trusting the
 *   write that produced it.
 */
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync, backup as sqliteBackup } from "node:sqlite";
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
} from "node:fs";
import { dirname, resolve, sep } from "node:path";

import { MigrationError } from "./errors.js";
import { atomicWriteJson } from "./journal.js";

export const MANIFEST_FILE = "manifest.json";
export const BACKUP_DATABASE_FILE = "database/mail.db";

async function hashFile(path) {
  const digest = createHash("sha256");
  let size = 0;
  if (typeof path !== "string" || path === "" || !existsSync(path)) return { sha256: null, size: 0 };
  const stream = createReadStream(path, { highWaterMark: 64 * 1024 });
  for await (const chunk of stream) {
    size += chunk.length;
    digest.update(chunk);
  }
  return { sha256: `sha256:${digest.digest("hex")}`, size };
}

function hashJson(value) {
  return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
}

/**
 * Where a planned object lives, recomputed from its root.
 *
 * The plan records relative paths and roots, not absolute paths, so the backup
 * re-derives the location and re-checks containment. A plan that named a root
 * outside its own recorded root is refused rather than followed.
 */
function absoluteFor(plan, file) {
  const root = (plan.roots ?? []).find((candidate) => candidate.kind === file.kind);
  if (!root) {
    throw new MigrationError("BACKUP_OBJECTS_MISSING", null, { reason: "unknown_root_kind", kind: file.kind });
  }
  const rootPath = resolve(root.path);
  const absolute = resolve(rootPath, ...String(file.relative_path).split("/"));
  if (!absolute.startsWith(`${rootPath}${sep}`)) {
    throw new MigrationError("SYMLINK_ESCAPE", null, { relative_path: file.relative_path, kind: file.kind });
  }
  return absolute;
}

function timestamp() {
  return new Date().toISOString().replace(/[.:]/g, "-");
}

async function openSource(plan) {
  const handle = new DatabaseSync(plan.source.database_path, { readOnly: true });
  handle.exec("PRAGMA query_only = ON");
  return handle;
}

function tableRowCounts(db) {
  const rows = db.prepare(
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all();
  const counts = {};
  for (const row of rows) {
    try {
      counts[row.name] = db.prepare(`SELECT COUNT(*) AS count FROM "${row.name.replaceAll('"', '""')}"`).get().count;
    } catch {
      counts[row.name] = null;
    }
  }
  return counts;
}

function schemaSummary(db) {
  const rows = db.prepare(
    "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
  ).all();
  const integrity = db.prepare("PRAGMA integrity_check").get();
  const integrityValue = typeof integrity === "object" ? integrity.integrity_check : integrity;
  return {
    schema_hash: hashJson(rows.map((row) => ({ type: row.type, name: row.name, tbl_name: row.tbl_name, sql: row.sql }))),
    table_count: rows.filter((row) => row.type === "table").length,
    integrity: String(integrityValue),
    foreign_key_violations: db.prepare("PRAGMA foreign_key_check").all().length,
    migrations: db.prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
    ).get()
      ? db.prepare("SELECT id FROM schema_migrations ORDER BY rowid").all().map((row) => row.id)
      : [],
  };
}

/**
 * Capture a consistent backup that the migration can actually restore.
 *
 * `onInventory` fires after each of the two inventory passes; the CLI uses it
 * for progress, and a caller that needs to observe what "quiesced" means can
 * use it too. The guard itself does not depend on the hook: both passes are
 * computed from the real files.
 */
export async function captureBackup({
  plan,
  backup_root,
  confirm_quiesced = false,
  scope = "full",
  inventory_passes = 2,
  onInventory = null,
  clock = () => new Date(),
} = {}) {
  if (!plan || typeof plan !== "object") throw new TypeError("captureBackup needs the plan it was built from");
  if (plan.ok === false) {
    const first = plan.blocking_errors?.[0] ?? { code: "SOURCE_SCHEMA_UNSUPPORTED" };
    throw new MigrationError(first.code, null, { blocking_errors: plan.blocking_errors ?? [] });
  }
  if (confirm_quiesced !== true) {
    throw new MigrationError("SOURCE_NOT_QUIESCED", "quiesce is not confirmed", {
      reason: "confirmation_required",
      writers: plan.pending_external_operations?.length ?? 0,
    });
  }
  if (typeof backup_root !== "string" || backup_root === "") {
    throw new TypeError("captureBackup needs a backup root");
  }
  if (scope === "database" && (plan.files?.length ?? 0) > 0) {
    throw new MigrationError("BACKUP_OBJECTS_MISSING", null, {
      reason: "database_only_requested_with_objects",
      object_files: plan.files.length,
    });
  }

  const sourcePath = plan.source.database_path;
  const source = await openSource(plan);
  let sourceSnapshot;
  try {
    sourceSnapshot = schemaSummary(source);
    // Pass one, then pass two, with the same real reads. A source that moved
    // between them is not a snapshot no matter how consistent either pass
    // looked on its own.
    let previous = null;
    for (let pass = 0; pass < Math.max(1, inventory_passes); pass += 1) {
      const current = {
        database: await hashFile(sourcePath),
        wal: await hashFile(`${sourcePath}-wal`),
        shm: await hashFile(`${sourcePath}-shm`),
        config: await hashFile(plan.config?.path ?? ""),
        files: [],
      };
      for (const file of plan.files ?? []) {
        const digest = await hashFile(absoluteFor(plan, file));
        current.files.push({ kind: file.kind, relative_path: file.relative_path, ...digest });
      }
      current.files.sort((a, b) => (a.relative_path < b.relative_path ? -1 : a.relative_path > b.relative_path ? 1 : 0));
      if (typeof onInventory === "function") await onInventory({ pass: pass + 1, inventory: current });
      if (previous && hashJson(previous) !== hashJson(current)) {
        throw new MigrationError("SOURCE_NOT_QUIESCED", null, {
          reason: "changed_between_inventory_passes",
          pass: pass + 1,
        });
      }
      previous = current;
    }

    const planFiles = (plan.files ?? []).map((file) => ({ kind: file.kind, relative_path: file.relative_path, byte_size: file.byte_size, sha256: file.sha256 }))
      .sort((a, b) => (a.relative_path < b.relative_path ? -1 : 1));
    const nowFiles = previous.files.map((file) => ({ kind: file.kind, relative_path: file.relative_path, byte_size: file.size, sha256: file.sha256 }));
    if (hashJson(planFiles) !== hashJson(nowFiles)) {
      throw new MigrationError("SOURCE_FINGERPRINT_MISMATCH", null, {
        reason: "object_roots_changed_since_plan",
        expected: hashJson(planFiles),
        found: hashJson(nowFiles),
      });
    }
    if (previous.database.sha256 !== plan.source.database_sha256
      || previous.wal.sha256 !== plan.source.wal_sha256
      || previous.config.sha256 !== plan.config.sha256) {
      throw new MigrationError("SOURCE_FINGERPRINT_MISMATCH", null, {
        reason: "source_changed_since_plan",
      });
    }

    const backupDir = resolve(backup_root, `migration-${timestamp()}-${randomUUID().slice(0, 8)}`);
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });

    // 1. The database, through the SQLite backup API -- WAL included, source
    //    untouched.
    const targetDatabase = resolve(backupDir, BACKUP_DATABASE_FILE);
    mkdirSync(dirname(targetDatabase), { recursive: true, mode: 0o700 });
    if (existsSync(targetDatabase)) {
      throw new MigrationError("BACKUP_TARGET_EXISTS", null, { path: targetDatabase });
    }
    await sqliteBackup(source, targetDatabase);
    // The copy inherits the source's WAL habit, which leaves `-wal`/`-shm`
    // beside the backup. A restorer who copies only `mail.db` would then be
    // copying something that is only complete because of a sidecar the
    // manifest never listed. Fold the journal back in so the hashed file is
    // the whole backup.
    const compaction = new DatabaseSync(targetDatabase);
    try {
      compaction.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      compaction.exec("PRAGMA journal_mode=DELETE");
    } finally {
      compaction.close();
    }
    const databaseDigest = await hashFile(targetDatabase);

    // 2. The object bytes, at the same relative paths the plan recorded.
    const fileEntries = [];
    for (const file of nowFiles) {
      const sourceFile = (plan.files ?? []).find((candidate) => candidate.relative_path === file.relative_path && candidate.kind === file.kind);
      if (!sourceFile) throw new MigrationError("BACKUP_OBJECTS_MISSING", null, { relative_path: file.relative_path });
      const sourceAbsolute = absoluteFor(plan, sourceFile);
      const target = resolve(backupDir, "objects", file.kind, ...file.relative_path.split("/"));
      if (!target.startsWith(`${resolve(backupDir, "objects")}${sep}`)) {
        throw new MigrationError("SYMLINK_ESCAPE", null, { relative_path: file.relative_path });
      }
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      copyFileSync(sourceAbsolute, target);
      const copied = await hashFile(target);
      if (copied.sha256 !== file.sha256) {
        throw new MigrationError("SOURCE_FINGERPRINT_MISMATCH", null, {
          reason: "object_changed_during_copy",
          relative_path: file.relative_path,
        });
      }
      fileEntries.push({ kind: file.kind, relative_path: file.relative_path, backup_path: `objects/${file.kind}/${file.relative_path}`, byte_size: copied.size, sha256: copied.sha256 });
    }
    if (scope !== "database" && (plan.files?.length ?? 0) !== fileEntries.length) {
      throw new MigrationError("BACKUP_OBJECTS_MISSING", null, {
        expected: plan.files.length,
        captured: fileEntries.length,
      });
    }

    // 3. Verify by re-opening the backup. The capture is not the evidence; the
    //    reopened file is.
    const verificationHandle = new DatabaseSync(targetDatabase, { readOnly: true });
    let verification;
    try {
      verification = schemaSummary(verificationHandle);
      verification.row_counts = tableRowCounts(verificationHandle);
    } finally {
      verificationHandle.close();
    }
    const sourceCounts = tableRowCounts(source);
    const countMismatches = Object.keys(sourceCounts).filter((name) => sourceCounts[name] !== verification.row_counts[name]);
    if (verification.integrity !== "ok"
      || verification.schema_hash !== sourceSnapshot.schema_hash
      || verification.table_count !== sourceSnapshot.table_count
      || verification.migrations.length !== sourceSnapshot.migrations.length
      || countMismatches.length > 0) {
      throw new MigrationError("BACKUP_VERIFICATION_FAILED", null, {
        integrity: verification.integrity,
        schema_matches: verification.schema_hash === sourceSnapshot.schema_hash,
        row_count_mismatches: countMismatches.slice(0, 20),
      });
    }

    const createdAt = (() => {
      const value = typeof clock === "function" ? clock() : clock;
      return (value instanceof Date ? value : new Date(value)).toISOString();
    })();
    const manifest = {
      schema_version: 1,
      backup_id: `bkp_${randomUUID().slice(0, 12)}`,
      created_at: createdAt,
      method: "sqlite_backup_api",
      wal_safe: true,
      scope,
      plan_id: plan.plan_id,
      plan_hash: hashJson(plan),
      source: {
        database_path: sourcePath,
        schema_hash: sourceSnapshot.schema_hash,
        table_count: sourceSnapshot.table_count,
        migrations: sourceSnapshot.migrations,
      },
      database: { relative_path: BACKUP_DATABASE_FILE, byte_size: databaseDigest.size, sha256: databaseDigest.sha256 },
      files: fileEntries,
      verification: {
        integrity: verification.integrity,
        schema_hash: verification.schema_hash,
        table_count: verification.table_count,
        foreign_key_violations: verification.foreign_key_violations,
        row_counts_checked: Object.keys(verification.row_counts).length,
      },
      manifest_hash: null,
    };
    const manifestWithoutHash = { ...manifest };
    delete manifestWithoutHash.manifest_hash;
    manifest.manifest_hash = hashJson(manifestWithoutHash);
    const manifestPath = resolve(backupDir, MANIFEST_FILE);
    atomicWriteJson(manifestPath, manifest);

    return Object.freeze({
      backup_dir: backupDir,
      database_path: targetDatabase,
      manifest_path: manifestPath,
      manifest,
      manifest_hash: manifest.manifest_hash,
    });
  } finally {
    source.close();
  }
}

export { hashFile, hashJson };
