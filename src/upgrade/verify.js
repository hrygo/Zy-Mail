import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createDatabase } from "../db/driver.js";
import { createSchemaV2 } from "../db/schema-v2.js";
import { hashFile } from "../migration-v2/backup.js";
import { columnsOf, storedHash } from "../migration-v2/import.js";
import { verifyKnowledgeIndex } from "../migration-v2/index.js";
import { atomicWriteJson } from "../migration-v2/journal.js";
import { planMigration } from "../migration-v2/plan.js";
import { readContractCheck, verifyMigration } from "../migration-v2/verify.js";
import { hashSourceValue, inspectSourceSchema, upgradeError } from "./catalog.js";
import { assertManagedPath, loadBoundSnapshot, runtimePointers } from "./input.js";
import { assertResourceTrees, inventoryHash } from "./inventory.js";
import { ARCHIVE_INSTALL_ROUTE } from "./policy.js";
import { backupResources, createSnapshotResourceResolver } from "./prepare.js";
import { detectUpgradeSource } from "./source.js";
import { targetSchemaIdentity, v2MigrationState } from "./v2.js";

/** Compare every stored value without exposing those values in the report. */
function compareFacts(before, after, { ignoreIndex = false } = {}) {
  const shape = inspectSourceSchema(before);
  const tables = [...shape.tables, ...shape.optional_tables.filter((name) => name === "oab_contacts")]
    .filter((name) => name !== "schema_migrations" && (!ignoreIndex || name !== "knowledge_terms"));
  const rows = [];
  for (const table of tables) {
    const columns = columnsOf(before, table).filter((name) =>
      !(ignoreIndex && table === "knowledge_entries" && name === "index_version"));
    const targetColumns = new Set(columnsOf(after, table));
    if (columns.some((name) => !targetColumns.has(name))) {
      rows.push({ table, ok: false, reason: "missing_columns" });
      continue;
    }
    const original = storedHash(before, table, columns);
    const candidate = storedHash(after, table, columns);
    rows.push({ table, ok: original.hash === candidate.hash && original.rows === candidate.rows,
      source_rows: original.rows, candidate_rows: candidate.rows,
      source_hash: original.hash, candidate_hash: candidate.hash });
  }
  return rows;
}

