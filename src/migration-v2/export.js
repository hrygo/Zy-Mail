/**
 * Raw export: every old row, exactly as stored, before anything interprets it.
 *
 * The transformation is allowed to be opinionated; the export is not. It writes
 * what the database holds -- all columns, BLOBs in an explicit encoding, the
 * implicit rowid, the source ordinal for the one table whose order is data --
 * so that a mapper that turns out to be wrong can be corrected and re-run
 * without going back to the live database. An export that pre-digested its
 * input would make the transformation the only record of what was there.
 *
 * Two details are load-bearing and easy to get wrong:
 *
 * - `knowledge_revision_sources` has no INTEGER PRIMARY KEY, so its identity is
 *   the rowid. The Runbook forbids rebuilding that order from a query plan, and
 *   a VACUUM would change it. It is exported as an explicit `_source_ordinal`.
 * - `sqlite_sequence` is exported on its own, because the new database must not
 *   hand out a number the old database already handed out.
 *
 * Derived indexes are the one exception to "everything": `*_fts` tables are a
 * projection of rows that do travel, the target rebuilds them on demand, and a
 * real 1.17.x database holds several generations (`emails_fts*` from a rebuilt
 * search index, `evidence_fts*`/`knowledge_fts*` left by older builds). They
 * are named in the manifest and left out of the export rather than copied into
 * the archive; the backup step still preserves the raw file that held them.
 */
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync } from "node:fs";
import { once } from "node:events";
import { resolve } from "node:path";

import { createDatabase } from "../db/driver.js";
import { DERIVED_INDEX_TABLE } from "../db/schema-v2.js";
import { MigrationError } from "./errors.js";
import { atomicWriteJson } from "./journal.js";

export const RAW_DIRECTORY = "raw";
export const RAW_MANIFEST_FILE = "manifest.json";
/** The one table whose row order is data rather than presentation. */
export const ORDINAL_TABLES = Object.freeze(["knowledge_revision_sources"]);

function sha256(text) {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

export function encodeValue(value) {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return Number(value);
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return { __blob_base64__: Buffer.from(value).toString("base64") };
  }
  return { __unrepresentable__: String(value) };
}

function tableColumns(db, table) {
  return db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all()
    .map((column) => ({ name: column.name, type: column.type, notnull: column.notnull === 1, pk: column.pk }));
}

function hasRowid(db, table) {
  try {
    db.prepare(`SELECT rowid FROM ${JSON.stringify(table)} LIMIT 1`).get();
    return true;
  } catch {
    return false;
  }
}

/**
 * Streams one table to NDJSON, hashing the bytes as they are written.
 *
 * Keys are emitted in declaration order with the rowid first, so the same
 * source row always produces the same line -- which is what makes the
 * two-pass hash comparison in the transform meaningful.
 */
async function exportTable({ db, table, columns, directory, ordinal }) {
  const path = resolve(directory, `${table}.ndjson`);
  const stream = createWriteStream(path, { flags: "wx", mode: 0o600 });
  const digest = createHash("sha256");
  let rows = 0;
  let bytes = 0;
  const write = async (line) => {
    bytes += Buffer.byteLength(line);
    digest.update(line);
    if (!stream.write(line)) await once(stream, "drain");
  };
  const rowidSelect = hasRowid(db, table) ? "rowid AS _source_rowid, " : "";
  const statement = db.prepare(`SELECT ${rowidSelect}* FROM ${JSON.stringify(table)} ORDER BY rowid`);
  for (const row of statement.iterate()) {
    const record = {};
    if (Object.hasOwn(row, "_source_rowid")) record._source_rowid = encodeValue(row._source_rowid);
    if (ordinal && Object.hasOwn(row, "_source_rowid")) record._source_ordinal = encodeValue(row._source_rowid);
    for (const column of columns) record[column.name] = encodeValue(row[column.name]);
    rows += 1;
    await write(`${JSON.stringify(record)}\n`);
  }
  stream.end();
  await once(stream, "close");
  return { table, rows, bytes, sha256: `sha256:${digest.digest("hex")}`, path };
}

/**
 * Export the whole source, read-only, into `output_dir/raw`.
 *
 * The source connection is read-only and `query_only`; the export never writes
 * to the database it is preserving.
 */
