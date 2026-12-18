#!/usr/bin/env node
/**
 * Offline migration CLI -- the operator's only door into the migration.
 *
 * Every subcommand here is explicit about the two things a migration command
 * has to be explicit about: which database it is acting on, and whether it is
 * allowed to change anything. `plan` opens the source read-only and writes only
 * inside the work directory. `backup` refuses to run until a human says the
 * writers are stopped, and then holds the unified maintenance gate around the
 * capture so knowledge and resource writers refuse while it runs.
 *
 * The steps that are not built yet fail by name. A stub that printed "ok"
 * would be indistinguishable from a real migration step to a script that reads
 * exit codes, and the cost of that confusion is a database replaced by
 * something unverified.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { captureBackup } from "../../src/migration-v2/backup.js";
import { createDatabase } from "../../src/db/driver.js";
import { readSchemaState } from "../../src/db/schema-v2.js";
import { acceptActivation, activateMigration, enableWrites } from "../../src/migration-v2/activate.js";
import { MigrationError, migrationErrorCode } from "../../src/migration-v2/errors.js";
import { exportSource } from "../../src/migration-v2/export.js";
import { importSource } from "../../src/migration-v2/import.js";
import { buildKnowledgeIndex, INDEX_REPORT_FILE, verifyKnowledgeIndex } from "../../src/migration-v2/index.js";
import {
  atomicWriteJson,
  createJournal,
  hashJsonValue,
  MIGRATION_PHASES,
  PLAN_FILE,
  STATE_FILE,
} from "../../src/migration-v2/journal.js";
import { planMigration } from "../../src/migration-v2/plan.js";
import { rehearseMigration } from "../../src/migration-v2/rehearse.js";
import { rollbackMigration } from "../../src/migration-v2/rollback.js";
import { transformSource } from "../../src/migration-v2/transform.js";
import { verifyMigration } from "../../src/migration-v2/verify.js";
import { isProcessAlive } from "../../src/util.js";
import {
  acquireMaintenanceGate,
  acquireMaintenanceLock,
  readMaintenanceGate,
  readMaintenanceLock,
  releaseMaintenanceGate,
  releaseMaintenanceLock,
  transferMaintenanceLocks,
} from "../../src/services/maintenance-lock.js";

const NOT_YET_IMPLEMENTED = [];

const USAGE = `Usage:
  node scripts/knowledge-v2/migrate.js plan   --source <db> --work-dir <dir> [--data-root <dir>]
    [--config <path>] [--root-workspace-objects <dir>] [--root-attachments <dir>]
    [--root-obsidian-output <dir>] [--root-workspace-exports <dir>]
    [--root-workspace-trash <dir>] [--root-policy <dir>]
  node scripts/knowledge-v2/migrate.js backup --plan <plan.json> --confirm-quiesced [--backup-root <dir>]
  node scripts/knowledge-v2/migrate.js export    --state <migration-state.json> [--export-dir <dir>]
  node scripts/knowledge-v2/migrate.js transform --state <migration-state.json> [--transform-dir <dir>] [--object-root <dir>]
  node scripts/knowledge-v2/migrate.js import  --state <migration-state.json> [--import-dir <dir>] [--rebuild]
  node scripts/knowledge-v2/migrate.js index   --state <migration-state.json>
  node scripts/knowledge-v2/migrate.js verify  --state <migration-state.json> [--object-root <dir>]
  node scripts/knowledge-v2/migrate.js rehearse --state <migration-state.json>
  node scripts/knowledge-v2/migrate.js activate --state <migration-state.json> --confirm-manifest <hash> [--database <db>]
  node scripts/knowledge-v2/migrate.js accept   --state <migration-state.json> --confirm-acceptance <hash>
  node scripts/knowledge-v2/migrate.js enable-writes --state <migration-state.json> --confirm-manifest <hash>
  node scripts/knowledge-v2/migrate.js rollback --state <migration-state.json> [--confirm-manifest <hash>] [--snapshot-dir <dir>]
${NOT_YET_IMPLEMENTED.length === 0
    ? ""
    : `\nNot implemented yet (these fail closed by name):\n  ${NOT_YET_IMPLEMENTED.join(", ")}\n`}
`;

class UsageError extends Error {}

function parseArgs(argv) {
  const flags = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) throw new UsageError(`unexpected argument: ${token}`);
    const key = token.slice(2);
    if (key === "help") { flags.set("help", true); continue; }
    if (["confirm-quiesced", "json", "rebuild"].includes(key)) { flags.set(key, true); continue; }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new UsageError(`--${key} requires a value`);
    flags.set(key, value);
    index += 1;
  }
  return flags;
}

function requireFlag(flags, name) {
  const value = flags.get(name);
  if (typeof value !== "string" || value === "") throw new UsageError(`--${name} is required`);
  return value;
}

function emit(payload, { json = true } = {}) {
  if (json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  process.stdout.write(`${payload.summary ?? JSON.stringify(payload)}\n`);
}

async function runPlan(flags) {
  const source = requireFlag(flags, "source");
  const workDir = requireFlag(flags, "work-dir");
  const dataRoot = flags.get("data-root") ?? undefined;
  const rootPaths = Object.fromEntries([
    ["workspace_objects", flags.get("root-workspace-objects")],
    ["attachments", flags.get("root-attachments")],
    ["obsidian_output", flags.get("root-obsidian-output")],
    ["workspace_exports", flags.get("root-workspace-exports")],
    ["workspace_trash", flags.get("root-workspace-trash")],
    ["policy", flags.get("root-policy")],
  ].filter(([, value]) => typeof value === "string" && value !== ""));
  const journal = createJournal({ work_dir: workDir });
  const plan = await planMigration({
    source_database: source,
    data_root: dataRoot,
    work_dir: workDir,
    ...(Object.keys(rootPaths).length ? { root_paths: rootPaths } : {}),
    ...(flags.get("config") ? { config_path: flags.get("config") } : {}),
  });
  const planHash = journal.writePlan(plan);
  let state = journal.readState();
  if (!state) {
    state = journal.startState({
      source: {
        database_path: plan.source.database_path,
        source_schema_epoch: plan.source_schema_epoch,
        fingerprint: plan.source.fingerprint,
      },
      target_schema_epoch: plan.target_schema_epoch,
    });
  }
  state = journal.writeState({
    ...state,
    source_fingerprint: plan.source.fingerprint,
    input_hashes: {
      plan: planHash,
      source_database: plan.source.database_sha256,
      source_wal: plan.source.wal_sha256,
      config: plan.config.sha256,
    },
    blocking_errors: plan.blocking_errors,
  });
  return {
    command: "plan",
    ok: plan.ok,
    plan_id: plan.plan_id,
    plan_path: journal.pathFor(PLAN_FILE),
    state_path: journal.pathFor(STATE_FILE),
    phase: state.phase,
    source: {
      database_path: plan.source.database_path,
      schema_hash: plan.source.schema_hash,
      table_count: plan.source.table_count,
      migrations: plan.source.migration_count,
      fingerprint: plan.source.fingerprint,
    },
    roots: plan.roots,
    files: plan.files.length,
    pending_external_operations: plan.pending_external_operations.length,
    space: plan.space,
    blocking_errors: plan.blocking_errors,
    summary: plan.ok
      ? `plan ok: ${plan.source.table_count} tables, ${plan.source.migration_count} migrations, ${plan.files.length} object files`
      : `plan blocked: ${plan.blocking_errors.map((error) => error.code).join(", ")}`,
  };
}

async function runBackup(flags) {
  const planPath = requireFlag(flags, "plan");
  if (!existsSync(planPath)) throw new UsageError(`plan file not found: ${planPath}`);
  if (flags.get("confirm-quiesced") !== true) {
    throw new MigrationError("SOURCE_NOT_QUIESCED", "refusing to capture without --confirm-quiesced", { reason: "confirmation_required" });
  }
  const workDir = resolve(planPath, "..");
  const backupRoot = flags.get("backup-root") ?? resolve(workDir, "backups");
  const journal = createJournal({ work_dir: workDir });
  const plan = JSON.parse(readFileSync(planPath, "utf8"));
  const state = journal.readState();
  if (state) {
    journal.verifyInputs(state, {
      plan: hashJsonValue(plan),
      source_database: plan.source.database_sha256,
      source_wal: plan.source.wal_sha256,
      config: plan.config.sha256,
      source_fingerprint: plan.source.fingerprint,
    });
  }
  acquireMaintenanceGate({ label: "migration-backup" });
  let captured;
  try {
    captured = await captureBackup({
      plan,
      backup_root: backupRoot,
      confirm_quiesced: true,
      onInventory: ({ pass }) => process.stderr.write(`[migrate] inventory pass ${pass} complete\n`),
    });
  } finally {
    releaseMaintenanceGate();
  }
  let nextState = state;
  if (nextState) {
    nextState = journal.advanceAtLeast(nextState, "quiesced", { last_completed_step: "quiesce" });
    nextState = journal.advanceAtLeast(nextState, "backup_verified", {
      backup_manifest_hash: captured.manifest_hash,
      backup_dir: captured.backup_dir,
      backup_database: captured.database_path,
      last_completed_step: "backup",
    });
  }
  return {
    command: "backup",
    ok: true,
    backup_dir: captured.backup_dir,
    manifest_path: captured.manifest_path,
    manifest_hash: captured.manifest_hash,
    database: captured.manifest.database,
    files: captured.manifest.files.length,
    verification: captured.manifest.verification,
    phase: nextState?.phase ?? "backup_verified",
    summary: `backup verified: ${captured.manifest.verification.table_count} tables, ${captured.manifest.files.length} object files`,
  };
}

function requirePhaseAtLeast(state, phase) {
  if (MIGRATION_PHASES.indexOf(state.phase) < MIGRATION_PHASES.indexOf(phase)) {
    throw new MigrationError("MIGRATION_PHASE_INVALID", `state must reach ${phase} first`, {
      reason: "phase_too_early",
      phase: state.phase,
      required: phase,
    });
  }
}

/**
 * Load the state and plan a resume step works from.
 *
 * Every step re-derives the source fingerprint from the live source and
 * compares it with what the state recorded at plan time. A source that moved
 * since the plan is a different world -- the plan, the backup and this step
 * would be talking about different bytes -- so it stops instead of continuing.
 */
