import { createDatabase } from "../db/driver.js";
import { createAuxiliaryTables } from "../db/auxiliary-tables.js";
import { createSchemaV2, SCHEMA_V2_MIGRATION_ID, schemaV2Checksum, schemaV2Sql } from "../db/schema-v2.js";
import { hashSourceValue, inspectSourceSchema, upgradeError } from "./catalog.js";
import { actionAdmissionIdentityMigration } from '../db/migrations/action-admission-identity.js';
import { classificationsEffectiveIndexMigration } from '../db/migrations/classifications-effective-index.js';
import { dailyCaptureQuotaMigration } from '../db/migrations/daily-capture-quota.js';
import { dailyReportsMigration } from '../db/migrations/daily-reports.js';
import { priorityRuleHistoryStateMigration } from '../db/migrations/priority-rule-history-state.js';
import { agentHandoffRuntimeMigration } from '../db/migrations/agent-handoff-runtime.js';

// Append only. Baseline and published migration checksums remain unchanged.
const DEFINITIONS = Object.freeze([
  dailyCaptureQuotaMigration,
  actionAdmissionIdentityMigration,
  dailyReportsMigration,
  classificationsEffectiveIndexMigration,
  priorityRuleHistoryStateMigration,
  agentHandoffRuntimeMigration,
]);
const SHA256 = /^sha256:[a-f0-9]{64}$/;
const ID = /^v2-(\d{3})-[a-z0-9-]+$/;
let baselineIdentity = null;
let auxiliaryColumns = null;
export function v2MigrationDefinitions() { return DEFINITIONS; }

function validateDefinitions(definitions) {
  let previous = 0;
  if (!Array.isArray(definitions)) throw upgradeError("MIGRATION_ORDER_CONFLICT", "V2 migrations must be an ordered array");
  for (const definition of definitions) {
    const match = ID.exec(definition?.id ?? "");
    const order = Number(match?.[1]);
    if (!match || order <= previous || !SHA256.test(definition.checksum ?? "") ||
        typeof definition.up !== "function" || typeof definition.verify !== "function") {
      throw upgradeError("MIGRATION_ORDER_CONFLICT", "V2 migration IDs, checksums or order are invalid");
    }
    previous = order;
  }
}

function expectedAt(definitions, count) {
  if (count === 0 && baselineIdentity) return baselineIdentity;
  const db = createDatabase(":memory:");
  try {
    createSchemaV2(db);
    for (const definition of definitions.slice(0, count)) definition.up(db);
    const identity = inspectSourceSchema(db);
    if (count === 0) baselineIdentity = identity;
    return identity;
  } finally { db.close(); }
}

/** Schema identity covers DDL and immutable, ordered incremental definitions. */
export function targetSchemaIdentity({ definitions = DEFINITIONS } = {}) {
  validateDefinitions(definitions);
  const expected = expectedAt(definitions, definitions.length);
  return {
    epoch: 2, migration_head: definitions.at(-1)?.id ?? SCHEMA_V2_MIGRATION_ID,
    schema_hash: expected.core_schema_hash, checksum: schemaV2Checksum(),
    schema_fingerprint: hashSourceValue({
      baseline_sql: schemaV2Sql().replace(/\r\n/g, "\n").trim(),
      migrations: definitions.map(({ id, checksum }) => ({ id, checksum })),
    }),
  };
}

function shape(db, table) {
  return db.prepare(`PRAGMA table_info("${table}")`).all()
    .map(({ name, type, notnull, pk }) => ({ name, type, notnull, pk }));
}
function optionalProblems(db, actual) {
  const problems = [];
  if (actual.optional_tables.some((name) => /^(?:knowledge|evidence)_fts/.test(name))) {
    problems.push("retired knowledge indexes remain");
  }
  if (actual.optional_tables.includes("oab_contacts")) {
    if (!auxiliaryColumns) {
      const scratch = createDatabase(":memory:");
      try { createAuxiliaryTables(scratch); auxiliaryColumns = shape(scratch, "oab_contacts"); }
      finally { scratch.close(); }
    }
    if (JSON.stringify(shape(db, "oab_contacts")) !== JSON.stringify(auxiliaryColumns) ||
        db.prepare("PRAGMA foreign_key_list(oab_contacts)").all().length ||
        db.prepare("SELECT 1 FROM sqlite_master WHERE tbl_name='oab_contacts' AND type != 'table' AND name NOT LIKE 'sqlite_%'").get()) {
      problems.push("unrecognized directory cache structure");
    }
  }
  return problems;
}

