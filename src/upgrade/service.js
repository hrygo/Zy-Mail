/**
 * Candidate preparation starts from a verified, immutable source snapshot.
 * This module never repairs the active database or substitutes an old backup
 * for the user's current data.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createDatabase } from "../db/driver.js";
import { captureBackup, hashFile } from "../migration-v2/backup.js";
import { atomicWriteJson } from "../migration-v2/journal.js";
import { planMigration } from "../migration-v2/plan.js";
import { hashSourceValue, inspectSourceSchema, loadSourceCatalog, upgradeError } from "./catalog.js";
import { assertManagedPath, runtimePointers, validateUpgradeInput } from "./input.js";
import { assertResourceTrees, inventoryHash } from "./inventory.js";
import { detectUpgradeSource } from "./source.js";
import { createUpgradeJournal, readUpgradeJournal } from "./journal.js";
import { prepareCandidate } from "./prepare.js";
import { verifyCandidate } from "./verify.js";
import { assertUpgradeOwnership, createUpgradeLock } from "./ownership.js";
import { ARCHIVE_INSTALL_ROUTE } from "./policy.js";

export { validateUpgradeInput } from "./input.js";

const conflict = () => upgradeError("UPGRADE_JOB_CONFLICT",
  "The installation parent must quiesce this exact source and bind the managed job");
function assertQuiesced({ paths, source, policy, build, jobRoot }) {
  let marker;
  try { marker = JSON.parse(readFileSync(paths.maintenance_marker, "utf8")); } catch { throw conflict(); }
  const keys = ["schema_version", "job_id", "phase", "parent_pid", "database_path", "job_root",
    "service_stopped", "source_hash", "policy_hash", "package_sha256"];
  if (!marker || Object.keys(marker).some((key) => !keys.includes(key)) ||
      marker.schema_version !== 1 || marker.job_id !== basename(jobRoot) || marker.phase !== "quiesced" ||
      marker.service_stopped !== true ||
      marker.database_path !== paths.db || marker.job_root !== jobRoot ||
      marker.source_hash !== hashSourceValue(source) || marker.policy_hash !== policy.policy_hash ||
      marker.package_sha256 !== build.package_sha256) throw conflict();
  assertUpgradeOwnership({ from: source, to: build, paths, job_root: jobRoot,
    policy_hash: policy.policy_hash, package_sha256: build.package_sha256, target_schema: policy.target_schema });
}
async function copyRecoveryAssets(paths, jobRoot) {
  const assets = [];
  for (const [kind, source] of [
    ["config", paths.config], ["activation_marker", paths.activation_marker],
    ["maintenance_marker", paths.maintenance_marker],
  ]) {
    assertManagedPath(paths.home, source, { regularFile: true });
    const before = await hashFile(source);
    if (before.sha256 === null) {
      assets.push({ kind, exists: false, backup_path: null, byte_size: 0, sha256: null });
      continue;
    }
    const backupPath = `recovery/${kind}`;
    const destination = join(jobRoot, "recovery", kind);
    assertManagedPath(paths.home, join(jobRoot, "recovery"), { directory: true });
    assertManagedPath(paths.home, destination, { regularFile: true });
    mkdirSync(join(jobRoot, "recovery"), { recursive: true, mode: 0o700 });
    if (existsSync(destination)) throw conflict();
    copyFileSync(source, destination);
    const after = await hashFile(destination);
    if (after.sha256 !== before.sha256 || after.size !== before.size ||
        (await hashFile(source)).sha256 !== before.sha256) {
      throw upgradeError("UPGRADE_SOURCE_CONFLICT", "A recovery asset changed during capture");
    }
    assets.push({ kind, exists: true, backup_path: backupPath, byte_size: after.size, sha256: after.sha256 });
  }
  return assets;
}

/**
 * A backup-specific inventory uses the already-reviewed source's exact schema,
 * not the later V1 normalization baseline. planMigration still runs every file,
 * integrity, fingerprint and unknown-table check and its failures stay fatal.
 */
function assertJob(args) {
  const { paths, source, policy, build, jobRoot, catalog = loadSourceCatalog() } = args;
  validateUpgradeInput({
    from: source, to: build, paths, job_root: jobRoot,
    policy_hash: policy?.policy_hash, package_sha256: build?.package_sha256,
    target_schema: policy?.target_schema,
  }, { policy });
  if (hashSourceValue(catalog) !== policy.catalog_hash) {
    throw upgradeError("UPGRADE_BUILD_CONFLICT", "Candidate source catalog does not match its package policy");
  }
  assertQuiesced(args);
}

