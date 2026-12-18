import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { createDatabase } from "../db/driver.js";
import { createSchemaV2 } from "../db/schema-v2.js";
import { hashFile } from "../migration-v2/backup.js";
import { exportSource } from "../migration-v2/export.js";
import { importSource } from "../migration-v2/import.js";
import { buildKnowledgeIndex, verifyKnowledgeIndex } from "../migration-v2/index.js";
import { atomicWriteJson } from "../migration-v2/journal.js";
import { loadAuditedBaseline, planMigration } from "../migration-v2/plan.js";
import { rehearseMigration } from "../migration-v2/rehearse.js";
import { transformSource } from "../migration-v2/transform.js";
import { verifyMigration } from "../migration-v2/verify.js";
import { hashSourceValue, upgradeError } from "./catalog.js";
import { assertManagedPath, loadBoundSnapshot } from "./input.js";
import { createBackupResourceResolver, normalizeLegacySnapshot } from "./legacy.js";
import { ARCHIVE_INSTALL_ROUTE } from "./policy.js";
import { runV2Migrations } from "./v2.js";

export function createSnapshotResourceResolver(snapshot) {
  return createBackupResourceResolver({
    manifest: snapshot.backup.manifest, backupRoot: snapshot.backup.backup_dir,
    jobRoot: snapshot.job_root, sourceRoots: snapshot.source_roots,
  });
}

/** Validate all retained resource references against the backup, never active paths. */
export function backupResources(snapshot, db) {
  if (!snapshot.backup) return { resolver: null, objects: [] };
  const resolver = createSnapshotResourceResolver(snapshot);
  for (const row of db.prepare("SELECT parsed_path FROM attachments WHERE parsed_path IS NOT NULL AND parsed_path <> ''").iterate()) {
    resolver(row.parsed_path);
  }
  const objects = db.prepare(`SELECT resource_id, object_key, object_hash FROM workspace_resources
    WHERE storage_class IN ('object','managed_object')`).all();
  for (const row of objects) {
    // The resolver rejects ambiguous, missing, changed and escaping keys.
    row.backup_path = resolver(row.object_key);
  }
  return { resolver, objects };
}