async function loadMigrationContext(flags) {
  const statePath = requireFlag(flags, "state");
  const workDir = resolve(statePath, "..");
  const journal = createJournal({ work_dir: workDir });
  const state = journal.readState();
  if (!state) throw new UsageError(`migration state not found: ${statePath}`);
  const plan = journal.readPlan();
  if (!plan) throw new MigrationError("MIGRATION_PHASE_INVALID", "plan.json is missing", { reason: "plan_missing", work_dir: workDir });
  const dataRoot = resolve(plan.config.path, "..");
  const root_paths = Object.fromEntries((plan.roots ?? []).map((root) => [root.kind, root.path]));
  const fresh = await planMigration({
    source_database: plan.source.database_path,
    data_root: dataRoot,
    work_dir: workDir,
    root_paths,
    config_path: plan.config.path,
  });
  journal.verifyInputs(state, {
    plan: hashJsonValue(plan),
    source_database: fresh.source.database_sha256,
    source_wal: fresh.source.wal_sha256,
    config: fresh.config.sha256,
    source_fingerprint: fresh.source.fingerprint,
  });
  return { statePath, workDir, journal, state, plan, dataRoot };
}

/**
 * The confirmation hash a post-activation step is bound to.
 *
 * The acceptance hash is the strongest identity the migration produced: it is a
 * digest over the reconciliation result. Before verify has run there is only the
 * staging file's own hash, which is weaker but still binds the confirmation to
 * the bytes that are about to become live.
 */
