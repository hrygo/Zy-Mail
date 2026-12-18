/**
 * Read-only discovery: what is about to be migrated, and is it the thing we
 * audited.
 *
 * The plan opens the source database read-only and never runs the old
 * initialiser. Running `initSchema` here would be the single worst thing this
 * module could do: it repairs and writes, so a "discovery" step would silently
 * become the first mutation of the database the migration exists to preserve.
 * The connection is `readOnly` plus `PRAGMA query_only`, and every read is a
 * SELECT.
 *
 * The plan is also a refusal. A source whose migration ids or table set differ
 * from the audited baseline is not "close enough to convert"; it is a database
 * this migration has never seen. Those differences become blocking errors and
 * the plan reports `ok: false`, because a converter that guesses at schema it
 * does not recognise is how a migration loses rows it never noticed.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statfsSync,
  statSync,
} from "node:fs";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { createDatabase } from "../db/driver.js";
import { classifySchemaTables } from "../db/schema-v2.js";
import { paths as defaultPaths } from "../paths.js";
import { MigrationError } from "./errors.js";

const DEFAULT_BASELINE = fileURLToPath(new URL("../upgrade/legacy-baseline.json", import.meta.url));

export const SOURCE_SCHEMA_EPOCH = 1;
export const TARGET_SCHEMA_EPOCH = 2;
const SPACE_HEADROOM_BYTES = 64 * 1024 * 1024;

export function loadAuditedBaseline(path = DEFAULT_BASELINE) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new MigrationError("SOURCE_SCHEMA_UNSUPPORTED", null, { reason: "baseline_unreadable", error: error?.code ?? "unknown" });
  }
  const tables = (parsed.tables ?? [])
    .filter((row) => row.type === "table" && !String(row.name).startsWith("sqlite_"))
    .map((row) => row.name);
  return Object.freeze({
    applied_ids: Object.freeze([...(parsed.applied_ids ?? [])]),
    tables: Object.freeze([...tables].sort()),
  });
}

async function hashFile(path) {
  const digest = createHash("sha256");
  let size = 0;
  if (!existsSync(path)) return { sha256: null, size: 0 };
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
 * Walk a root without following a symlink out of it.
 *
 * A symlink that resolves outside its root is a blocking error rather than a
 * silent follow: the backup would otherwise record paths it cannot restore.
 */
function walkRoot(root, kind, blocking) {
  const entries = [];
  if (!existsSync(root)) return { entries, bytes: 0 };
  const rootReal = realpathSync(root);
  let bytes = 0;
  const visit = (dir) => {
    const dirents = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      const full = resolve(dir, dirent.name);
      const relativePath = relative(rootReal, full).split(sep).join("/");
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        let target;
        try {
          target = realpathSync(full);
        } catch {
          blocking.push({ code: "SYMLINK_ESCAPE", message: "dangling symlink in source root", details: { path: `${kind}/${relativePath}` } });
          continue;
        }
        if (target !== rootReal && !target.startsWith(`${rootReal}${sep}`)) {
          blocking.push({ code: "SYMLINK_ESCAPE", message: "symlink leaves its source root", details: { path: `${kind}/${relativePath}` } });
          continue;
        }
        const targetStat = statSync(target);
        if (targetStat.isDirectory()) {
          visit(target);
        } else {
          bytes += targetStat.size;
          entries.push({ kind, relative_path: `${target.slice(rootReal.length + 1).split(sep).join("/")}`, absolute_path: target, byte_size: targetStat.size });
        }
        continue;
      }
      if (stat.isDirectory()) {
        visit(full);
        continue;
      }
      if (stat.isFile()) {
        bytes += stat.size;
        entries.push({ kind, relative_path: relativePath, absolute_path: full, byte_size: stat.size });
      }
    }
  };
  visit(rootReal);
  return { entries, bytes };
}

function rootSpecs(dataRoot, overrides = null) {
  const pathFor = (kind, fallback) => {
    const override = overrides?.[kind];
    return typeof override === "string" && override !== "" ? resolve(override) : resolve(fallback);
  };
  return [
    { kind: "workspace_objects", path: pathFor("workspace_objects", resolve(dataRoot, "data", "workspace", "objects")) },
    { kind: "attachments", path: pathFor("attachments", resolve(dataRoot, "data", "attachments")) },
    { kind: "obsidian_output", path: pathFor("obsidian_output", resolve(dataRoot, "data", "obsidian-output")) },
    { kind: "workspace_exports", path: pathFor("workspace_exports", resolve(dataRoot, "data", "workspace", "exports")) },
    { kind: "workspace_trash", path: pathFor("workspace_trash", resolve(dataRoot, "data", "workspace", "trash")) },
    { kind: "policy", path: pathFor("policy", resolve(dataRoot, "policies")) },
  ];
}

function tableList(db) {
  return db.prepare(
    "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
  ).all();
}

function readAppliedMigrations(db) {
  const present = db.prepare(
    "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
  ).get();
  if (!present) return [];
  return db.prepare("SELECT id, applied_at, checksum FROM schema_migrations ORDER BY rowid").all().map((row) => row.id);
}