function retireKnowledgeFts(db) {
  const objects = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all();
  const tableTypes = new Map(db.prepare("PRAGMA table_list").all().map((row) => [row.name, row.type]));
  const roots = objects.filter((row) => row.type === "table" &&
    ["knowledge_fts", "evidence_fts"].includes(row.name) && tableTypes.get(row.name) === "virtual" &&
    /\bUSING\s+fts[345]\s*\(/i.test(row.sql ?? ""));
  if (!roots.length) return false;
  for (const root of roots) {
    // A normal fact table disguised as an FTS shadow must never be deleted.
    for (const row of objects.filter((row) => row.type === "table" && row.name.startsWith(`${root.name}_`))) {
      if (tableTypes.get(row.name) !== "shadow") {
        throw upgradeError("UPGRADE_SOURCE_CONFLICT", "A retired index name disguises an ordinary table");
      }
    }
  }
  db.transaction(() => {
    for (const row of objects.filter((row) => row.type === "trigger" &&
      /^(knowledge|evidence)_fts_(ai|ad|au|insert|update|delete)$/.test(row.name))) {
      db.exec(`DROP TRIGGER "${row.name}"`);
    }
    for (const root of roots) db.exec(`DROP TABLE "${root.name}"`);
  })();
  return true;
}

export async function prepareCandidate(args) {
  const { paths, source, policy, build, jobRoot, catalog, onPhase = null } = args;
  const snapshot = loadBoundSnapshot(args);
  const candidatePath = join(jobRoot, "candidate.db");
  assertManagedPath(paths.home, candidatePath, { regularFile: true });
  if (existsSync(candidatePath) || existsSync(join(jobRoot, "prepared.json"))) {
    throw upgradeError("UPGRADE_JOB_CONFLICT", "This installation job already has a candidate");
  }
  if (snapshot.backup && (await hashFile(snapshot.backup.database_path)).sha256 !== snapshot.backup.manifest.database.sha256) {
    throw upgradeError("UPGRADE_SOURCE_CONFLICT", "The immutable source backup changed");
  }
  let legacy = null;
  const initializeDatabase = source.route === "fresh" || source.route === ARCHIVE_INSTALL_ROUTE;
  let needsSwap = initializeDatabase || source.route === "legacy-to-v2";
  if (source.route === "legacy-to-v2") {
    const normalized = join(jobRoot, "normalized.db");
    assertManagedPath(paths.home, normalized, { regularFile: true });
    if (existsSync(normalized)) throw upgradeError("UPGRADE_JOB_CONFLICT", "Normalization target already exists");
    copyFileSync(snapshot.backup.database_path, normalized);
    // Reject unlisted historical paths before frozen V1 verification has any
    // opportunity to interpret them as local filesystem paths.
    const original = createDatabase(snapshot.backup.database_path, { readonly: true });
    try { backupResources(snapshot, original); } finally { original.close(); }
    await normalizeLegacySnapshot({
      snapshotPath: normalized, jobRoot, source, activeDatabasePath: paths.db, catalog,
    });
    await onPhase?.({ phase: "normalized" });
    const db = createDatabase(normalized, { readonly: true });
    let resources;
    try {
      resources = backupResources(snapshot, db);
    } finally { db.close(); }
    for (const row of resources.objects) {
      const destination = join(paths.objects_root, row.object_key);
      assertManagedPath(paths.home, destination, { regularFile: true });
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
      copyFileSync(row.backup_path, destination);
    }
    const plan = await planMigration({ source_database: normalized, data_root: jobRoot,
      work_dir: jobRoot, baseline: loadAuditedBaseline(new URL("./legacy-baseline.json", import.meta.url)) });
    const exportDir = join(jobRoot, "export");
    const transformDir = join(jobRoot, "transform");
    const importDir = join(jobRoot, "import");
    await exportSource({ plan, output_dir: exportDir });
    await transformSource({ export_dir: exportDir, output_dir: transformDir,
      object_root: paths.objects_root, migration_id: snapshot.job_id });
    const imported = await importSource({ export_dir: exportDir, transform_dir: transformDir,
      output_dir: importDir, migration_id: snapshot.job_id });
    // The importer publishes the canonical staging name only after its own checks.
    const staging = imported.staging_path ?? join(importDir, "staging.db");
    const indexed = createDatabase(staging);
    try { buildKnowledgeIndex({ db: indexed }); } finally { indexed.close(); }
    const verified = await verifyMigration({
      staging_path: staging, import_dir: importDir, export_dir: exportDir,
      transform_dir: transformDir, object_root: paths.objects_root, migration_id: snapshot.job_id,
    });
    if (!verified.ok) throw upgradeError("UPGRADE_CANDIDATE_CONFLICT", "Legacy conversion did not reconcile", {
      report_path: verified.report_path,
    });
    const rehearsal = await rehearseMigration({ staging_path: staging, work_dir: jobRoot });
    if (!rehearsal.ok || rehearsal.external_writes !== 0) {
      throw upgradeError("UPGRADE_CANDIDATE_CONFLICT", "Offline business rehearsal failed", { report_path: rehearsal.report_path });
    }
    legacy = { normalized_database: normalized, export_dir: exportDir, transform_dir: transformDir,
      import_dir: importDir, rehearsal_report: rehearsal.report_path };
    copyFileSync(staging, candidatePath);
  } else if (initializeDatabase) {
    const fresh = createDatabase(candidatePath);
    try { createSchemaV2(fresh, { appVersion: build.target_version }); } finally { fresh.close(); }
  } else if (["v2-forward", "reinstall"].includes(source.route)) {
    copyFileSync(snapshot.backup.database_path, candidatePath);
  } else {
    throw upgradeError("UPGRADE_JOB_CONFLICT", "An interrupted job must use the bound recovery route");
  }
  const candidate = createDatabase(candidatePath);
  let migrations;
  try {
    const retired = retireKnowledgeFts(candidate);
    migrations = runV2Migrations(candidate, { appVersion: build.target_version });
    const index = verifyKnowledgeIndex({ db: candidate });
    if (!index.ok) {
      buildKnowledgeIndex({ db: candidate });
      needsSwap = true;
    }
    needsSwap ||= retired || migrations.applied_ids.length > 0;
    candidate.exec("PRAGMA journal_mode=DELETE");
  } finally { candidate.close(); }
  await onPhase?.({ phase: "prepared" });
  const body = {
    schema_version: 1, phase: "prepared", job_id: snapshot.job_id, job_root: jobRoot,
    route: source.route, from: source, to: build, target_schema: policy.target_schema,
    candidate_database: candidatePath, candidate_sha256: (await hashFile(candidatePath)).sha256,
    source_manifest_hash: snapshot.manifest_hash, needs_swap: needsSwap, legacy, migrations,
  };
  const prepared = { ...body, prepared_hash: hashSourceValue(body) };
  atomicWriteJson(join(jobRoot, "prepared.json"), prepared);
  return prepared;
}