function verifiedManifestHash(state) {
  return state.acceptance_hash ?? state.migration_report_hash ?? state.staging_sha256 ?? null;
}

/**
 * Load the state for a step that runs *after* the swap.
 *
 * `loadMigrationContext` re-derives the source fingerprint from the live file,
 * which is exactly right before activation and exactly wrong after it: the file
 * at that path is now the V2 database, so a fresh plan would either refuse it as
 * an unsupported source or describe a different world. After the swap the
 * authoritative inputs are the recorded state, the plan and the marker, so this
 * loader verifies those and nothing else.
 */
function loadActivationContext(flags) {
  const statePath = requireFlag(flags, "state");
  const workDir = resolve(statePath, "..");
  const journal = createJournal({ work_dir: workDir });
  const state = journal.readState();
  if (!state) throw new UsageError(`migration state not found: ${statePath}`);
  const plan = journal.readPlan();
  if (!plan) throw new MigrationError("MIGRATION_PHASE_INVALID", "plan.json is missing", { reason: "plan_missing", work_dir: workDir });
  const dataRoot = resolve(plan.config.path, "..");
  // Only the plan is re-checked here. The source-identity inputs describe a file
  // that no longer exists at that path, so re-hashing them would be checking the
  // replacement against the wrong world.
  const recordedPlan = state.input_hashes?.plan ?? null;
  if (recordedPlan && recordedPlan !== hashJsonValue(plan)) {
    throw new MigrationError("MIGRATION_INPUT_CHANGED", null, { mismatches: ["plan"] });
  }
  return { statePath, workDir, journal, state, plan, dataRoot };
}