/**
 * Read-only state probe: a ledger prefix and its exact known structure must
 * agree. V1 IDs can never become V2 incremental definitions.
 */
export function v2MigrationState(db, { definitions = DEFINITIONS } = {}) {
  validateDefinitions(definitions);
  const actual = inspectSourceSchema(db);
  const rows = actual.migrations;
  const known = new Map([[SCHEMA_V2_MIGRATION_ID, { checksum: schemaV2Checksum() }],
    ...definitions.map((definition) => [definition.id, definition])]);
  const unknown = rows.filter((row) => !known.has(row.id)).map((row) => row.id);
  const mismatch = rows.filter((row) => known.has(row.id) && row.checksum !== known.get(row.id).checksum)
    .map((row) => row.id);
  const base = { epoch: actual.epoch, applied_ids: rows.map((row) => row.id),
    pending_ids: definitions.filter((definition) => !rows.some((row) => row.id === definition.id)).map((row) => row.id),
    checksum_mismatch_ids: mismatch, unknown_ids: unknown, legacy_checksum_ids: [] };
  const bad = (status, code, problems = []) => ({ ...base, status, code, problems });
  if (actual.user_version > 2) return bad("schema_newer", "UPGRADE_SCHEMA_NEWER");
  if (actual.user_version !== 2) return bad("unknown_schema", "UPGRADE_SOURCE_CONFLICT");
  if (unknown.length) return bad("unknown_migration", "UNKNOWN_MIGRATION");
  if (mismatch.length) return bad("checksum_mismatch", "MIGRATION_CHECKSUM_MISMATCH");
  const expectedIds = [SCHEMA_V2_MIGRATION_ID, ...definitions.map((row) => row.id)];
  if (!rows.length || rows.some((row, index) => row.id !== expectedIds[index])) {
    return bad("order_conflict", "MIGRATION_ORDER_CONFLICT");
  }
  const expected = expectedAt(definitions, rows.length - 1);
  const problems = optionalProblems(db, actual);
  if (actual.core_schema_hash !== expected.core_schema_hash) problems.push("structure differs from its recorded V2 migration prefix");
  if (problems.length) return bad("unknown_schema", "UPGRADE_SOURCE_CONFLICT", problems);
  return { ...base, status: base.pending_ids.length ? "pending" : "current", code: null,
    schema_hash: actual.core_schema_hash };
}

/** Execute each pending migration and verification within the same transaction. */
export function runV2Migrations(db, {
  definitions = DEFINITIONS, appVersion = "unknown", dryRun = false, now = null,
} = {}) {
  const state = v2MigrationState(db, { definitions });
  if (state.code) throw upgradeError(state.code, "V2 migration ledger or structure is not compatible", { state });
  const report = {
    schema_version: 2, epoch: 2, app_version: String(appVersion), dry_run: Boolean(dryRun),
    candidates: definitions.map(({ id }) => ({ id })), pending_ids: state.pending_ids,
    applied_ids: [], repaired_ids: [], repair_ids: [], legacy_checksum_ids: [],
    verification: [{ id: SCHEMA_V2_MIGRATION_ID, ok: true, already_applied: true }],
    backup_path: null, backup_manifest: null, side_effects: [],
  };
  if (dryRun) {
    report.side_effects = state.pending_ids.map((id) => `would_apply:${id}`);
    return report;
  }
  const appliedAt = now instanceof Date ? now.toISOString() : now ? String(now) : new Date().toISOString();
  for (const definition of definitions) {
    const alreadyApplied = !state.pending_ids.includes(definition.id);
    const check = () => {
      const result = definition.verify(db);
      if (result !== true && result !== undefined && result?.ok !== true) {
        throw upgradeError("MIGRATION_VERIFY_FAILED", `V2 migration verification failed: ${definition.id}`);
      }
      return { id: definition.id, ok: true, already_applied: alreadyApplied };
    };
    if (alreadyApplied) {
      report.verification.push(check());
      continue;
    }
    let verification;
    db.transaction(() => {
      definition.up(db);
      verification = check();
      db.prepare("INSERT INTO schema_migrations(id,applied_at,checksum,app_version) VALUES(?,?,?,?)")
        .run(definition.id, appliedAt, definition.checksum, String(appVersion));
      const after = v2MigrationState(db, { definitions });
      if (after.code) throw upgradeError(after.code, "V2 migration did not produce its expected structure");
    })();
    report.verification.push(verification);
    report.applied_ids.push(definition.id);
    report.side_effects.push(`migration:${definition.id}`);
  }
  return report;
}