export async function exportSource({ plan, output_dir, clock = () => new Date() } = {}) {
  if (!plan || typeof plan !== "object") throw new TypeError("exportSource needs the plan it was built from");
  if (plan.ok === false) {
    const first = plan.blocking_errors?.[0] ?? { code: "SOURCE_SCHEMA_UNSUPPORTED" };
    throw new MigrationError(first.code, null, { blocking_errors: plan.blocking_errors ?? [] });
  }
  if (typeof output_dir !== "string" || output_dir === "") throw new TypeError("exportSource needs an output directory");
  const directory = resolve(output_dir, RAW_DIRECTORY);
  const manifestPath = resolve(directory, RAW_MANIFEST_FILE);
  if (existsSync(manifestPath)) {
    throw new MigrationError("BACKUP_TARGET_EXISTS", "raw export already exists", { path: manifestPath });
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });

  const db = createDatabase(plan.source.database_path, { readonly: true });
  try {
    db.exec("PRAGMA query_only = ON");
    const schemaRows = db.prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
    ).all();
    const allTables = schemaRows.filter((row) => row.type === "table").map((row) => row.name).sort();
    const derivedIndexTables = allTables.filter((table) => DERIVED_INDEX_TABLE.test(table));
    const tables = allTables.filter((table) => !DERIVED_INDEX_TABLE.test(table));
    const sqlByName = new Map(schemaRows.filter((row) => row.type === "table").map((row) => [row.name, row.sql]));

    const exported = [];
    for (const table of tables) {
      const columns = tableColumns(db, table);
      const ordinal = ORDINAL_TABLES.includes(table);
      const result = await exportTable({ db, table, columns, directory, ordinal });
      exported.push({
        table,
        rows: result.rows,
        bytes: result.bytes,
        sha256: result.sha256,
        file: `${table}.ndjson`,
        columns,
        ordinal,
        sql: sqlByName.get(table) ?? null,
      });
    }

    // The high-water marks the new database must not drop below.
    const sequences = db.prepare("SELECT name, seq FROM sqlite_sequence ORDER BY name").all()
      .map((row) => ({ table: row.name, seq: row.seq }));
    const migrationHistory = db.prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
    ).get()
      ? db.prepare("SELECT id, applied_at, checksum, app_version FROM schema_migrations ORDER BY rowid").all()
        .map((row) => ({ id: row.id, applied_at: row.applied_at, checksum: row.checksum, app_version: row.app_version }))
      : [];
    const schemaSql = schemaRows.map((row) => ({ type: row.type, name: row.name, tbl_name: row.tbl_name, sql: row.sql }));

    const createdAt = (() => {
      const value = typeof clock === "function" ? clock() : clock;
      return (value instanceof Date ? value : new Date(value)).toISOString();
    })();
    const manifest = {
      schema_version: 1,
      export_id: `exp_${randomUUID().slice(0, 12)}`,
      created_at: createdAt,
      plan_id: plan.plan_id,
      source: {
        database_path: plan.source.database_path,
        schema_hash: plan.source.schema_hash,
        fingerprint: plan.source.fingerprint,
      },
      tables: exported,
      derived_indexes_not_exported: derivedIndexTables,
      sequences,
      schema_migrations: migrationHistory,
      table_count: exported.length,
      row_total: exported.reduce((sum, entry) => sum + entry.rows, 0),
      schema_sql: schemaSql,
    };
    manifest.export_hash = sha256(JSON.stringify({
      tables: exported.map((entry) => ({ table: entry.table, rows: entry.rows, sha256: entry.sha256 })),
      sequences,
      schema_migrations: migrationHistory,
    }));
    atomicWriteJson(manifestPath, manifest);
    atomicWriteJson(resolve(directory, "schema.json"), { schema_sql: schemaSql, sequences, schema_migrations: migrationHistory });
    return Object.freeze({ output_dir: directory, manifest_path: manifestPath, manifest, export_hash: manifest.export_hash });
  } finally {
    db.close();
  }
}

/** Read back one exported table, decoded, for the transform. */
export function decodeValue(value) {
  if (value && typeof value === "object" && typeof value.__blob_base64__ === "string") {
    return Buffer.from(value.__blob_base64__, "base64");
  }
  return value;
}
