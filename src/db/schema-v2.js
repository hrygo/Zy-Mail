/**
 * Schema epoch 2: seven knowledge tables in place of thirty-eight.
 *
 * The epoch lives in SQLite's own `user_version` rather than in a table. That is
 * not tidiness -- the whole claim of this schema is that the database holds 51
 * ordinary tables, and a table whose only job is to record which epoch the
 * database is would make that 52 and hand every later count a special case.
 *
 * The second job here is refusing the wrong question. A V1 binary pointed at a
 * V2 database must fail loudly rather than helpfully: the V1 repair chain knows
 * how to recreate the candidate and shadow tables, and a
 * silent "migration pending" would put thirty-eight tables straight back. So V2
 * writes an epoch marker into `schema_migrations`, which the V1 chain reports as
 * an unknown migration, and refuses to apply anything.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SCHEMA_EPOCH_V1 = 1;
export const SCHEMA_EPOCH_V2 = 2;

/**
 * The row V2 writes into `schema_migrations`.
 *
 * It is deliberately not one of the V1 migration ids. The V1 chain treats an id
 * it does not recognise as an unknown migration and stops, which is exactly the
 * behaviour an old binary must have when it opens a database it does not
 * understand.
 */
export const SCHEMA_V2_MIGRATION_ID = "epoch-2-knowledge-v2";

export const SCHEMA_V2_SQL_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "schema-v2.sql",
);

/** The seven tables that replaced the thirty-eight. */
export const KNOWLEDGE_V2_TABLES = Object.freeze([
  "knowledge_entries",
  "knowledge_revisions",
  "knowledge_sources",
  "knowledge_terms",
  "workspace_events",
  "workspace_operations",
  "workspace_resources",
]);

export const SCHEMA_V2_TABLE_COUNT = 51;

/**
 * The mail full-text index is the one derived index epoch 2 keeps.
 *
 * It is not part of the baseline: `zy-mail search-index rebuild` creates it on
 * demand, it can be dropped again, and the V1 era had the same arrangement. That
 * makes it the single family of extra tables a healthy V2 database may hold, so
 * the verifier names it explicitly instead of either rejecting every virtual
 * table (which would call a supported state broken) or ignoring unknown tables
 * (which would let a resurrection ride in beside it).
 */
export const MAIL_FTS_TABLE_PATTERN_SOURCE = "^emails_fts(?:_(?:config|content|data|docsize|idx))?$";
export const MAIL_FTS_TABLE = new RegExp(MAIL_FTS_TABLE_PATTERN_SOURCE);

/**
 * The derived-index families a legacy database may hold.
 *
 * A real 1.17.x database is not the audited snapshot: the mail index is built
 * on demand, and older builds also left `evidence_fts` and `knowledge_fts`
 * behind. Those are derived data -- they are rebuilt from the rows that
 * survive, never migrated as rows of their own -- so the migration recognises
 * the whole family by shape rather than by an enumerated list that a future
 * index would silently fall outside of.
 */
export const DERIVED_INDEX_TABLE_PATTERN_SOURCE = "^[A-Za-z0-9_]+_fts(?:_(?:config|content|data|docsize|idx))?$";
export const DERIVED_INDEX_TABLE = new RegExp(DERIVED_INDEX_TABLE_PATTERN_SOURCE);

/**
 * Runtime auxiliaries: tables a feature creates the first time it needs them.
 *
 * They are neither part of the 51-table baseline nor derived indexes.
 * `oab_contacts` is the enterprise directory cache -- written by
 * `zy-mail sync-contacts` and by the WebUI background sync -- so a database may
 * hold it or not: a fresh install has no such table until the first sync.
 * Counting it inside the 51 would make the reduction claim depend on whether a
 * cache happened to exist, so it is classified and reported separately.
 */
export const AUXILIARY_TABLE_NAMES = Object.freeze(["oab_contacts"]);