export async function verifyCandidate(args) {
  const { paths, policy, jobRoot, prepared: provided } = args;
  const acceptancePath = join(jobRoot, "acceptance.json");
  assertManagedPath(paths.home, acceptancePath, { regularFile: true });
  // Invalidate first: source identification, JSON parsing or file opening can
  // throw before a report is produced. No earlier acceptance may survive that.
  if (existsSync(acceptancePath)) atomicWriteJson(acceptancePath, {
    schema_version: 1, job_id: basename(jobRoot), phase: "verification_failed", ok: false,
    blocking_errors: [{ code: "UPGRADE_CANDIDATE_CONFLICT", check: "verification_incomplete" }],
  });
  const snapshot = loadBoundSnapshot(args);
  const preparedPath = join(jobRoot, "prepared.json");
  assertManagedPath(paths.home, preparedPath, { regularFile: true });
  const prepared = JSON.parse(readFileSync(preparedPath, "utf8"));
  const { prepared_hash: hash, ...body } = prepared;
  const candidatePath = join(jobRoot, "candidate.db");
  if (hashSourceValue(body) !== hash || prepared.phase !== "prepared" ||
      prepared.job_root !== jobRoot || prepared.source_manifest_hash !== snapshot.manifest_hash ||
      hashSourceValue(prepared.from) !== hashSourceValue(snapshot.from) ||
      hashSourceValue(prepared.to) !== hashSourceValue(snapshot.to) ||
      hashSourceValue(prepared.target_schema) !== hashSourceValue(policy.target_schema) ||
      prepared.candidate_database !== candidatePath ||
      (provided && (provided.candidate_database !== candidatePath || provided.prepared_hash !== hash))) {
    throw upgradeError("UPGRADE_JOB_CONFLICT", "Candidate is not bound to its trusted preparation record");
  }
  assertManagedPath(paths.home, candidatePath, { regularFile: true });
  const checks = [];
  const blockers = [];
  const record = (id, ok, detail = {}, code = "UPGRADE_CANDIDATE_CONFLICT") => {
    checks.push({ id, ok, ...detail });
    if (!ok) blockers.push({ code, check: id, ...detail });
  };
  const candidateHash = (await hashFile(candidatePath)).sha256;
  record("candidate_file", candidateHash === prepared.candidate_sha256);
  const archive = snapshot.from.route === ARCHIVE_INSTALL_ROUTE;
  const currentSource = await detectUpgradeSource({
    dbPath: paths.db, runtimeDir: paths.runtime_dir, markerPath: paths.activation_marker,
    policy, catalog: args.catalog, targetBuild: args.build, archiveOldData: archive,
  });
  record("active_source_identity", hashSourceValue(currentSource) === hashSourceValue(snapshot.from));
  record("runtime_pointers", hashSourceValue(runtimePointers(paths.app_root)) === hashSourceValue(snapshot.runtime_pointers));
  if (snapshot.backup) {
    record("immutable_backup", (await hashFile(snapshot.backup.database_path)).sha256 ===
      snapshot.backup.manifest.database.sha256);
  }
  for (const asset of snapshot.recovery_assets) {
    assertManagedPath(paths.home, paths[asset.kind], { regularFile: true });
    record(`active_asset:${asset.kind}`, (await hashFile(paths[asset.kind])).sha256 === asset.sha256);
    if (!asset.exists) continue;
    const path = join(jobRoot, asset.backup_path);
    assertManagedPath(paths.home, path, { regularFile: true });
    record(`recovery_asset:${asset.kind}`, (await hashFile(path)).sha256 === asset.sha256);
  }
  const db = createDatabase(candidatePath, { readonly: true });
  let sourceDb;
  try {
    record("integrity", db.prepare("PRAGMA integrity_check").get().integrity_check === "ok");
    record("foreign_keys", db.prepare("PRAGMA foreign_key_check").all().length === 0);
    const state = v2MigrationState(db);
    record("target_schema", state.status === "current" &&
      state.schema_hash === policy.target_schema.schema_hash &&
      hashSourceValue(targetSchemaIdentity()) === hashSourceValue(policy.target_schema));
    if (snapshot.backup && snapshot.from.route !== "fresh") {
      sourceDb = createDatabase(snapshot.backup.database_path, { readonly: true });
      const sourceShape = inspectSourceSchema(sourceDb);
      assertResourceTrees(paths.home);
      const activePlan = await planMigration({ source_database: paths.db, data_root: paths.home,
        work_dir: jobRoot, baseline: { tables: sourceShape.tables,
          applied_ids: sourceShape.migrations.map((row) => row.id) } });
      record("active_source_inventory", activePlan.ok && inventoryHash(activePlan) === snapshot.source_inventory_hash);
      // An archive preserves the original data for later migration. Its older
      // schema need not have the resource tables used by current migrations.
      const resolveResource = archive ? createSnapshotResourceResolver(snapshot) : backupResources(snapshot, sourceDb).resolver;
      for (const row of snapshot.backup.manifest.files) resolveResource(row.relative_path, { kind: row.kind });
      record("backup_resources", true, { files: snapshot.backup.manifest.files.length });
      if (archive) {
        const empty = createDatabase(":memory:");
        try {
          createSchemaV2(empty, { appVersion: args.build.target_version });
          const facts = compareFacts(empty, db, { ignoreIndex: true });
          record("archive_destination_empty", facts.every((row) => row.ok), { tables: facts });
        } finally { empty.close(); }
      } else {
        const candidateResources = backupResources(snapshot, db);
        for (const row of candidateResources.objects) {
          const file = prepared.legacy ? join(paths.objects_root, row.object_key) : row.backup_path;
          if (prepared.legacy) assertManagedPath(paths.home, file, { regularFile: true });
          record(`resource:${row.resource_id}`, (await hashFile(file)).sha256 === row.object_hash,
            {}, "UPGRADE_RESOURCE_UNAVAILABLE");
        }
        if (prepared.legacy) {
          const normalizedPath = join(jobRoot, "normalized.db");
          assertManagedPath(paths.home, normalizedPath, { regularFile: true });
          const normalized = createDatabase(normalizedPath, { readonly: true });
          try {
            const facts = compareFacts(sourceDb, normalized);
            record("legacy_normalization_facts", facts.every((row) => row.ok), { tables: facts });
          } finally { normalized.close(); }
        } else {
          const facts = compareFacts(sourceDb, db, { ignoreIndex: true });
          record("source_facts", facts.every((row) => row.ok), { tables: facts });
        }
      }
    } else {
      // An existing, genuinely empty database still has an immutable recovery
      // backup, but it has no application tables to reconcile.
      record("fresh_source", currentSource.route === "fresh" &&
        (Boolean(snapshot.backup) || !existsSync(paths.db)) && assertResourceTrees(paths.home) === 0);
    }
    const heads = db.prepare(`SELECT e.entry_id FROM knowledge_entries e
      LEFT JOIN knowledge_revisions r ON r.revision_id=e.current_revision_id AND r.entry_id=e.entry_id
      WHERE r.revision_id IS NULL`).all();
    record("revision_heads", heads.length === 0, { entries: heads.map((row) => row.entry_id) });
    const sources = db.prepare(`SELECT DISTINCT r.revision_id FROM knowledge_revisions r,
      json_each(r.citations_json) c LEFT JOIN knowledge_sources s
      ON s.source_version_id=json_extract(c.value,'$.source_version_id')
      WHERE json_extract(c.value,'$.source_version_id') IS NOT NULL AND s.source_version_id IS NULL`).all();
    record("knowledge_sources", sources.length === 0, { revisions: sources.map((row) => row.revision_id) });
    const index = verifyKnowledgeIndex({ db });
    record("knowledge_index", index.ok);
    const read = readContractCheck(db);
    const detail = read.detail;
    record("document_pages", read.ok, {
      checked: detail.checked, pages: detail.pages, blocks_checked: detail.blocks_checked,
      shortened_blocks: detail.shortened_blocks, full_text_displayed: detail.full_text_displayed,
      failed_entries: detail.failed_entries,
      failures: (detail.failures ?? []).map(({ entry_id, page, reason, code }) => ({ entry_id, page, reason, code })),
    });
  } catch (error) {
    // Errors may carry row values from low-level migrations. Only stable codes
    // cross this boundary; contents and diagnostic messages stay private.
    record("business_verification", false, {}, error.code ?? "UPGRADE_CANDIDATE_CONFLICT");
  } finally { sourceDb?.close(); db.close(); }
  if (prepared.legacy) {
    const legacy = prepared.legacy;
    for (const [key, expected] of [
      ["export_dir", join(jobRoot, "export")], ["transform_dir", join(jobRoot, "transform")],
      ["import_dir", join(jobRoot, "import")], ["rehearsal_report", join(jobRoot, "rehearsal", "rehearsal-report.json")],
    ]) {
      if (legacy[key] !== expected) throw upgradeError("UPGRADE_JOB_CONFLICT", "Legacy artifact path is not canonical");
      assertManagedPath(paths.home, expected, { directory: key.endsWith("_dir"), regularFile: !key.endsWith("_dir") });
    }
    try {
      const reconciled = await verifyMigration({ staging_path: candidatePath, import_dir: legacy.import_dir,
        export_dir: legacy.export_dir, transform_dir: legacy.transform_dir,
        object_root: paths.objects_root, migration_id: snapshot.job_id });
      record("legacy_reconciliation", reconciled.ok);
      const rehearsal = JSON.parse(readFileSync(legacy.rehearsal_report, "utf8"));
      record("offline_rehearsal", rehearsal.acceptance?.ok === true &&
        rehearsal.summary.external_writes === 0);
    } catch (error) { record("legacy_reconciliation", false, {}, error.code ?? "UPGRADE_CANDIDATE_CONFLICT"); }
  }
  const ok = blockers.length === 0;
  const report = { schema_version: 1, job_id: snapshot.job_id, phase: ok ? "verified" : "verification_failed",
    ok, external_writes: 0, candidate_sha256: candidateHash,
    source_manifest_hash: snapshot.manifest_hash, prepared_hash: hash,
    checks, blocking_errors: blockers };
  if (ok) report.acceptance_hash = hashSourceValue(report);
  const reportPath = join(jobRoot, "verification.json");
  atomicWriteJson(reportPath, report);
  // Reverification invalidates an older acceptance for changed candidate bytes.
  if (ok || existsSync(acceptancePath)) atomicWriteJson(acceptancePath, report);
  return { ok, job_id: snapshot.job_id, phase: report.phase, report_path: reportPath,
    external_writes: 0, blocking_errors: blockers,
    ...(ok ? { acceptance_hash: report.acceptance_hash } : {}) };
}