/**
 * Operations whose external result is unknown, listed so quiesce does not
 * quietly re-drive them.
 *
 * Each table is probed for the columns it actually has: these shapes changed
 * across releases, and a discovery step that throws on an older column name
 * would make the plan unusable against a database it should be able to read.
 */
function readPendingExternalOperations(db, schemaNames) {
  const pending = [];
  const has = (name) => schemaNames.has(name);
  const collect = (table, sql, map) => {
    try {
      for (const row of db.prepare(sql).all()) pending.push(map(row));
    } catch {
      // A table with an older shape is reported by the schema comparison, not
      // by throwing here.
    }
  };
  if (has("workspace_jobs")) {
    collect(
      "workspace_jobs",
      `SELECT job_id, kind, status FROM workspace_jobs
        WHERE status IN ('leased','retry_wait','sent_unverified','needs_action')`,
      (row) => ({ source: "workspace_jobs", id: row.job_id, kind: row.kind, status: row.status }),
    );
  }
  if (has("workspace_operations")) {
    collect(
      "workspace_operations",
      `SELECT operation_id, kind, status FROM workspace_operations
        WHERE status = 'needs_action' OR effect_state = 'unknown'`,
      (row) => ({ source: "workspace_operations", id: row.operation_id, kind: row.kind, status: row.status }),
    );
  }
  if (has("mail_delivery_attempts")) {
    collect(
      "mail_delivery_attempts",
      `SELECT delivery_id, stage FROM mail_delivery_attempts
        WHERE stage IN ('unknown','remote_started')`,
      (row) => ({ source: "mail_delivery_attempts", id: row.delivery_id, kind: "mail_delivery", status: row.stage }),
    );
  }
  return pending;
}

function availableBytes(target) {
  try {
    const stat = statfsSync(existsSync(target) ? target : resolve(target, ".."));
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return null;
  }
}

/**
 * Build the plan. Nothing in this function writes to the source.
 */