async function runExport(flags) {
  const { workDir, journal, state, plan } = await loadMigrationContext(flags);
  requirePhaseAtLeast(state, "backup_verified");
  const backupDatabase = state.backup_database;
  if (typeof backupDatabase !== "string" || backupDatabase === "" || !existsSync(backupDatabase)) {
    throw new MigrationError("MIGRATION_PHASE_INVALID", "the verified backup database is not recorded", {
      reason: "backup_database_missing",
      backup_database: state.backup_database ?? null,
    });
  }
  const exportDir = flags.get("export-dir") ?? resolve(workDir, "export");
  const exported = await exportSource({
    plan: { ...plan, source: { ...plan.source, database_path: backupDatabase } },
    output_dir: exportDir,
  });
  // `exportSource` reports the directory *inside* the output root (the raw
  // tables); the state records the root, which is what the transform is given.
  const exportRoot = resolve(exported.output_dir, "..");
  const nextState = journal.advanceAtLeast(state, "exported", {
    export_dir: exportRoot,
    export_raw_dir: exported.output_dir,
    export_hash: exported.export_hash,
    last_completed_step: "export",
  });
  return {
    command: "export",
    ok: true,
    export_dir: exportRoot,
    export_raw_dir: exported.output_dir,
    manifest_path: exported.manifest_path,
    export_hash: exported.export_hash,
    database: backupDatabase,
    table_count: exported.manifest.table_count,
    row_total: exported.manifest.row_total,
    phase: nextState.phase,
    summary: `export ok: ${exported.manifest.table_count} tables, ${exported.manifest.row_total} rows`,
  };
}

/**
 * Where the managed object bytes are read from during the offline phases.
 *
 * The backup carries its own copy of the object root, and the transform
 * resolved resource fingerprints against it; verify has to read the same bytes
 * the transform hashed, so both phases agree on this answer by construction
 * rather than by repeating the same three-branch expression.
 */
function objectRootFor(state, dataRoot, override = null) {
  if (typeof override === "string" && override !== "") return override;
  const backupObjectRoot = typeof state.backup_dir === "string"
    ? resolve(state.backup_dir, "objects", "workspace_objects")
    : null;
  return backupObjectRoot && existsSync(backupObjectRoot)
    ? backupObjectRoot
    : resolve(dataRoot, "data", "workspace", "objects");
}

async function runTransform(flags) {
  const { journal, state, plan, dataRoot } = await loadMigrationContext(flags);
  requirePhaseAtLeast(state, "exported");
  const exportDir = state.export_dir;
  if (typeof exportDir !== "string" || !existsSync(resolve(exportDir, "raw", "manifest.json"))) {
    throw new MigrationError("MIGRATION_INPUT_CHANGED", null, { reason: "export_missing", export_dir: exportDir ?? null });
  }
  const objectRoot = objectRootFor(state, dataRoot, flags.get("object-root"));
  const transformDir = flags.get("transform-dir") ?? resolve(resolve(state.export_dir, ".."), "transform");
  const transformed = await transformSource({
    export_dir: exportDir,
    output_dir: transformDir,
    object_root: objectRoot,
    migration_id: state.migration_id,
    scope_id: flags.get("scope") ?? "personal",
  });
  const nextState = journal.advanceAtLeast(state, "transformed", {
    transform_dir: transformed.output_dir,
    transform_hash: transformed.transform_hash,
    last_completed_step: "transform",
  });
  return {
    command: "transform",
    ok: true,
    export_dir: exportDir,
    transform_dir: transformed.output_dir,
    object_root: objectRoot,
    transform_hash: transformed.transform_hash,
    tables: transformed.manifest.tables.length,
    rows: transformed.manifest.counts.reconciled_rows,
    phase: nextState.phase,
    summary: `transform ok: ${transformed.manifest.tables.length} target tables, ${transformed.manifest.counts.reconciled_rows} reconciled rows`,
  };
}

