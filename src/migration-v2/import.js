/**
 * Phase D: load the transformed rows into a brand new 51-table database.
 *
 * The import writes a *staging* file and nothing else, and it never opens the
 * source database: everything it inserts comes from the export and the
 * transformed rows. "A crashed import must not touch the original" is therefore
 * not a promise this code has to keep carefully -- it is a property of the
 * input it was given, and the tests assert the source bytes are unchanged.
 *
 * Four details are load-bearing.
 *
 * - Foreign keys stay on. The schema has cycles it cannot order away (a draft
 *   and its current revision point at each other; so do two related entries),
 *   so each group is inserted inside a transaction with `defer_foreign_keys`
 *   and every relationship is checked with `PRAGMA foreign_key_check` before
 *   the commit that would have rejected it anyway. Turning `foreign_keys` off
 *   is never the strategy, and the manifest records that it was on.
 * - Knowledge rows commit per entry. An entry and the revision it names are one
 *   aggregate, so a crash between them cannot leave the dangling half the
 *   Runbook forbids.
 * - The staging file is built under a temporary name and renamed into place
 *   only once it is complete, so the published path is never a half-imported
 *   database and a crash leaves no staging file at all.
 * - Core rows are read from the raw archive, not from `target/`, because the
 *   transform deliberately leaves the 43 unchanged core tables as they were
 *   exported. The one core table it does rewrite -- `attachments`, whose
 *   `source_id` becomes `source_version_id` -- is read from `target/`.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { createInterface } from "node:readline";
import { resolve } from "node:path";

import { createDatabase } from "../db/driver.js";
import { createAuxiliaryTables } from "../db/auxiliary-tables.js";
import {
  SCHEMA_V2_MIGRATION_ID,
  SCHEMA_V2_TABLE_COUNT,
  createSchemaV2,
  isAuxiliaryTable,
  readSchemaState,
  schemaV2Checksum,
  v2TableCounts,
  verifySchemaV2,
} from "../db/schema-v2.js";
import { replacePath } from "../install/atomic.js";
import { MigrationError } from "./errors.js";
import { decodeValue } from "./export.js";
import { atomicWriteJson } from "./journal.js";
import { requireDisposition } from "./mappers/index.js";

export const STAGING_FILE = "staging.db";
export const IMPORT_MANIFEST_FILE = "import-manifest.json";
export const IMPORT_BLOCKERS_FILE = "import-blockers.json";

/** The tables whose rows the transform produced, in an order foreign keys allow. */
export const TARGET_TABLE_ORDER = Object.freeze([
  "workspace_resources",
  "knowledge_sources",
  "knowledge_entries",
  "knowledge_revisions",
  "workspace_operations",
  "workspace_events",
  "attachments",
]);

/** Retained core tables the new database deliberately does not carry forward. */
export const ARCHIVED_CORE_TABLES = Object.freeze(["schema_migrations"]);

/**
 * The order the retained core tables load in.
 *
 * Foreign keys are deferred to one `foreign_key_check` at the end of the
 * group, but a BEFORE INSERT trigger is not deferred and reads the target
 * *as it is now*. Three of them cross tables: `mail_drafts` refuses a current
 * revision that is not in `mail_draft_revisions` yet,
 * `mail_approval_requests` refuses a revision the draft does not have yet, and
 * `mail_delivery_attempts` refuses an approval request that is not there yet.
 * The plan's table order is data (it comes from the export), so the load
 * orders these five explicitly and leaves everything else as it was.
 */
export const CORE_INSERT_RANK = Object.freeze({
  mail_draft_revisions: 10,
  mail_drafts: 20,
  mail_approval_requests: 30,
  mail_delivery_attempts: 40,
  mail_recall_approval_requests: 50,
});