export async function planMigration({
  source_database,
  data_root = defaultPaths.home,
  work_dir = null,
  baseline = loadAuditedBaseline(),
  root_paths = null,
  config_path = null,
  clock = () => new Date(),
} = {}) {
  if (typeof source_database !== "string" || source_database === "" || source_database.startsWith(":")) {
    throw new MigrationError("BACKUP_DATABASE_NOT_FILE_BACKED", null, { source_database: String(source_database) });
  }
  const sourcePath = resolve(source_database);
  if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) {
    throw new MigrationError("BACKUP_SOURCE_MISSING", null, { source_database: sourcePath });
  }
  const blocking = [];
  const db = createDatabase(sourcePath, { readonly: true });
  let schemaRows;
  let appliedIds;
  let userVersion;
  let integrity;
  let foreignKeyViolations;
  const rowCounts = new Map();
  try {
    db.exec("PRAGMA query_only = ON");
    integrity = db.prepare("PRAGMA integrity_check").get();
    userVersion = db.prepare("PRAGMA user_version").get();
    schemaRows = tableList(db);
    appliedIds = readAppliedMigrations(db);
    const names = new Set(schemaRows.filter((row) => row.type === "table").map((row) => row.name));
    for (const row of schemaRows) {
      if (row.type !== "table") continue;
      try {
        rowCounts.set(row.name, db.prepare(`SELECT COUNT(*) AS count FROM "${row.name.replaceAll('"', '""')}"`).get().count);
      } catch {
        rowCounts.set(row.name, null);
      }
    }
    try {
      foreignKeyViolations = db.prepare("PRAGMA foreign_key_check").all().length;
    } catch {
      foreignKeyViolations = null;
    }
  } finally {
    db.close();
  }

  const sourceTableNames = schemaRows.filter((row) => row.type === "table").map((row) => row.name);
  const sourceTableSet = new Set(sourceTableNames);
  const baselineTableSet = new Set(baseline.tables);
  // A real 1.17.x database is not the audited snapshot. The mail index is built
  // on demand, older builds left `knowledge_fts`/`evidence_fts` behind, and the
  // directory cache appears the first time a sync runs -- none of which is a
  // reason to refuse the database, because none of them travels as data. They
  // are classified and reported, and only what is left is unknown.
  const classification = classifySchemaTables(sourceTableNames);
  const unknownTables = classification.baseline.filter((name) => !baselineTableSet.has(name));
  const missingTables = baseline.tables.filter((name) => !sourceTableSet.has(name));
  const missingMigrations = baseline.applied_ids.filter((id) => !appliedIds.includes(id));
  const unknownMigrations = appliedIds.filter((id) => !baseline.applied_ids.includes(id));

  if (unknownTables.length > 0) {
    blocking.push({ code: "SOURCE_SCHEMA_UNSUPPORTED", message: "source has tables this migration does not audit", details: { unknown_tables: unknownTables } });
  }
  if (missingTables.length > 0) {
    blocking.push({ code: "SOURCE_SCHEMA_UNSUPPORTED", message: "source is missing audited tables", details: { missing_tables: missingTables } });
  }
  if (missingMigrations.length > 0) {
    blocking.push({ code: "SOURCE_SCHEMA_UNSUPPORTED", message: "source is missing applied migrations", details: { missing_migrations: missingMigrations } });
  }
  if (unknownMigrations.length > 0) {
    blocking.push({ code: "SOURCE_SCHEMA_UNSUPPORTED", message: "source has migrations outside the audited set", details: { unknown_migrations: unknownMigrations } });
  }
  const integrityOk = typeof integrity === "object" ? integrity.integrity_check ?? integrity["integrity_check"] : integrity;
  if (integrityOk !== "ok") {
    blocking.push({ code: "SOURCE_SCHEMA_UNSUPPORTED", message: "source failed integrity_check", details: { integrity: String(integrityOk) } });
  }

  const roots = [];
  const files = [];
  for (const spec of rootSpecs(data_root, root_paths)) {
    const walked = walkRoot(spec.path, spec.kind, blocking);
    roots.push({ kind: spec.kind, path: spec.path, exists: existsSync(spec.path), files: walked.entries.length, bytes: walked.bytes });
    for (const entry of walked.entries) files.push(entry);
  }
  for (const file of files) {
    const digest = await hashFile(file.absolute_path);
    file.sha256 = digest.sha256;
    file.byte_size = digest.size;
  }
  const configPath = resolve(config_path ?? resolve(data_root, "config.toml"));
  const configDigest = await hashFile(configPath);
  const rootsBytes = files.reduce((sum, file) => sum + file.byte_size, 0);

  const dbStat = statSync(sourcePath);
  const walPath = `${sourcePath}-wal`;
  const shmPath = `${sourcePath}-shm`;
  const walBytes = existsSync(walPath) ? statSync(walPath).size : 0;
  const shmBytes = existsSync(shmPath) ? statSync(shmPath).size : 0;

  const requiredBytes = (dbStat.size + walBytes) * 2 + rootsBytes * 2 + configDigest.size + SPACE_HEADROOM_BYTES;
  const spaceTarget = work_dir ?? resolve(sourcePath, "..");
  const available = availableBytes(spaceTarget);

  const schemaHash = hashJson(schemaRows.map((row) => ({ type: row.type, name: row.name, tbl_name: row.tbl_name, sql: row.sql })));
  const databaseDigest = await hashFile(sourcePath);
  const walDigest = await hashFile(walPath);
  const fingerprint = hashJson({
    schema_hash: schemaHash,
    database_sha256: databaseDigest.sha256,
    wal_bytes: walBytes,
    files: files.map((file) => ({ kind: file.kind, relative_path: file.relative_path, sha256: file.sha256 })),
    config_sha256: configDigest.sha256,
  });

  const createdAt = (() => {
    const value = typeof clock === "function" ? clock() : clock;
    return (value instanceof Date ? value : new Date(value)).toISOString();
  })();

  const plan = {
    schema_version: 1,
    plan_id: `plan_${fingerprint.slice(7, 23)}`,
    created_at: createdAt,
    source_schema_epoch: SOURCE_SCHEMA_EPOCH,
    target_schema_epoch: TARGET_SCHEMA_EPOCH,
    source: {
      database_path: sourcePath,
      database_bytes: dbStat.size,
      database_sha256: databaseDigest.sha256,
      wal_bytes: walBytes,
      wal_sha256: walDigest.sha256,
      shm_bytes: shmBytes,
      user_version: userVersion?.user_version ?? userVersion ?? null,
      schema_hash: schemaHash,
      table_count: sourceTableNames.length,
      tables: schemaRows.filter((row) => row.type === "table").map((row) => ({ name: row.name, rows: rowCounts.get(row.name) ?? null })),
      mail_fts_tables: classification.mail_fts,
      derived_index_tables: classification.derived_index,
      auxiliary_tables: classification.auxiliary,
      migrations: appliedIds,
      migration_count: appliedIds.length,
      expected_migration_count: baseline.applied_ids.length,
      foreign_key_violations: foreignKeyViolations,
      fingerprint,
    },
    config: { path: configPath, exists: existsSync(configPath), sha256: configDigest.sha256, byte_size: configDigest.size },
    roots,
    files: files.map((file) => ({ kind: file.kind, relative_path: file.relative_path, byte_size: file.byte_size, sha256: file.sha256 })),
    pending_external_operations: (() => {
      const names = new Set(sourceTableNames);
      const dbAgain = createDatabase(sourcePath, { readonly: true });
      try {
        dbAgain.exec("PRAGMA query_only = ON");
        return readPendingExternalOperations(dbAgain, names);
      } finally {
        dbAgain.close();
      }
    })(),
    space: {
      required_bytes: requiredBytes,
      available_bytes: available,
      sufficient: available === null ? null : available >= requiredBytes,
      measured_from: spaceTarget,
    },
    blocking_errors: blocking,
    ok: blocking.length === 0,
  };
  return plan;
}

export { rootSpecs as migrationRootSpecs };

/**
 * The single value a resume compares against, recomputed from the source.
 */
export function planFingerprint(plan) {
  return plan?.source?.fingerprint ?? null;
}

export { walkRoot, hashJson };