/**
 * Load the transformed rows into a staging database.
 *
 * Only the staging file is written; the export, the target rows, the backup and
 * the source are all read. `--rebuild` is the explicit answer to a crashed
 * earlier attempt.
 */
async function runImport(flags) {
  const { workDir, journal, state } = await loadMigrationContext(flags);
  requirePhaseAtLeast(state, "transformed");
  const exportDir = state.export_dir;
  const transformDir = state.transform_dir;
  if (typeof exportDir !== "string" || !existsSync(exportDir)) {
    throw new MigrationError("MIGRATION_PHASE_INVALID", "the export directory is not recorded", { reason: "export_missing", export_dir: exportDir ?? null });
  }
  if (typeof transformDir !== "string" || !existsSync(transformDir)) {
    throw new MigrationError("MIGRATION_PHASE_INVALID", "the transform directory is not recorded", { reason: "transform_missing", transform_dir: transformDir ?? null });
  }
  const importDir = flags.get("import-dir") ?? resolve(workDir, "import");
  const imported = await importSource({
    export_dir: exportDir,
    transform_dir: transformDir,
    output_dir: importDir,
    migration_id: state.migration_id,
    rebuild: flags.get("rebuild") === true,
  });
  const nextState = journal.advanceAtLeast(state, "imported", {
    staging_db: imported.staging_path,
    staging_sha256: imported.staging_sha256,
    import_manifest: imported.manifest_path,
    import_hash: imported.import_hash,
    last_completed_step: "import",
  });
  return {
    command: "import",
    ok: true,
    staging_db: imported.staging_path,
    staging_sha256: imported.staging_sha256,
    manifest_path: imported.manifest_path,
    import_hash: imported.import_hash,
    tables: imported.manifest.schema.table_count,
    entries: imported.manifest.counts.entries,
    revisions: imported.manifest.counts.revisions,
    phase: nextState.phase,
    summary: `import ok: ${imported.manifest.counts.entries} entries, ${imported.manifest.counts.revisions} revisions into ${imported.manifest.schema.table_count} tables`,
  };
}

/** Rebuild the index inside the staging database, from the current revisions. */
async function runIndex(flags) {
  const { journal, state } = await loadMigrationContext(flags);
  requirePhaseAtLeast(state, "imported");
  const stagingPath = state.staging_db;
  if (typeof stagingPath !== "string" || !existsSync(stagingPath)) {
    throw new MigrationError("MIGRATION_PHASE_INVALID", "the staging database is not recorded", { reason: "staging_db_missing", staging_db: stagingPath ?? null });
  }
  const db = createDatabase(stagingPath);
  let indexed;
  try {
    const schemaState = readSchemaState(db);
    if (schemaState.state !== "v2") {
      throw new MigrationError("MIGRATION_PHASE_INVALID", "the staging database is not a V2 schema", { reason: "staging_schema", state: schemaState.state });
    }
    indexed = buildKnowledgeIndex({ db });
    const report = { schema_version: 1, migration_id: state.migration_id, staging_sha256: state.staging_sha256 ?? null, ...indexed };
    const reportPath = resolve(resolve(stagingPath, ".."), INDEX_REPORT_FILE);
    const reportHash = atomicWriteJson(reportPath, report);
    const verification = verifyKnowledgeIndex({ db });
    const nextState = journal.advanceAtLeast(state, "indexed", {
      index_report: reportPath,
      index_hash: reportHash,
      index_verified: verification.ok === true,
      last_completed_step: "index",
    });
    return {
      command: "index",
      ok: true,
      staging_db: stagingPath,
      index_report: reportPath,
      index_hash: reportHash,
      entries: indexed.entries,
      active: indexed.active,
      unsearchable: indexed.unsearchable,
      tokens: indexed.tokens,
      terms: indexed.terms,
      tables: indexed.tables_after,
      verified: verification.ok === true,
      phase: nextState.phase,
      summary: `index ok: ${indexed.entries} entries (${indexed.active} active, ${indexed.unsearchable} unsearchable), ${indexed.terms} term rows`,
    };
  } finally {
    db.close();
  }
}

/**
 * Phase E, first half: reconcile the staging database against the artifacts.
 *
 * The report is written even when checks fail -- the operator needs to see
 * every failing check, not the first one -- and the phase only advances to
 * `reconciled` when nothing blocked.
 */