/** Sort core tables by trigger dependency, then by name. */
export function coreInsertOrder(tables) {
  return [...tables].sort((left, right) => {
    const rank = (CORE_INSERT_RANK[left] ?? 0) - (CORE_INSERT_RANK[right] ?? 0);
    if (rank !== 0) return rank;
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

/**
 * Derived counters the load itself moves.
 *
 * The mail-search triggers bump `agent_query_generation` whenever the result
 * set changes, so inserting the exported rows bumps it past the value the
 * export recorded. The exported value is the one that describes the corpus the
 * migration was taken from, so it is restored once the load is finished.
 */
export const RESTORED_COUNTER_TABLES = Object.freeze(["agent_query_generation"]);

/** The one retained core table whose column set changes, and how. */
const COLUMN_REWRITES = Object.freeze({
  attachments: Object.freeze({
    drop: Object.freeze(["source_id"]),
    add: Object.freeze(["source_version_id"]),
  }),
});

const RESERVED_KEYS = Object.freeze(["_source_rowid", "_source_ordinal"]);

function sha256(text) {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

async function sha256File(path) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return `sha256:${digest.digest("hex")}`;
}

function nowIso(clock) {
  const value = typeof clock === "function" ? clock() : clock;
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

/**
 * The row-digest helpers are exported because Phase E verifies with the same
 * arithmetic Phase D loaded with. A verifier that re-implemented "the same"
 * tuple hash would only ever prove that two functions written a week apart
 * agree; sharing one function means a mismatch is about the data.
 */
export function quoteIdent(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

function readJsonFile(path, reason) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new MigrationError("MIGRATION_INPUT_CHANGED", null, {
      reason,
      path,
      cause: error?.code ?? "malformed_json",
    });
  }
}

/** One NDJSON file as decoded records, streamed. */
async function* readRecords(path) {
  if (!existsSync(path)) return;
  const reader = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  for await (const line of reader) {
    if (line === "") continue;
    const parsed = JSON.parse(line);
    const record = {};
    for (const [key, value] of Object.entries(parsed)) record[key] = decodeValue(value);
    yield record;
  }
}

export async function readRecordsArray(path) {
  const rows = [];
  for await (const row of readRecords(path)) rows.push(row);
  return rows;
}

export function columnsOf(db, table) {
  return db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all().map((column) => column.name);
}

export function tableExists(db, table) {
  return Boolean(db.prepare(
    "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(table));
}

export function countTables(db) {
  return db.prepare(
    "SELECT COUNT(*) AS total FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  ).get().total;
}

/**
 * A row's values, in the order the target table declares its columns.
 *
 * A key the table does not have is a schema drift between the transform and
 * the DDL, not a field to drop quietly -- the Runbook's stop condition is
 * exactly "the real schema and the code disagree and nobody handled it".
 */
function rowValues(row, columns, table) {
  const extra = Object.keys(row).filter(
    (key) => !RESERVED_KEYS.includes(key) && !columns.includes(key),
  );
  if (extra.length > 0) {
    throw new MigrationError("IMPORT_ROW_INVALID", null, { reason: "unknown_column", table, columns: extra });
  }
  return columns.map((column) => {
    if (!Object.hasOwn(row, column)) return null;
    const value = row[column];
    if (value === undefined) return null;
    if (typeof value === "bigint") return Number(value);
    if (value !== null && typeof value === "object" && !Buffer.isBuffer(value)) {
      throw new MigrationError("IMPORT_ROW_INVALID", null, { reason: "unbindable_value", table, column });
    }
    return value;
  });
}

/**
 * The digest of a whole table's content, order-independent.
 *
 * Each row is reduced to a tuple over an explicit column list, so a row that
 * moved into the wrong column hashes differently instead of matching by
 * accident. The tuples themselves are kept so a mismatch can name the first
 * pair that disagrees rather than only saying "these two tables differ".
 */
export function contentOf(columns, tuples) {
  const entries = tuples
    .map((tuple) => ({ hash: sha256(JSON.stringify(tuple)), tuple }))
    .sort((left, right) => (left.hash < right.hash ? -1 : 1));
  return {
    rows: entries.length,
    hash: sha256(entries.map((entry) => entry.hash).join("\n")),
    entries,
  };
}

export function recordsHash(table, records, columns) {
  return contentOf(columns, records.map((row) => columns.map((column) => (
    Object.hasOwn(row, column) ? row[column] ?? null : null
  ))));
}

/** The same digest, taken from what the staging database actually holds. */
export function storedHash(db, table, columns = columnsOf(db, table)) {
  const statement = db.prepare(
    `SELECT ${columns.map(quoteIdent).join(", ")} FROM ${quoteIdent(table)}`,
  );
  const tuples = [];
  for (const row of statement.iterate()) {
    tuples.push(columns.map((column) => row[column] ?? null));
  }
  return contentOf(columns, tuples);
}

export function firstDifference(expected, actual) {
  const length = Math.max(expected.entries.length, actual.entries.length);
  for (let index = 0; index < length; index += 1) {
    const left = expected.entries[index];
    const right = actual.entries[index];
    if (!left || !right || left.hash !== right.hash) {
      return { expected: left?.tuple ?? null, actual: right?.tuple ?? null };
    }
  }
  return null;
}

function insertRows(db, table, rows) {
  if (rows.length === 0) return 0;
  const columns = columnsOf(db, table);
  const statement = db.prepare(
    `INSERT INTO ${quoteIdent(table)} (${columns.map(quoteIdent).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
  );
  for (const row of rows) statement.run(...rowValues(row, columns, table));
  return rows.length;
}

function foreignKeyViolations(db, limit = 50) {
  return db.prepare("PRAGMA foreign_key_check").all().slice(0, limit).map((row) => ({
    table: row.table,
    rowid: row.rowid ?? null,
    parent: row.parent ?? null,
    fkid: row.fkid ?? null,
  }));
}

/**
 * Insert one group with every foreign key still enforced.
 *
 * `defer_foreign_keys` moves the check to the commit instead of turning it off;
 * `foreign_key_check` runs first so a violation is reported with the child and
 * parent it is about rather than as a bare "constraint failed".
 */
function runGroup(db, label, work, { check = true } = {}) {
  try {
    db.transaction(() => {
      db.exec("PRAGMA defer_foreign_keys = ON");
      const inserted = work();
      if (check) {
        const violations = foreignKeyViolations(db);
        if (violations.length > 0) {
          throw new MigrationError("IMPORT_FOREIGN_KEY_VIOLATION", null, { reason: "group", group: label, violations });
        }
      }
      return inserted;
    })();
  } catch (error) {
    if (error instanceof MigrationError) throw error;
    throw new MigrationError("IMPORT_ROW_INVALID", null, {
      reason: "group_failed",
      group: label,
      cause: String(error?.message ?? error),
    });
  }
}

/** Parents before children, so the self-reference never needs a deferred check. */
function orderByParent(rows, parentOf, { code, detail = {} }) {
  const pending = new Map(rows.map((row) => [parentKeyOf(row), row]));
  const ordered = [];
  const emitted = new Set();
  let progress = true;
  while (pending.size > 0 && progress) {
    progress = false;
    for (const [id, row] of [...pending]) {
      const parent = parentOf(row);
      if (parent === null || parent === undefined) {
        emitted.add(id);
        ordered.push(row);
        pending.delete(id);
        progress = true;
        continue;
      }
      if (emitted.has(parent)) {
        emitted.add(id);
        ordered.push(row);
        pending.delete(id);
        progress = true;
      }
    }
  }
  if (pending.size > 0) {
    throw new MigrationError(code, null, { reason: "parent_cycle", rows: [...pending.keys()], ...detail });
  }
  return ordered;
}

/** The identity a row is known by inside `orderByParent`. */
function parentKeyOf(row) {
  return row.source_version_id ?? row.entry_id ?? row.operation_id ?? row.revision_id ?? null;
}

/**
 * Validate the knowledge aggregate before it is written.
 *
 * Every check here is one the Runbook asks for by name, and doing it in
 * JavaScript means the failure names the entry instead of arriving as a bare
 * foreign-key error at commit.
 */
function planEntryAggregates(entries, revisions) {
  const revisionsByEntry = new Map();
  for (const revision of revisions) {
    const list = revisionsByEntry.get(revision.entry_id) ?? [];
    list.push(revision);
    revisionsByEntry.set(revision.entry_id, list);
  }
  const entriesById = new Map(entries.map((entry) => [entry.entry_id, entry]));
  for (const entry of entries) {
    const owned = revisionsByEntry.get(entry.entry_id) ?? [];
    if (owned.length === 0) {
      throw new MigrationError("CURRENT_REVISION_UNRESOLVED", null, { entry_id: entry.entry_id, reason: "entry_has_no_revision" });
    }
    if (!owned.some((revision) => revision.revision_id === entry.current_revision_id)) {
      throw new MigrationError("CURRENT_REVISION_UNRESOLVED", null, {
        entry_id: entry.entry_id,
        current_revision_id: entry.current_revision_id ?? null,
      });
    }
    const merged = entry.merged_into_id ?? null;
    if (merged !== null && !entriesById.has(merged)) {
      throw new MigrationError("MERGE_TARGET_UNRESOLVED", null, { entry_id: entry.entry_id, merged_into_id: merged });
    }
  }
  return {
    revisionsByEntry,
    ordered: orderByParent(entries, (entry) => entry.merged_into_id ?? null, { code: "MERGE_TARGET_UNRESOLVED" }),
  };
}

/**
 * Refuse to overwrite a staging database, and say which kind of leftover it is.
 *
 * A complete staging (one whose bytes match its manifest) is only replaced when
 * a rebuild was asked for by name. Anything else at that path is a partial
 * write, and it is still not deleted silently -- the message names the file.
 */
async function assertStagingTargetAvailable({ stagingPath, manifestPath, rebuild }) {
  if (!existsSync(stagingPath)) return;
  const previous = existsSync(manifestPath) ? readJsonFile(manifestPath, "import_manifest_unreadable") : null;
  const actual = await sha256File(stagingPath);
  const complete = Boolean(previous) && previous?.staging?.sha256 === actual;
  if (rebuild) return;
  if (complete) {
    throw new MigrationError("IMPORT_TARGET_EXISTS", "a completed staging database already exists here", {
      staging_path: stagingPath,
      staging_sha256: actual,
      next_action: "rerun_with_rebuild_or_choose_an_empty_directory",
    });
  }
  throw new MigrationError("IMPORT_INCOMPLETE_STAGING", "an incomplete staging file is left at the target path", {
    staging_path: stagingPath,
    staging_sha256: actual,
    next_action: "rerun_with_rebuild",
  });
}

/** What each exported table becomes, and which file carries it. */
function planSources(exportManifest, targetDir) {
  const targetFiles = new Set(
    readdirSync(targetDir)
      .filter((name) => name.endsWith(".ndjson"))
      .map((name) => name.slice(0, -".ndjson".length)),
  );
  const unknownTargets = [...targetFiles].filter((table) => !TARGET_TABLE_ORDER.includes(table));
  if (unknownTargets.length > 0) {
    throw new MigrationError("IMPORT_ROW_INVALID", null, { reason: "unknown_target_file", tables: unknownTargets });
  }
  // Two of the seven are names the old schema never had (`knowledge_sources`,
  // `workspace_operations`), so the target set is taken from the files the
  // transform wrote and only checked against the expected list.
  const plan = [...targetFiles].map((table) => ({ table, source: "target", disposition: "imported", rows: null }));
  for (const entry of exportManifest.tables) {
    if (targetFiles.has(entry.table)) continue;
    const disposition = requireDisposition(entry.table);
    if (disposition.disposition === "archived" || disposition.disposition === "rebuilt") {
      plan.push({ table: entry.table, source: "archived", disposition: disposition.disposition, rows: entry.rows });
      continue;
    }
    if (disposition.mapper === "corePassthrough") {
      plan.push({ table: entry.table, source: "archive", disposition: "imported", rows: entry.rows });
      continue;
    }
    // A table whose mapper has no stage of its own is the one thing this plan
    // cannot express: `workspace_meta` legitimately folds into events and
    // config with an empty target list, but a table nobody claimed would be a
    // silent drop.
    if (typeof disposition.mapper !== "string" || disposition.mapper === "") {
      throw new MigrationError("IMPORT_ROW_INVALID", null, {
        reason: "unclaimed_table",
        table: entry.table,
        mapper: disposition.mapper ?? null,
      });
    }
    // Folded into a target table by the transform (sources, operations, meta).
    plan.push({
      table: entry.table,
      source: "folded",
      disposition: disposition.disposition,
      rows: entry.rows,
      targets: Array.isArray(disposition.targets) ? disposition.targets : [],
    });
  }
  return plan;
}

/**
 * The transform and the target DDL must agree on every column a table has.
 *
 * A renamed or dropped column that nobody handled is the failure this catches:
 * binding rows positionally to the wrong columns would otherwise look like a
 * successful import.
 */
function assertColumnParity(exportManifest, db, table) {
  const source = exportManifest.tables.find((entry) => entry.table === table);
  if (!source) {
    throw new MigrationError("MIGRATION_INPUT_CHANGED", null, { reason: "source_table_missing", table });
  }
  const rewrite = COLUMN_REWRITES[table] ?? { drop: [], add: [] };
  const expected = new Set([
    ...source.columns.map((column) => column.name).filter((name) => !rewrite.drop.includes(name)),
    ...rewrite.add,
  ]);
  const actual = new Set(columnsOf(db, table));
  const missing = [...expected].filter((name) => !actual.has(name));
  const extra = [...actual].filter((name) => !expected.has(name));
  if (missing.length > 0 || extra.length > 0) {
    throw new MigrationError("IMPORT_ROW_INVALID", null, { reason: "column_parity", table, missing, extra });
  }
}

/**
 * Import the transformed rows into a staging database.
 *
 * `rebuild: true` is the only way to replace an existing staging file, and it
 * is the answer to a crashed run: the incomplete file is replaced atomically
 * rather than stacked beside the new one.
 */
export async function importSource({
  export_dir,
  transform_dir,
  output_dir,
  migration_id = "mig_unknown",
  clock = () => new Date(),
  hooks = {},
  rebuild = false,
} = {}) {
  if (typeof export_dir !== "string" || export_dir === "") throw new TypeError("importSource needs the export directory");
  if (typeof transform_dir !== "string" || transform_dir === "") throw new TypeError("importSource needs the transform directory");
  if (typeof output_dir !== "string" || output_dir === "") throw new TypeError("importSource needs an output directory");

  const rawDir = resolve(export_dir, "raw");
  const targetDir = resolve(transform_dir, "target");
  const exportManifest = readJsonFile(resolve(rawDir, "manifest.json"), "export_manifest_missing");
  const transformManifest = readJsonFile(resolve(transform_dir, "manifest.json"), "transform_manifest_missing");
  if (transformManifest.export_hash !== exportManifest.export_hash) {
    throw new MigrationError("MIGRATION_INPUT_CHANGED", null, {
      reason: "export_transform_mismatch",
      export_hash: exportManifest.export_hash,
      transform_export_hash: transformManifest.export_hash ?? null,
    });
  }

  const directory = resolve(output_dir);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stagingPath = resolve(directory, STAGING_FILE);
  const manifestPath = resolve(directory, IMPORT_MANIFEST_FILE);
  await assertStagingTargetAvailable({ stagingPath, manifestPath, rebuild });

  const temporary = resolve(directory, `${STAGING_FILE}.partial-${process.pid}-${randomUUID().slice(0, 8)}`);
  const createdAt = nowIso(clock);
  const importId = `imp_${randomUUID().slice(0, 12)}`;
  let db = null;
  try {
    db = createDatabase(temporary);
    db.exec("PRAGMA journal_mode = DELETE");
    db.exec("PRAGMA foreign_keys = ON");
    if (db.prepare("PRAGMA foreign_keys").get().foreign_keys !== 1) {
      throw new MigrationError("IMPORT_ROW_INVALID", null, { reason: "foreign_keys_disabled" });
    }
    // The baseline row's `applied_at` comes from the export rather than from
    // this run's clock. Two imports of the same export have to produce the
    // same database, and a wall-clock stamp written inside the file is the
    // one thing that would make that untrue without changing a single row.
    const baselineStamp = typeof exportManifest.created_at === "string"
      ? exportManifest.created_at
      : createdAt;
    createSchemaV2(db, { appVersion: migration_id, now: baselineStamp });
    const schemaCheck = verifySchemaV2(db);
    if (schemaCheck.ok !== true) {
      throw new MigrationError("IMPORT_ROW_INVALID", null, { reason: "schema_v2_invalid", problems: schemaCheck.problems });
    }

    const plan = planSources(exportManifest, targetDir);
    const targetTables = plan.filter((row) => row.source === "target").map((row) => row.table);
    const targetDrift = [
      ...TARGET_TABLE_ORDER.filter((table) => !targetTables.includes(table)),
      ...targetTables.filter((table) => !TARGET_TABLE_ORDER.includes(table)),
    ];
    if (targetDrift.length > 0) {
      throw new MigrationError("IMPORT_ROW_INVALID", null, { reason: "target_table_drift", tables: targetDrift });
    }
    const tablesReport = [];
    const coreReport = [];

    // ---- resources, sources, operations, events ---------------------------
    const order = ["workspace_resources", "knowledge_sources", "workspace_operations", "workspace_events"];
    for (const table of order) {
      const rows = await readRecordsArray(resolve(targetDir, `${table}.ndjson`));
      const ordered = table === "knowledge_sources"
        ? orderByParent(rows, (row) => row.parent_source_version_id ?? null, { code: "SOURCE_HEAD_MISSING" })
        : table === "workspace_operations"
          ? orderByParent(rows, (row) => row.parent_operation_id ?? null, { code: "OPERATION_ID_CONFLICT" })
          : rows;
      runGroup(db, table, () => insertRows(db, table, ordered));
      hooks.afterStep?.({ step: table, rows: ordered.length });
      tablesReport.push({ table, source: "transform", rows: ordered.length, sha256: storedHash(db, table).hash });
    }

    // ---- entries and revisions, one aggregate per entry -------------------
    const entryRows = await readRecordsArray(resolve(targetDir, "knowledge_entries.ndjson"));
    const revisionRows = await readRecordsArray(resolve(targetDir, "knowledge_revisions.ndjson"));
    const aggregates = planEntryAggregates(entryRows, revisionRows);
    let entriesWritten = 0;
    let revisionsWritten = 0;
    for (const [index, entry] of aggregates.ordered.entries()) {
      const owned = aggregates.revisionsByEntry.get(entry.entry_id) ?? [];
      runGroup(db, `entry:${entry.entry_id}`, () => {
        insertRows(db, "knowledge_entries", [entry]);
        insertRows(db, "knowledge_revisions", owned);
      }, { check: false });
      entriesWritten += 1;
      revisionsWritten += owned.length;
      hooks.afterEntry?.({ index, entry_id: entry.entry_id });
    }
    hooks.afterStep?.({ step: "knowledge_entries", rows: entriesWritten });
    tablesReport.push({ table: "knowledge_entries", source: "transform", rows: entriesWritten, sha256: storedHash(db, "knowledge_entries").hash });
    tablesReport.push({ table: "knowledge_revisions", source: "transform", rows: revisionsWritten, sha256: storedHash(db, "knowledge_revisions").hash });

    // ---- the retained core tables, straight from the raw archive ----------
    const coreTables = coreInsertOrder(plan.filter((row) => row.source === "archive").map((row) => row.table));
    // A cache the source actually carried has to exist before its rows can be
    // loaded. Creating it here -- rather than in the baseline or in
    // `createSchemaV2` -- keeps a fresh install at 51 tables while letting a
    // migrated database keep a directory cache it already paid a sync for.
    const auxiliaryTables = coreTables.filter((table) => isAuxiliaryTable(table));
    if (auxiliaryTables.length > 0) createAuxiliaryTables(db, auxiliaryTables);
    const coreRowsByTable = new Map();
    for (const table of coreTables) {
      if (table === "attachments") continue;
      const rows = await readRecordsArray(resolve(rawDir, `${table}.ndjson`));
      assertColumnParity(exportManifest, db, table);
      coreRowsByTable.set(table, rows);
    }
    // One deferred transaction for the whole batch, with one
    // `foreign_key_check` at the end of it: the retained tables reference each
    // other in cycles (a draft and its current revision), so ordering alone
    // cannot satisfy them, and checking each table separately would scan the
    // database 43 times to say the same thing.
    runGroup(db, "core", () => {
      for (const [table, rows] of coreRowsByTable) {
        insertRows(db, table, rows);
        hooks.afterStep?.({ step: `core:${table}`, rows: rows.length });
      }
    });

    // `attachments` is imported last: it points at an email and at a source
    // version, both of which have to exist first. The column it points with is
    // the renamed one, so the expected rows are the source rows with that one
    // value resolved through the source map.
    const attachmentRows = await readRecordsArray(resolve(targetDir, "attachments.ndjson"));
    assertColumnParity(exportManifest, db, "attachments");
    const sourceAttachmentRows = await readRecordsArray(resolve(rawDir, "attachments.ndjson"));
    const headRows = await readRecordsArray(resolve(rawDir, "workspace_sources.ndjson"));
    const versionOfHead = new Map(headRows.map((row) => [row.source_id, row.current_source_version_id ?? null]));
    const expectedAttachmentRows = sourceAttachmentRows.map((row) => {
      const next = { ...row };
      const legacy = row.source_id ?? null;
      delete next.source_id;
      next.source_version_id = legacy === null ? null : (versionOfHead.get(legacy) ?? null);
      return next;
    });
    runGroup(db, "attachments", () => insertRows(db, "attachments", attachmentRows));
    hooks.afterStep?.({ step: "attachments", rows: attachmentRows.length });

    // ---- derived counters the load itself moved ---------------------------
    //
    // `agent_query_generation` is not data: it is the cache-invalidation
    // counter that the mail-search triggers bump whenever the result set
    // changes, and loading the rows above bumps it past the value the export
    // recorded. The counter is restored last, after every table that can move
    // it, so the new database stands exactly where the old one did -- and the
    // row hash below proves it, instead of this being a difference the
    // verification is told to ignore.
    const restoredCounters = [];
    db.transaction(() => {
      for (const table of RESTORED_COUNTER_TABLES) {
        const rows = coreRowsByTable.get(table);
        if (!rows) continue;
        db.prepare(`DELETE FROM ${quoteIdent(table)}`).run();
        insertRows(db, table, rows);
        restoredCounters.push({ table, rows: rows.length, reason: "load_moved_a_trigger_counter" });
      }
    })();

    // ---- every retained core table, verified against the final state ------
    for (const [table, rows] of coreRowsByTable) {
      const stored = storedHash(db, table);
      const expected = recordsHash(table, rows, columnsOf(db, table));
      const verified = expected.hash === stored.hash && expected.rows === stored.rows;
      coreReport.push({
        table,
        source_rows: expected.rows,
        imported_rows: stored.rows,
        source_hash: expected.hash,
        imported_hash: stored.hash,
        diff: "none",
        verified,
        first_difference: verified ? null : firstDifference(expected, stored),
      });
    }
    {
      const table = "attachments";
      const stored = storedHash(db, table);
      const expected = recordsHash(table, expectedAttachmentRows, columnsOf(db, table));
      const verified = expected.hash === stored.hash && expected.rows === stored.rows;
      coreReport.push({
        table,
        source_rows: expected.rows,
        imported_rows: stored.rows,
        source_hash: expected.hash,
        imported_hash: stored.hash,
        diff: "source_id_renamed_to_source_version_id",
        verified,
        first_difference: verified ? null : firstDifference(expected, stored),
      });
    }

    // ---- every relationship, checked while foreign keys are still on ------
    const violations = foreignKeyViolations(db);
    if (violations.length > 0) {
      throw new MigrationError("IMPORT_FOREIGN_KEY_VIOLATION", null, { reason: "post_import", violations });
    }
    const mismatch = coreReport.filter((row) => row.verified !== true);
    if (mismatch.length > 0) {
      const tables = mismatch.map((row) => row.table);
      throw new MigrationError(
        "CORE_HASH_MISMATCH",
        `retained core tables disagree with the export: ${tables.join(", ")}`,
        {
          tables,
          rows: mismatch.map((row) => ({
            table: row.table,
            source_rows: row.source_rows,
            imported_rows: row.imported_rows,
            source_hash: row.source_hash,
            imported_hash: row.imported_hash,
            first_difference: row.first_difference,
          })),
        },
      );
    }

    // ---- autoincrement high-water marks -----------------------------------
    const restored = [];
    db.transaction(() => {
      for (const entry of exportManifest.sequences ?? []) {
        const sourceSeq = Number(entry.seq) || 0;
        if (!tableExists(db, entry.table)) {
          restored.push({ table: entry.table, source_seq: sourceSeq, imported_max: null, restored_seq: null, applied: false, reason: "table_absent" });
          continue;
        }
        const maxRowid = Number(db.prepare(
          `SELECT COALESCE(MAX(rowid), 0) AS max_rowid FROM ${quoteIdent(entry.table)}`,
        ).get().max_rowid) || 0;
        const value = Math.max(sourceSeq, maxRowid);
        db.prepare("DELETE FROM sqlite_sequence WHERE name = ?").run(entry.table);
        db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)").run(entry.table, value);
        restored.push({ table: entry.table, source_seq: sourceSeq, imported_max: maxRowid, restored_seq: value, applied: true });
      }
    })();
    hooks.afterStep?.({ step: "sequences", rows: restored.length });

    // ---- what the staging database now is ---------------------------------
    const schemaState = readSchemaState(db);
    const migrations = db.prepare("SELECT id, checksum FROM schema_migrations ORDER BY rowid").all();
    const tablesAfter = countTables(db);
    const tableCounts = v2TableCounts(db);
    const integrity = db.prepare("PRAGMA integrity_check").get().integrity_check;
    if (tableCounts.baseline.length !== SCHEMA_V2_TABLE_COUNT) {
      throw new MigrationError("IMPORT_ROW_INVALID", null, {
        reason: "table_count",
        expected: SCHEMA_V2_TABLE_COUNT,
        actual: tableCounts.baseline.length,
        auxiliary_tables: tableCounts.auxiliary,
      });
    }
    if (integrity !== "ok") {
      throw new MigrationError("IMPORT_ROW_INVALID", null, { reason: "integrity_check", result: integrity });
    }

    const archived = plan.filter((row) => row.source === "archived").map((row) => ({
      table: row.table,
      source_rows: row.rows,
      fate: row.disposition,
    }));
    const folded = plan.filter((row) => row.source === "folded").map((row) => ({
      table: row.table,
      source_rows: row.rows,
      targets: row.targets.map((target) => target.table ?? target),
    }));

    db.close();
    db = null;
    const stagingHash = await sha256File(temporary);
    const stagingBytes = statSync(temporary).size;
    replacePath(temporary, stagingPath);

    const manifest = {
      schema_version: 1,
      import_id: importId,
      created_at: createdAt,
      migration_id,
      export_hash: exportManifest.export_hash,
      transform_hash: transformManifest.transform_hash ?? null,
      staging: { file: STAGING_FILE, sha256: stagingHash, bytes: stagingBytes },
      schema: {
        epoch: schemaState.epoch,
        checksum: schemaV2Checksum(),
        baseline_migration_id: SCHEMA_V2_MIGRATION_ID,
        baseline_applied_at: baselineStamp,
        table_count: tableCounts.baseline.length,
        raw_table_count: tablesAfter,
        auxiliary_tables: tableCounts.auxiliary,
        user_version: schemaState.user_version,
        migrations,
      },
      source_tables: exportManifest.table_count,
      tables: tablesReport.sort((left, right) => (left.table < right.table ? -1 : 1)),
      core_tables: coreReport.sort((left, right) => (left.table < right.table ? -1 : 1)),
      archived,
      folded,
      restored_counters: restoredCounters,
      sequences: restored,
      foreign_keys: { enforced: true, checked: true, violations: [] },
      integrity_check: integrity,
      counts: {
        target_tables: tablesReport.length,
        core_tables: coreReport.length,
        archived_tables: archived.length,
        folded_tables: folded.length,
        restored_counters: restoredCounters.length,
        entries: entriesWritten,
        revisions: revisionsWritten,
      },
      blocking_errors: [],
    };
    manifest.import_hash = sha256(JSON.stringify({
      staging: stagingHash,
      schema: manifest.schema.checksum,
      tables: manifest.tables.map((row) => [row.table, row.rows, row.sha256]),
      core: manifest.core_tables.map((row) => [row.table, row.source_hash, row.imported_hash, row.diff]),
      sequences: restored.map((row) => [row.table, row.restored_seq]),
    }));
    atomicWriteJson(manifestPath, manifest);
    return Object.freeze({
      staging_path: stagingPath,
      manifest_path: manifestPath,
      manifest,
      import_hash: manifest.import_hash,
      staging_sha256: stagingHash,
    });
  } catch (error) {
    if (db) {
      try { db.close(); } catch { /* already closed */ }
    }
    rmSync(temporary, { force: true });
    if (error instanceof MigrationError && Array.isArray(error.details?.violations)) {
      atomicWriteJson(resolve(directory, IMPORT_BLOCKERS_FILE), {
        schema_version: 1,
        created_at: createdAt,
        import_id: importId,
        blockers: [{ code: error.code, details: error.details }],
      });
    }
    throw error;
  }
}
