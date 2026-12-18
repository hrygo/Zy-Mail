import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createDatabase } from "../driver.js";
import { paths } from "../../paths.js";
import { backupDatabase } from "./backup.js";
import { migrationDefinitions } from "./definitions.js";
import { acquireMaintenanceLock, releaseMaintenanceLock } from "../../services/maintenance-lock.js";
import { SCHEMA_V2_MIGRATION_ID, createSchemaV2, readSchemaState, verifySchemaV2 } from "../schema-v2.js";
import { runV2Migrations, v2MigrationDefinitions, v2MigrationState } from "../../upgrade/v2.js";

const MIGRATION_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    id TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL,
    checksum TEXT NOT NULL,
    app_version TEXT NOT NULL
  )
`;

function isMigrationTablePresent(db) {
  return Boolean(db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get());
}

function normalizeNow(value) {
  return value instanceof Date ? value.toISOString() : (value ? String(value) : new Date().toISOString());
}

function rowEstimate(db) {
  try {
    return Number(db.prepare("SELECT COUNT(*) AS count FROM emails").get().count || 0);
  } catch {
    return 0;
  }
}

function validateDefinitions(definitions) {
  const seen = new Set();
  for (const definition of definitions) {
    if (!definition?.id || seen.has(definition.id)) throw new Error("Duplicate or missing migration id");
    if (typeof definition.up !== "function" || typeof definition.verify !== "function") {
      throw new Error(`Migration ${definition.id} is missing up/verify functions`);
    }
    if (!/^sha256:[a-f0-9]{64}$/i.test(String(definition.checksum || ""))) {
      throw new Error(`Migration ${definition.id} is missing a valid checksum`);
    }
    const legacyChecksums = definition.legacy_checksums || [];
    if (!Array.isArray(legacyChecksums)
      || legacyChecksums.some((checksum) => !/^sha256:[a-f0-9]{64}$/i.test(String(checksum || "")))) {
      throw new Error(`Migration ${definition.id} has invalid legacy checksums`);
    }
    seen.add(definition.id);
  }
}

function checksumKind(definition, recordedChecksum) {
  if (recordedChecksum === definition.checksum) return "current";
  if ((definition.legacy_checksums || []).includes(recordedChecksum)) return "legacy";
  return null;
}

function appliedRows(db) {
  if (!isMigrationTablePresent(db)) return [];
  return db.prepare("SELECT id, applied_at, checksum, app_version FROM schema_migrations ORDER BY rowid").all();
}

function verificationResult(definition, result, alreadyApplied = false) {
  if (result === true || result === undefined) return { id: definition.id, ok: true, already_applied: alreadyApplied };
  return { id: definition.id, ok: Boolean(result.ok), already_applied: alreadyApplied, ...result };
}

function verifySafely(definition, db, alreadyApplied = false) {
  try {
    return verificationResult(definition, definition.verify(db), alreadyApplied);
  } catch (error) {
    return {
      id: definition.id,
      ok: false,
      already_applied: alreadyApplied,
      error: String(error?.message || error).slice(0, 240),
    };
  }
}

function migrationError(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

/** Shape of a `--dry-run` report for a database that has no schema yet. */
function freshSchemaDryRunReport(appVersion) {
  const ids = [SCHEMA_V2_MIGRATION_ID, ...v2MigrationDefinitions().map(({ id }) => id)];
  return {
    schema_version: 2,
    app_version: String(appVersion),
    dry_run: true,
    candidates: ids.map((id) => ({ id, estimated_rows: 0 })),
    pending_ids: ids,
    repair_ids: [],
    legacy_checksum_ids: [],
    applied_ids: [],
    repaired_ids: [],
    verification: [],
    backup_path: null,
    backup_manifest: null,
    side_effects: ids.map((id) => `would_apply:${id}`),
    epoch: 2,
  };
}

/**
 * A database with no schema at all is a fresh install, and a fresh install is
 * born as epoch 2.
 *
 * The V1 chain is not a runtime path any more. It survives only as the offline
 * migration's description of where an existing database came from; running it
 * here would create thirty-eight tables that the very next step has to delete,
 * and would make every new install pay the cost this epoch exists to remove.
 */
function initialiseSchemaV2(db, { appVersion = "unknown", dryRun = false, now = null } = {}) {
  if (dryRun) return freshSchemaDryRunReport(appVersion);
  const persistent = Boolean(db?.path && !String(db.path).startsWith(":"));
  let increments;
  if (persistent) {
    acquireMaintenanceLock({ label: "create schema epoch 2", retry: 3 });
  }
  try {
    createSchemaV2(db, { appVersion, now });
    seedFreshInstallRows(db, now);
    increments = runV2Migrations(db, { appVersion, now });
  } finally {
    if (persistent) releaseMaintenanceLock();
  }
  const baseline = schemaV2Report(db, appVersion, { created: true });
  return { ...baseline, candidates: increments.candidates,
    pending_ids: increments.pending_ids,
    applied_ids: [...baseline.applied_ids, ...increments.applied_ids],
    verification: [...baseline.verification, ...increments.verification.filter(({ id }) => id !== SCHEMA_V2_MIGRATION_ID)],
    side_effects: [...baseline.side_effects, ...increments.side_effects] };
}

/**
 * The rows a new installation owes the runtime.
 *
 * The V1 chain seeded both pipeline cursors inside migration
 * `003-local-pipeline-state`. Epoch 2's baseline is DDL only, so a fresh
 * install would otherwise fail its first patrol with "Pipeline cursor is not
 * initialized" -- a difference between a new install and a migrated one that
 * the epoch must not have.
 *
 * `agent_query_generation` is the same shape of gap from migration
 * `028-agent-query-generation`: the table is DDL in the baseline, the
 * `mail_search` row is the counter every mail-search cursor is bound to, and
 * the bump triggers no-op without it. A fresh install that skipped the row
 * would answer a pageable search differently from a migrated one.
 *
 * It lives on the fresh-install path rather than in `schema-v2.sql` because
 * the offline import builds its staging database from the same schema and then
 * copies the source's own cursors; seeding there would collide with the rows
 * the import is carrying over.
 */
function seedFreshInstallRows(db, now = null) {
  const timestamp = now instanceof Date
    ? now.toISOString()
    : (now ? String(now) : new Date().toISOString());
  const seed = db.prepare(`
    INSERT INTO pipeline_cursors (pipeline, committed_index, updated_at)
    VALUES (?, 0, ?)
    ON CONFLICT(pipeline) DO NOTHING
  `);
  seed.run("patrol", timestamp);
  seed.run("daily", timestamp);
  db.prepare(`
    INSERT INTO agent_query_generation (scope, generation)
    VALUES ('mail_search', 1)
    ON CONFLICT(scope) DO NOTHING
  `).run();
}

/**
 * Apply ordered, checksum-protected local schema/data migrations. Every
 * migration body and its verification run inside one SQLite transaction.
 */
export function runMigrationsUnlocked(db, {
  appVersion = "unknown",
  dryRun = false,
  backupRoot = undefined,
  now = null,
  definitions = migrationDefinitions(),
} = {}) {
  validateDefinitions(definitions);
  const applied = appliedRows(db);
  const byId = new Map(applied.map((row) => [row.id, row]));
  const known = new Set(definitions.map((definition) => definition.id));
  for (const row of applied) {
    if (!known.has(row.id)) throw migrationError("UNKNOWN_MIGRATION", `Database contains unknown migration: ${row.id}`, { migrationId: row.id });
  }
  const legacyChecksumIds = [];
  for (const definition of definitions) {
    const row = byId.get(definition.id);
    const kind = row ? checksumKind(definition, row.checksum) : null;
    if (kind === "legacy") legacyChecksumIds.push(definition.id);
    if (row && !kind) {
      throw migrationError("MIGRATION_CHECKSUM_MISMATCH", `Migration checksum mismatch: ${definition.id}`, {
        migrationId: definition.id,
        recordedChecksum: row.checksum,
        expectedChecksum: definition.checksum,
      });
    }
  }

  const pending = definitions.filter((definition) => !byId.has(definition.id));
  const repairs = definitions.filter((definition) => byId.has(definition.id)
    && !verifySafely(definition, db, true).ok);
  const report = {
    schema_version: 1,
    app_version: String(appVersion),
    dry_run: Boolean(dryRun),
    candidates: definitions.map((definition) => ({ id: definition.id, estimated_rows: rowEstimate(db) })),
    pending_ids: pending.map((definition) => definition.id),
    repair_ids: repairs.map((definition) => definition.id),
    legacy_checksum_ids: legacyChecksumIds,
    applied_ids: [],
    repaired_ids: [],
    verification: [],
    backup_path: null,
    backup_manifest: null,
    side_effects: [],
  };

  if (dryRun) {
    report.side_effects = pending.map((definition) => `would_apply:${definition.id}`);
    report.side_effects.push(...repairs.map((definition) => `would_repair:${definition.id}`));
    return report;
  }

  if (pending.length === 0 && repairs.length === 0) {
    for (const definition of definitions) {
      const verification = verifySafely(definition, db, true);
      if (!verification.ok) throw migrationError("MIGRATION_VERIFY_FAILED", `Migration verification failed: ${definition.id}`, { migrationId: definition.id, verification });
      report.verification.push(verification);
    }
    return report;
  }

  // Back up before creating the metadata table or applying the first pending
  // migration. In-memory databases have no durable source to back up.
  const backupRequested = backupRoot !== undefined;
  const isApplicationDatabase = db?.path && !String(db.path).startsWith(":")
    && resolve(String(db.path)) === resolve(paths.db);
  if (db?.path && !String(db.path).startsWith(":") && (backupRequested || isApplicationDatabase)) {
    const backup = backupDatabase({ dbPath: db.path, backupRoot: backupRoot ?? paths.migrationBackups });
    report.backup_path = backup.path;
    report.backup_manifest = backup.manifest;
    report.side_effects.push("database_backup");
  }

  db.exec(MIGRATION_TABLE_SQL);
  const appliedAt = normalizeNow(now);
  for (const definition of definitions.filter((candidate) => repairs.includes(candidate) || pending.includes(candidate))) {
    db.transaction(() => {
      definition.up(db);
      const result = definition.verify(db);
      const verification = verificationResult(definition, result, false);
      if (!verification.ok) {
        throw migrationError("MIGRATION_VERIFY_FAILED", `Migration verification failed: ${definition.id}`, {
          migrationId: definition.id,
          verification,
        });
      }
      if (pending.includes(definition)) {
        db.prepare("INSERT INTO schema_migrations (id, applied_at, checksum, app_version) VALUES (?, ?, ?, ?)")
          .run(definition.id, appliedAt, definition.checksum, String(appVersion));
      }
      report.verification.push(verification);
    })();
    if (pending.includes(definition)) {
      report.applied_ids.push(definition.id);
      report.side_effects.push(`migration:${definition.id}`);
    } else {
      report.repaired_ids.push(definition.id);
      report.side_effects[report.side_effects.length] = `repair:${definition.id}`;
    }
  }
  return report;
}

/**
 * What `runMigrations` answers on a V2 database.
 *
 * Deliberately shaped like the V1 report so every caller keeps working, and
 * deliberately carrying the V1 chain's empty lists: nothing here is pending,
 * because the V1 chain is not the thing that maintains a V2 database.
 */
function schemaV2Report(db, appVersion, { created = false } = {}) {
  const verification = verifySchemaV2(db);
  return {
    schema_version: 2,
    app_version: String(appVersion),
    dry_run: false,
    candidates: [],
    pending_ids: [],
    repair_ids: [],
    legacy_checksum_ids: [],
    // Creating a fresh install is a write, and `zy-mail migrate` decides
    // "applied" from this list. Reporting the epoch-2 baseline here is what
    // makes a new install report `MIGRATION_APPLIED` with `local_write: true`
    // instead of claiming it changed nothing after building the schema.
    applied_ids: created ? [SCHEMA_V2_MIGRATION_ID] : [],
    repaired_ids: [],
    verification: [{
      id: SCHEMA_V2_MIGRATION_ID,
      ok: verification.ok,
      already_applied: !created,
      ...(verification.ok ? {} : { problems: verification.problems }),
    }],
    backup_path: null,
    backup_manifest: null,
    side_effects: created ? [`migration:${SCHEMA_V2_MIGRATION_ID}`] : [],
    epoch: 2,
  };
}

/**
 * A migration must not race WebUI or pipeline writes. The lock is skipped for
 * dry-runs and in-memory tests, and is re-entrant so callers may hold it while
 * using this lower-level runner.
 *
 * A fully-current schema requires no write and must not take the maintenance
 * lock, otherwise read-only CLI commands race a live WebUI owner and fail
 * spuriously. We therefore probe read-only first and only acquire the lock
 * when a pending migration or repair actually needs to be applied.
 */
export function runMigrations(db, options = {}) {
  // The epoch is checked before anything else. A V2 database never reaches the
  // V1 chain, and an empty database is created as V2 rather than as the shape
  // this epoch exists to delete.
  const schema = readSchemaState(db);
  if (schema.state === "future" || schema.state === "unknown") {
    throw migrationError(schema.state === "future" ? "UPGRADE_SCHEMA_NEWER" : "UPGRADE_SOURCE_CONFLICT",
      "Database schema is not an application schema this runtime can initialize",
      { schema_state: schema.state, epoch: schema.epoch });
  }
  if (schema.state === "v2") {
    // `definitions` belongs to the frozen V1 runner's injection interface.
    // A V2 database always uses its independently registered incremental chain.
    const v2Options = { ...options };
    delete v2Options.definitions;
    const state = v2MigrationState(db);
    if (!options.dryRun && state.pending_ids.length && db?.path && !String(db.path).startsWith(":")) {
      acquireMaintenanceLock({ label: "migrate schema epoch 2", retry: 3 });
      try { return runV2Migrations(db, v2Options); } finally { releaseMaintenanceLock(); }
    }
    return runV2Migrations(db, v2Options);
  }
  if (schema.state !== "v1") return initialiseSchemaV2(db, options);

  // A durable V1 database is an install that has not migrated yet. The runtime
  // refuses it in both directions: it neither repairs the V1 shape nor opens it
  // for business writes. `--dry-run` still answers, because an operator asking
  // "what would happen" must get a report rather than an exception.
  const persistent = Boolean(db?.path && !String(db.path).startsWith(":"));
  if (persistent) {
    const probe = runMigrationsUnlocked(db, { ...options, dryRun: true });
    if (options.dryRun) {
      return {
        ...probe,
        schema_state: schema.state,
        epoch: schema.epoch,
        migration_required: true,
        next_action: "run_migration",
      };
    }
    throw migrationError(
      "MIGRATION_REQUIRED",
      "Database uses the V1 schema; run the authorized knowledge V2 migration instead of the V1 repair chain",
      {
        schema_state: schema.state,
        pending_ids: probe.pending_ids,
        repair_ids: probe.repair_ids,
        next_action: "run_migration",
      },
    );
  }
  // Only a scratch database reaches the V1 chain now. It exists for tests and
  // for probes that need the old shape on purpose; no application path creates
  // or repairs one.
  return runMigrationsUnlocked(db, options);
}

export function migrationReportDigest(report) {
  return `sha256:${createHash("sha256").update(JSON.stringify(report)).digest("hex")}`;
}

/**
 * Derive schema readiness from an already-open handle.
 *
 * Split out so a caller that has a connection in hand does not open a second
 * one to ask the same question. Opening SQLite is not free, and a read-only
 * command that opens two connections pays for it on every invocation.
 *
 * Three answers matter to the running application, and they are answered from
 * `user_version` alone: `current` (epoch 2), `migration_required` (a durable V1
 * database waiting for the authorized offline migration) and `not_initialized`
 * (nothing has been created yet). Passing `definitions` is the one way to ask
 * the narrower legacy question -- which V1 migrations were applied, whether a
 * checksum drifted -- and it is used by the legacy chain's own tests and the
 * boundary validator, never by a runtime caller.
 */
export function migrationStateFrom(db, definitions = null) {
  const schema = readSchemaState(db);
  if (schema.state === "future" || schema.state === "unknown") {
    return {
      status: schema.state === "future" ? "schema_newer" : "unknown_schema",
      code: schema.state === "future" ? "UPGRADE_SCHEMA_NEWER" : "UPGRADE_SOURCE_CONFLICT",
      epoch: schema.epoch, applied_ids: [], pending_ids: [], checksum_mismatch_ids: [],
      unknown_ids: [], legacy_checksum_ids: [],
    };
  }
  if (schema.state === "v2") {
    return v2MigrationState(db);
  }
  if (!definitions) {
    return {
      status: schema.state === "empty" ? "not_initialized" : "migration_required",
      epoch: schema.epoch,
      applied_ids: [],
      pending_ids: [],
      checksum_mismatch_ids: [],
      unknown_ids: [],
      legacy_checksum_ids: [],
      ...(schema.state === "empty" ? {} : { next_action: "run_migration" }),
    };
  }
  const applied = appliedRows(db);
  const byId = new Map(applied.map((row) => [row.id, row]));
  const known = new Set(definitions.map((definition) => definition.id));
  const unknown = applied.filter((row) => !known.has(row.id)).map((row) => row.id);
  const mismatches = definitions
    .filter((definition) => byId.has(definition.id) && !checksumKind(definition, byId.get(definition.id).checksum))
    .map((definition) => definition.id);
  const legacyChecksumIds = definitions
    .filter((definition) => byId.has(definition.id) && checksumKind(definition, byId.get(definition.id).checksum) === "legacy")
    .map((definition) => definition.id);
  const pending = definitions.filter((definition) => !byId.has(definition.id)).map((definition) => definition.id);
  return {
    status: unknown.length > 0 ? "unknown_migration" : mismatches.length > 0 ? "checksum_mismatch" : pending.length > 0 ? "pending" : "current",
    epoch: schema.epoch,
    applied_ids: applied.map((row) => row.id),
    pending_ids: pending,
    checksum_mismatch_ids: mismatches,
    unknown_ids: unknown,
    legacy_checksum_ids: legacyChecksumIds,
  };
}

/**
 * Read schema readiness without opening the writable application handle.
 *
 * `definitions` is optional and exists for the legacy chain's boundary checks;
 * the default answer is the epoch-level one the application needs.
 */
export function readMigrationState({ dbPath = paths.db, definitions = null } = {}) {
  const empty = {
    status: "not_initialized",
    applied_ids: [],
    pending_ids: [],
    checksum_mismatch_ids: [],
    unknown_ids: [],
    legacy_checksum_ids: [],
  };
  if (!dbPath || String(dbPath).startsWith(":") || !existsSync(dbPath)) return empty;

  let db;
  try {
    db = createDatabase(dbPath, { readonly: true });
    return migrationStateFrom(db, definitions);
  } catch {
    return {
      status: "unavailable",
      applied_ids: [],
      pending_ids: [],
      checksum_mismatch_ids: [],
      unknown_ids: [],
      legacy_checksum_ids: [],
    };
  } finally {
    try { db?.close(); } catch {}
  }
}