async function runVerify(flags) {
  const { journal, state, dataRoot } = await loadMigrationContext(flags);
  requirePhaseAtLeast(state, "indexed");
  const stagingPath = state.staging_db;
  if (typeof stagingPath !== "string" || !existsSync(stagingPath)) {
    throw new MigrationError("MIGRATION_PHASE_INVALID", "the staging database is not recorded", { reason: "staging_db_missing", staging_db: stagingPath ?? null });
  }
  const verified = await verifyMigration({
    staging_path: stagingPath,
    transform_dir: state.transform_dir,
    export_dir: state.export_dir,
    object_root: objectRootFor(state, dataRoot, flags.get("object-root")),
    migration_id: state.migration_id,
  });
  if (verified.ok !== true) {
    const first = verified.blocking_errors[0] ?? { code: "RECONCILIATION_FAILED", details: {} };
    throw new MigrationError(first.code, null, {
      report_path: verified.report_path,
      blocking_errors: verified.blocking_errors,
      ...first.details,
    });
  }
  const nextState = journal.advanceAtLeast(state, "reconciled", {
    migration_report: verified.report_path,
    migration_report_hash: verified.report_hash,
    acceptance_hash: verified.acceptance_hash,
    last_completed_step: "verify",
  });
  return {
    command: "verify",
    ok: true,
    staging_db: stagingPath,
    report_path: verified.report_path,
    report_hash: verified.report_hash,
    acceptance_hash: verified.acceptance_hash,
    checks: verified.checks.length,
    phase: nextState.phase,
    summary: `verify ok: ${verified.checks.length} checks, acceptance ${verified.acceptance_hash}`,
  };
}

/** Phase E, second half: run the user journeys on a copy of the staging file. */
async function runRehearse(flags) {
  const { workDir, journal, state } = await loadMigrationContext(flags);
  requirePhaseAtLeast(state, "reconciled");
  const stagingPath = state.staging_db;
  if (typeof stagingPath !== "string" || !existsSync(stagingPath)) {
    throw new MigrationError("MIGRATION_PHASE_INVALID", "the staging database is not recorded", { reason: "staging_db_missing", staging_db: stagingPath ?? null });
  }
  const rehearsed = await rehearseMigration({
    staging_path: stagingPath,
    work_dir: workDir,
    scope_id: flags.get("scope") ?? "personal",
  });
  if (rehearsed.ok !== true) {
    const first = rehearsed.blocking_errors[0] ?? { code: "REHEARSAL_FAILED", details: {} };
    throw new MigrationError(first.code, null, {
      report_path: rehearsed.report_path,
      blocking_errors: rehearsed.blocking_errors,
      ...first.details,
    });
  }
  const nextState = journal.advanceAtLeast(state, "rehearsed", {
    rehearsal_report: rehearsed.report_path,
    rehearsal_report_hash: rehearsed.report_hash,
    last_completed_step: "rehearse",
  });
  return {
    command: "rehearse",
    ok: true,
    staging_db: stagingPath,
    report_path: rehearsed.report_path,
    report_hash: rehearsed.report_hash,
    journeys: rehearsed.journeys.length,
    external_writes: rehearsed.external_writes,
    phase: nextState.phase,
    summary: `rehearse ok: ${rehearsed.journeys.length} journeys, ${rehearsed.external_writes} external writes`,
  };
}

/**
 * Phase F, step 1: replace the live database with the verified staging file.
 *
 * The maintenance gate is held across the swap so knowledge and resource
 * writers stop first; the marker is written inside `activateMigration` before
 * the rename, so a crash leaves the application refusing writes rather than
 * racing a half-replaced file.
 */