export async function withUpgradeLocks(args, action) {
  assertJob(args);
  const input = { from: args.source, to: args.build, paths: args.paths, job_root: args.jobRoot,
    policy_hash: args.policy.policy_hash, package_sha256: args.build.package_sha256,
    target_schema: args.policy.target_schema };
  const gate = createUpgradeLock(input, "migration-maintenance.lock");
  const lock = createUpgradeLock(input, "thread-maintenance.lock");
  gate.acquire();
  try {
    lock.acquire();
    try { return await action(); } finally { lock.release(); }
  } finally { gate.release(); }
}

export async function captureUpgradeSnapshot(args = {}) {
  return withUpgradeLocks(args, () => captureSnapshotUnlocked(args));
}

export async function prepareUpgrade(args = {}) {
  return withUpgradeLocks(args, async () => {
    let journal = null;
    if (existsSync(join(args.jobRoot, "journal.json"))) {
      const loaded = readUpgradeJournal({ home: args.paths.home, jobRoot: args.jobRoot });
      const expected = { from: args.source, to: args.build, paths: args.paths, job_root: args.jobRoot,
        policy_hash: args.policy.policy_hash, package_sha256: args.build.package_sha256,
        target_schema: args.policy.target_schema };
      if (!loaded.journal || hashSourceValue(loaded.journal.input) !== hashSourceValue(expected) ||
          loaded.journal.phase !== "quiesced" || loaded.journal.intent?.phase !== "backed_up" ||
          loaded.writeIntent.present) throw conflict();
      journal = createUpgradeJournal({ input: expected, policy: args.policy });
    }
    const snapshot = await captureSnapshotUnlocked(args);
    journal?.complete("backed_up", { snapshot_hash: snapshot.manifest_hash,
      backup_database: snapshot.backup?.database_path ?? null,
      backup_sha256: snapshot.backup?.manifest.database.sha256 ?? null });
    journal?.begin("prepared", { snapshot_hash: snapshot.manifest_hash });
    const prepared = await prepareCandidate({ ...args, snapshot });
    journal?.complete("prepared", { prepared_hash: prepared.prepared_hash,
      candidate_sha256: prepared.candidate_sha256 });
    journal?.begin("verified", { prepared_hash: prepared.prepared_hash });
    const verified = await verifyCandidate({ ...args, prepared });
    if (!verified.ok) {
      throw upgradeError("UPGRADE_CANDIDATE_CONFLICT", "Candidate did not pass upgrade acceptance", {
        report_path: verified.report_path, blocking_errors: verified.blocking_errors,
      });
    }
    journal?.complete("verified", { acceptance_hash: verified.acceptance_hash,
      report_path: verified.report_path });
    return { ...prepared, phase: "verified", acceptance_hash: verified.acceptance_hash,
      report_path: verified.report_path };
  });
}

export async function verifyPreparedUpgrade(args = {}) {
  return withUpgradeLocks(args, () => verifyCandidate(args));
}