export const V2_INCREMENTAL_TABLES = Object.freeze({
  "v2-003-daily-reports": Object.freeze(["daily_reports", "daily_report_emails"]),
  "v2-005-priority-rule-history": Object.freeze(["priority_rule_history_receipts"]),
  "v2-006-agent-handoff-runtime": Object.freeze([
    "agent_connections",
    "agent_runs",
    "agent_run_events",
    "agent_run_turns",
    "agent_run_artifacts",
  ]),
});

export function isAuxiliaryTable(name) {
  return AUXILIARY_TABLE_NAMES.includes(name);
}

/**
 * Only tables owned by a V2 incremental migration already recorded in
 * `schema_migrations` are separated from the 51-table baseline count; an
 * unrecorded sidecar table still fails baseline validation.
 */
export function appliedV2IncrementalTables(db) {
  const result = new Set();
  if (!tableExists(db, "schema_migrations")) return result;
  const rows = db.prepare("SELECT id FROM schema_migrations").all();
  for (const row of rows) {
    const owned = V2_INCREMENTAL_TABLES[row.id];
    if (!owned) continue;
    for (const table of owned) result.add(table);
  }
  return result;
}

/**
 * Which of these tables are the V2 baseline, and which are something else.
 *
 * The buckets are deliberately distinct. Mail FTS is the one derived index a
 * healthy V2 database expects; `derived_index` names the legacy indexes the
 * migration must drop rather than carry; `auxiliary` names runtime caches
 * that may exist on either side of the switch; `incremental` holds tables
 * created by recorded post-baseline V2 migrations.
 */
export function classifySchemaTables(names, { incrementalTables = new Set() } = {}) {
  const result = { baseline: [], mail_fts: [], derived_index: [], auxiliary: [], incremental: [] };
  for (const name of names) {
    if (MAIL_FTS_TABLE.test(name)) result.mail_fts.push(name);
    else if (isAuxiliaryTable(name)) result.auxiliary.push(name);
    else if (incrementalTables.has(name)) result.incremental.push(name);
    else if (DERIVED_INDEX_TABLE.test(name)) result.derived_index.push(name);
    else result.baseline.push(name);
  }
  return result;
}

let cachedSql = null;

export function schemaV2Sql() {
  if (cachedSql === null) cachedSql = readFileSync(SCHEMA_V2_SQL_PATH, "utf8").replace(/\r\n/g, "\n");
  return cachedSql;
}

/**
 * The build-computed checksum of the schema file.
 *
 * Computed, never transcribed. A hard-coded digest is a claim that somebody
 * re-checked by hand, and the one thing it cannot detect is the file being
 * edited afterwards without the digest being updated with it.
 */
export function schemaV2Checksum() {
  return `sha256:${createHash("sha256").update(schemaV2Sql()).digest("hex")}`;
}