async function runActivate(flags) {
  const { journal, state, plan, dataRoot } = await loadMigrationContext(flags);
  requirePhaseAtLeast(state, "rehearsed");
  const stagingPath = state.staging_db;
  if (typeof stagingPath !== "string" || !existsSync(stagingPath)) {
    throw new MigrationError("MIGRATION_PHASE_INVALID", "the staging database is not recorded", { reason: "staging_db_missing", staging_db: stagingPath ?? null });
  }
  const databasePath = flags.get("database") ?? state.source_db_path ?? plan.source.database_path;
  const backupObjectRoot = typeof state.backup_dir === "string"
    ? resolve(state.backup_dir, "objects", "workspace_objects")
    : null;
  const targetDataRoot = flags.get("target-data-root")
    ? resolve(flags.get("target-data-root"))
    : dataRoot;
  const targetObjectRoot = resolve(targetDataRoot, "data", "workspace", "objects");
  const sourceObjectRoot = backupObjectRoot && existsSync(backupObjectRoot) ? backupObjectRoot : targetObjectRoot;

  const inheritedOwner = Number(process.env.ZYMAIL_MIGRATION_LOCKS_HELD_BY);
  const inherited = inheritedOwner === process.ppid && readMaintenanceLock()?.pid === inheritedOwner
    && readMaintenanceGate()?.pid === inheritedOwner;
  let ownsLocks = false;
  let inheritedLocks = false;
  if (!inherited) {
    try {
      acquireMaintenanceLock({ label: "migration-activate" });
      acquireMaintenanceGate({ label: "migration-activate" });
      ownsLocks = true;
    } catch {
      releaseMaintenanceLock();
      throw new MigrationError("MIGRATION_LOCKED", "another writer owns the maintenance gate", {
        reason: "maintenance_lock_owned",
      });
    }
  } else {
    transferMaintenanceLocks({ fromPid: inheritedOwner, toPid: process.pid });
    inheritedLocks = true;
  }
  let activated;
  let nextState;
  try {
    activated = await activateMigration({
      staging_path: stagingPath,
      database_path: databasePath,
      source_object_root: sourceObjectRoot,
      target_object_root: targetObjectRoot,
      marker_path: flags.get("marker") ?? null,
      migration_id: state.migration_id,
      backup_database_path: state.backup_database ?? null,
      confirm_manifest: flags.get("confirm-manifest") ?? null,
      expected_manifest_hash: verifiedManifestHash(state),
    });
    nextState = journal.advanceAtLeast(state, "activated_readonly", {
      active_database: databasePath,
      activated_at: activated.activated_at,
      activated_sha256: activated.activated_sha256,
      activated_tables: activated.tables,
      writes_enabled: false,
      last_completed_step: "activate",
    });
  } finally {
    if (inheritedLocks) {
      if (isProcessAlive(inheritedOwner)) {
        transferMaintenanceLocks({ fromPid: process.pid, toPid: inheritedOwner });
      }
    } else if (ownsLocks) {
      releaseMaintenanceGate();
      releaseMaintenanceLock();
    }
  }
  return {
    command: "activate",
    ok: true,
    database: databasePath,
    staging_sha256: activated.staging_sha256,
    activated_sha256: activated.activated_sha256,
    tables: activated.tables,
    objects: activated.objects,
    writes_enabled: false,
    phase: nextState.phase,
    summary: `activate ok: ${activated.tables} tables live, writes still closed until accept + enable-writes`,
  };
}

/** Phase F, step 2: accept the read-only activation, bound to its hash. */
async function runAccept(flags) {
  const { journal, state, plan } = await loadActivationContext(flags);
  requirePhaseAtLeast(state, "activated_readonly");
  const databasePath = state.active_database ?? flags.get("database") ?? state.source_db_path ?? plan.source.database_path;
  const accepted = await acceptActivation({
    database_path: databasePath,
    marker_path: flags.get("marker") ?? null,
    confirm_acceptance: flags.get("confirm-acceptance") ?? null,
    expected_acceptance_hash: state.acceptance_hash ?? null,
  });
  const nextState = journal.advanceAtLeast(state, "accepted", {
    accepted_at: accepted.status === "accepted" ? new Date().toISOString() : state.accepted_at ?? null,
    last_completed_step: "accept",
  });
  return {
    command: "accept",
    ok: true,
    database: databasePath,
    already_accepted: accepted.already_accepted === true,
    tables: accepted.tables ?? state.activated_tables ?? null,
    writes_enabled: false,
    phase: nextState.phase,
    summary: "accept ok: the read-only database is confirmed; writes remain closed",
  };
}