async function captureSnapshotUnlocked({
  paths, source, policy, build, jobRoot, catalog = loadSourceCatalog(), onInventory = null,
} = {}) {
  validateUpgradeInput({
    from: source, to: build, paths, job_root: jobRoot,
    policy_hash: policy?.policy_hash, package_sha256: build?.package_sha256,
    target_schema: policy?.target_schema,
  }, { policy });
  if (hashSourceValue(catalog) !== policy.catalog_hash) {
    throw upgradeError("UPGRADE_BUILD_CONFLICT", "Candidate source catalog does not match its package policy");
  }
  assertQuiesced({ paths, source, policy, build, jobRoot });
  if (existsSync(join(jobRoot, "snapshot.json"))) throw conflict();
      const current = await detectUpgradeSource({
        dbPath: paths.db, runtimeDir: paths.runtime_dir, markerPath: paths.activation_marker,
        policy, catalog, targetBuild: build, archiveOldData: source.route === ARCHIVE_INSTALL_ROUTE,
      });
      if (hashSourceValue(current) !== hashSourceValue(source)) {
        throw upgradeError("UPGRADE_SOURCE_CONFLICT", "Source identity changed after installation inspection");
      }
      assertQuiesced({ paths, source, policy, build, jobRoot });
      const resourceFiles = assertResourceTrees(paths.home);
      const pointers = runtimePointers(paths.app_root);
      if (source.route === "fresh" && resourceFiles > 0) {
        throw upgradeError("UPGRADE_SOURCE_IDENTITY_REQUIRED",
          "A missing or empty database with surviving application resources needs recovery");
      }
      if (source.route === "fresh" && !existsSync(paths.db)) {
        // Fresh candidate creation belongs to prepareUpgrade. This stage
        // preserves recovery assets even when there is no application DB.
        const assets = await copyRecoveryAssets(paths, jobRoot);
        if (existsSync(paths.db) || assertResourceTrees(paths.home) > 0 ||
            hashSourceValue(runtimePointers(paths.app_root)) !== hashSourceValue(pointers)) {
          throw upgradeError("UPGRADE_SOURCE_CONFLICT", "Fresh source changed while recovery assets were captured");
        }
        const finalSource = await detectUpgradeSource({
          dbPath: paths.db, runtimeDir: paths.runtime_dir, markerPath: paths.activation_marker,
          policy, catalog, targetBuild: build,
        });
        if (hashSourceValue(finalSource) !== hashSourceValue(source)) {
          throw upgradeError("UPGRADE_SOURCE_CONFLICT", "Fresh runtime or marker changed during capture");
        }
        assertQuiesced({ paths, source, policy, build, jobRoot });
        return persistSnapshot({ paths, source, build, jobRoot, backup: null, plan: null, assets, pointers });
      }
      const db = createDatabase(paths.db, { readonly: true });
      let actual;
      try { actual = inspectSourceSchema(db); } finally { db.close(); }
      const emptyFresh = source.route === "fresh" && actual.epoch === 0 && actual.user_version === 0 &&
        actual.tables.length === 0 && actual.migrations.length === 0;
      if (!emptyFresh && (actual.epoch !== source.epoch || actual.core_schema_hash !== source.schema_hash ||
          hashSourceValue(actual.migrations) !== hashSourceValue(source.migrations))) {
        throw upgradeError("UPGRADE_SOURCE_CONFLICT", "Source changed before its reviewed inventory was constructed");
      }
      const baseline = { tables: actual.tables, applied_ids: actual.migrations.map((row) => row.id) };
      const planArgs = { source_database: paths.db, data_root: paths.home, work_dir: jobRoot, baseline };
      const plan = { ...await planMigration(planArgs), source_schema_epoch: actual.epoch };
      if (!plan.ok || plan.source.foreign_key_violations !== 0) {
        throw upgradeError("UPGRADE_SOURCE_CONFLICT", "Reviewed source failed its backup inventory");
      }
      if (plan.space.sufficient === false) {
        throw upgradeError("UPGRADE_RESOURCE_UNAVAILABLE", "Insufficient disk space for a verified upgrade snapshot");
      }
      const backup = await captureBackup({
        plan, backup_root: paths.backup_root, confirm_quiesced: true,
        inventory_passes: 2, scope: "full", onInventory,
      });
      const assets = await copyRecoveryAssets(paths, jobRoot);
      // Check after the actual SQLite/resource copy too: the two pre-copy
      // passes alone cannot detect a same-row-count mutation during copying.
      assertResourceTrees(paths.home);
      const after = await planMigration(planArgs);
      if (!after.ok || inventoryHash(after) !== inventoryHash(plan) ||
          hashSourceValue(runtimePointers(paths.app_root)) !== hashSourceValue(pointers)) {
        throw upgradeError("UPGRADE_SOURCE_CONFLICT", "Source changed while its upgrade snapshot was captured");
      }
      assertQuiesced({ paths, source, policy, build, jobRoot });
      const finalSource = await detectUpgradeSource({
        dbPath: paths.db, runtimeDir: paths.runtime_dir, markerPath: paths.activation_marker,
        policy, catalog, targetBuild: build, archiveOldData: source.route === ARCHIVE_INSTALL_ROUTE,
      });
      if (hashSourceValue(finalSource) !== hashSourceValue(source)) {
        throw upgradeError("UPGRADE_SOURCE_CONFLICT", "Source runtime or marker changed during capture");
      }
      return persistSnapshot({ paths, source, build, jobRoot, backup, plan, assets, pointers });
}

function persistSnapshot({ paths, source, build, jobRoot, backup, plan, assets, pointers }) {
  const sourceManifest = join(jobRoot, "snapshot.json");
  const body = {
    schema_version: 1, phase: "backed_up", job_id: basename(jobRoot), job_root: jobRoot,
    from: source, to: build, route: source.route, paths,
    backup, source_roots: plan?.roots ?? [],
    original_database_exists: backup !== null,
    recovery_assets: assets, runtime_pointers: pointers,
    source_inventory_hash: plan ? inventoryHash(plan) : null,
  };
  const manifest = { ...body, manifest_hash: hashSourceValue(body) };
  atomicWriteJson(sourceManifest, manifest);
  return {
    phase: "backed_up", job_id: body.job_id, job_root: jobRoot, from: source, to: build,
    route: source.route, backup_database: backup?.database_path ?? null,
    backup_root: backup?.backup_dir ?? null, backup_manifest: backup?.manifest ?? null,
    source_manifest: sourceManifest, manifest_hash: manifest.manifest_hash,
    source_roots: body.source_roots, recovery_assets: assets,
  };
}