function tableExists(db, name) {
  return Boolean(db.prepare(
    "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(name));
}

/**
 * Which schema this database holds, without assuming either.
 *
 * `empty` is separated from `v1` on purpose: an absent database is not a legacy
 * one, and reporting MIGRATION_REQUIRED to a fresh install would be the sort of
 * error that gets "fixed" by deleting the check.
 */
export function readSchemaState(db) {
  const row = db.prepare("PRAGMA user_version").get();
  const userVersion = Number(row?.user_version ?? 0);
  if (userVersion > SCHEMA_EPOCH_V2) {
    return { epoch: userVersion, state: "future", user_version: userVersion };
  }
  if (userVersion === SCHEMA_EPOCH_V2) {
    return { epoch: SCHEMA_EPOCH_V2, state: "v2", user_version: userVersion };
  }
  if (userVersion !== 0) return { epoch: userVersion, state: "unknown", user_version: userVersion };
  const legacy = tableExists(db, "schema_migrations") || tableExists(db, "emails");
  if (legacy) return { epoch: SCHEMA_EPOCH_V1, state: "v1", user_version: userVersion };
  const nonempty = db.prepare("SELECT 1 FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get();
  return { epoch: 0, state: nonempty ? "unknown" : "empty", user_version: userVersion };
}

export function schemaV2Error(code, message, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

/**
 * Build a V2 database.
 *
 * The whole file runs in one transaction with `user_version` set inside it, so
 * a database is never left stamped as V2 without the tables, or holding the
 * tables while still claiming to be V1.
 */
export function createSchemaV2(db, { appVersion = "unknown", now = null } = {}) {
  const appliedAt = now instanceof Date ? now.toISOString() : (now ? String(now) : new Date().toISOString());
  const checksum = schemaV2Checksum();
  db.transaction(() => {
    db.exec(schemaV2Sql());
    // Not a bound parameter: SQLite does not accept one in a PRAGMA assignment.
    // The value is a module constant, so interpolating it is safe by
    // construction rather than by escaping.
    db.exec(`PRAGMA user_version = ${SCHEMA_EPOCH_V2}`);
    db.prepare(
      "INSERT OR REPLACE INTO schema_migrations (id, applied_at, checksum, app_version) VALUES (?, ?, ?, ?)",
    ).run(SCHEMA_V2_MIGRATION_ID, appliedAt, checksum, String(appVersion));
  })();
  return { epoch: SCHEMA_EPOCH_V2, checksum, applied_at: appliedAt };
}

function objects(db, type) {
  return db.prepare(
    "SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%'",
  ).all(type).map((row) => row.name);
}

/** The classification of one database's tables, for callers that check counts. */
export function v2TableCounts(db) {
  return classifySchemaTables(objects(db, "table"), {
    incrementalTables: appliedV2IncrementalTables(db),
  });
}

/**
 * Check a database against what V2 claims to be.
 *
 * The counts are the acceptance criteria, so they are asserted here rather than
 * left to a reader of the DDL: 51 baseline tables, all seven knowledge tables
 * present, and no virtual table outside the mail index -- a shadow FTS index
 * would make the reduction a lie while still counting 51 names.
 *
 * The count is taken over the baseline bucket only. Mail FTS and the runtime
 * auxiliaries (`oab_contacts`) have their own lifetimes, and a database without
 * either is as valid as one with both.
 */
export function verifySchemaV2(db) {
  const problems = [];
  const state = readSchemaState(db);
  if (state.state !== "v2") problems.push(`schema epoch is ${state.state}, expected v2`);

  const tables = objects(db, "table");
  const classification = classifySchemaTables(tables, {
    incrementalTables: appliedV2IncrementalTables(db),
  });
  const baselineTables = classification.baseline;
  if (baselineTables.length !== SCHEMA_V2_TABLE_COUNT) {
    problems.push(`expected ${SCHEMA_V2_TABLE_COUNT} ordinary tables, found ${baselineTables.length}`);
  }
  for (const name of KNOWLEDGE_V2_TABLES) {
    if (!tables.includes(name)) problems.push(`missing knowledge table ${name}`);
  }

  const shadow = db.prepare(
    "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND UPPER(sql) LIKE '%VIRTUAL TABLE%'",
  ).all();
  const unexpectedShadow = shadow.filter((entry) => !MAIL_FTS_TABLE.test(entry.name));
  if (unexpectedShadow.length > 0) {
    problems.push(`virtual tables present: ${unexpectedShadow.map((entry) => entry.name).join(", ")}`);
  }

  const views = db.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'view'").get();
  if (Number(views.count) > 0) problems.push(`unexpected views: ${views.count}`);

  return {
    ok: problems.length === 0,
    problems,
    tables: baselineTables.length,
    mail_fts_tables: classification.mail_fts,
    auxiliary_tables: classification.auxiliary,
    incremental_tables: classification.incremental,
    derived_index_tables: classification.derived_index,
    state,
  };
}

export function assertSchemaV2(db) {
  const result = verifySchemaV2(db);
  if (!result.ok) {
    throw schemaV2Error("MIGRATION_REQUIRED", `Database is not a valid knowledge V2 schema: ${result.problems[0]}`, {
      problems: result.problems,
    });
  }
  return result;
}