/** Phase F, step 3: open the database for business writes, with a second confirm. */
async function runEnableWrites(flags) {
  const { journal, state, plan } = await loadActivationContext(flags);
  requirePhaseAtLeast(state, "accepted");
  const databasePath = state.active_database ?? flags.get("database") ?? state.source_db_path ?? plan.source.database_path;
  const enabled = await enableWrites({
    database_path: databasePath,
    marker_path: flags.get("marker") ?? null,
    confirm_manifest: flags.get("confirm-manifest") ?? null,
    expected_manifest_hash: verifiedManifestHash(state),
  });
  const nextState = journal.advanceAtLeast(state, "writes_enabled", {
    writes_enabled: true,
    writes_opened_at: enabled.writes_opened_at ?? null,
    last_completed_step: "enable-writes",
  });
  return {
    command: "enable-writes",
    ok: true,
    database: databasePath,
    already_enabled: enabled.already_enabled === true,
    writes_enabled: true,
    phase: nextState.phase,
    summary: "enable-writes ok: the V2 database accepts business writes",
  };
}

/**
 * Restore the verified backup, or refuse because the new data would be lost.
 *
 * A rollback deliberately does not move the journal's phase ladder backwards:
 * the state records that a rollback happened instead, so a resumed migration
 * cannot silently re-enter activation against a restored V1 file.
 */
async function runRollback(flags) {
  const { journal, state, plan } = await loadActivationContext(flags);
  const databasePath = state.active_database ?? flags.get("database") ?? state.source_db_path ?? plan.source.database_path;
  const confirmHash = flags.get("confirm-manifest") ?? null;
  const rolled = await rollbackMigration({
    database_path: databasePath,
    backup_database_path: state.backup_database ?? null,
    marker_path: flags.get("marker") ?? null,
    snapshot_root: flags.get("snapshot-dir") ?? null,
    confirm_manifest: confirmHash,
    expected_manifest_hash: confirmHash ? verifiedManifestHash(state) : null,
  });
  const nextState = journal.writeState({
    ...state,
    rolled_back_at: rolled.restored_at,
    rollback_source: rolled.restored_from ?? null,
    writes_enabled: false,
    last_completed_step: "rollback",
  });
  return {
    command: "rollback",
    ok: true,
    database: databasePath,
    restored_from: rolled.restored_from ?? null,
    restored_at: rolled.restored_at,
    migrations: rolled.migrations,
    phase: nextState.phase,
    summary: "rollback ok: the verified backup is live again and the marker is cleared",
  };
}

async function main(argv) {
  const [subcommand, ...rest] = argv;
  if (!subcommand || subcommand === "--help" || subcommand === "help") {
    process.stdout.write(USAGE);
    return 0;
  }
  if (NOT_YET_IMPLEMENTED.includes(subcommand)) {
    const error = new MigrationError("MIGRATION_STEP_NOT_IMPLEMENTED", `\`${subcommand}\` is implemented in a later task`, { subcommand });
    process.stderr.write(`${error.code}: ${error.message}\n`);
    process.stdout.write(`${JSON.stringify({ command: subcommand, ok: false, error: error.toJSON() }, null, 2)}\n`);
    return 3;
  }
  if (![
    "plan", "backup", "export", "transform", "import", "index", "verify", "rehearse",
    "activate", "accept", "enable-writes", "rollback",
  ].includes(subcommand)) {
    process.stderr.write(`unknown subcommand: ${subcommand}\n${USAGE}`);
    return 2;
  }
  const flags = parseArgs(rest);
  if (flags.get("help") === true) {
    process.stdout.write(USAGE);
    return 0;
  }
  const runners = {
    plan: runPlan,
    backup: runBackup,
    export: runExport,
    transform: runTransform,
    import: runImport,
    index: runIndex,
    verify: runVerify,
    rehearse: runRehearse,
    activate: runActivate,
    accept: runAccept,
    "enable-writes": runEnableWrites,
    rollback: runRollback,
  };
  const result = await runners[subcommand](flags);
  emit(result, { json: flags.get("json") !== false });
  if (subcommand === "plan" && result.ok === false) return 4;
  return 0;
}

main(process.argv.slice(2))
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    if (error instanceof UsageError) {
      process.stderr.write(`usage error: ${error.message}\n${USAGE}`);
      process.exitCode = 2;
      return;
    }
    const code = migrationErrorCode(error);
    process.stderr.write(`${code}: ${error.message}\n`);
    process.stdout.write(`${JSON.stringify({
      ok: false,
      error: { code, message: error.message, next_action: error.next_action ?? null, details: error.details ?? {} },
    }, null, 2)}\n`);
    process.exitCode = 1;
  });
