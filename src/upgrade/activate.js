/**
 * Active-file operations run in the verified candidate package, with a parent
 * installation intent and persistent write gate. The journal belongs to the
 * installation coordinator; these phases return evidence for its completion.
 */
import { existsSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, join, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { createDatabase } from "../db/driver.js";
import { readMigrationMarker, writeMigrationMarker } from "../db/index.js";
import { activateMigration, acceptActivation, enableWrites, verifyActivatedDatabase } from "../migration-v2/activate.js";
import { BACKUP_DATABASE_FILE, MANIFEST_FILE, hashFile } from "../migration-v2/backup.js";
import { atomicWriteJson } from "../migration-v2/journal.js";
import { readContractCheck } from "../migration-v2/verify.js";
import { hashSourceValue, upgradeError } from "./catalog.js";
import { captureUpgradeDatabaseIdentity, verifyUpgradeDatabaseIdentity } from "./database-identity.js";
import { assertManagedPath, loadBoundSnapshot, runtimePointers } from "./input.js";
import { readUpgradeJournal } from "./journal.js";
import { createBackupResourceResolver } from "./legacy.js";
import { withUpgradeLocks } from "./service.js";

const ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const same = (a, b) => a !== undefined && b !== undefined && hashSourceValue(a) === hashSourceValue(b);
const conflict = (code = "UPGRADE_JOB_CONFLICT") => upgradeError(code, "The candidate phase requires verified installation evidence");
function readRecord(args, name) {
  const file = join(args.jobRoot, name);
  assertManagedPath(args.paths.home, file, { regularFile: true });
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { throw conflict(); }
}
function sealedRecord(args, name, field) {
  const record = readRecord(args, name);
  const { [field]: digest, ...body } = record;
  if (hashSourceValue(body) !== digest) throw conflict();
  return record;
}
function boundJournal(args, phase) {
  const loaded = readUpgradeJournal({ home: args.paths.home, jobRoot: args.jobRoot });
  const log = loaded.journal;
  const input = { from: args.source, to: args.build, paths: args.paths, job_root: args.jobRoot,
    policy_hash: args.policy.policy_hash, package_sha256: args.build.package_sha256,
    target_schema: args.policy.target_schema };
  if (!log || !same(log.input, input)) throw conflict();
  if (phase === "open-writes") {
    if (!loaded.writeIntent.valid || !(log.intent?.phase === "write_intent" ||
        log.phase === "write_intent" && log.intent === null)) throw conflict("UPGRADE_RECOVERY_REQUIRED");
  } else {
    const expected = phase === "db-switch" ? ["verified", "db_switched"] : ["runtime_switched", "accepted"];
    if (loaded.writeIntent.present || log.phase !== expected[0] || log.intent?.phase !== expected[1]) throw conflict();
  }
  return log;
}
async function activationPlan(args) {
  const snapshot = loadBoundSnapshot(args);
  const prepared = sealedRecord(args, "prepared.json", "prepared_hash");
  const acceptance = sealedRecord(args, "acceptance.json", "acceptance_hash");
  const events = readUpgradeJournal({ home: args.paths.home, jobRoot: args.jobRoot }).journal?.history ?? [];
  const evidence = phase => events.find(event => event.kind === "complete" && event.phase === phase)?.evidence;
  if (evidence("backed_up")?.snapshot_hash !== snapshot.manifest_hash ||
      evidence("prepared")?.prepared_hash !== prepared.prepared_hash ||
      evidence("verified")?.acceptance_hash !== acceptance.acceptance_hash) throw conflict();
  if (prepared.job_id !== basename(args.jobRoot) || prepared.job_root !== args.jobRoot ||
      prepared.phase !== "prepared" || !same(prepared.from, args.source) || !same(prepared.to, args.build) ||
      prepared.source_manifest_hash !== snapshot.manifest_hash ||
      prepared.candidate_database !== join(args.jobRoot, "candidate.db") ||
      !same(prepared.target_schema, args.policy.target_schema) ||
      acceptance.ok !== true || acceptance.phase !== "verified" ||
      acceptance.job_id !== prepared.job_id || acceptance.external_writes !== 0 ||
      acceptance.prepared_hash !== prepared.prepared_hash ||
      acceptance.source_manifest_hash !== snapshot.manifest_hash ||
      acceptance.candidate_sha256 !== prepared.candidate_sha256) throw conflict();
  // Recovery must revalidate its retained assets independently of the active
  // source, which may already have been atomically replaced.
  if (snapshot.backup) {
    if (snapshot.backup.database_path !== join(snapshot.backup.backup_dir, BACKUP_DATABASE_FILE) ||
        snapshot.backup.manifest_path !== join(snapshot.backup.backup_dir, MANIFEST_FILE) ||
        (await hashFile(snapshot.backup.database_path)).sha256 !== snapshot.backup.manifest.database.sha256) {
      throw conflict("UPGRADE_SOURCE_CONFLICT");
    }
    assertManagedPath(snapshot.backup.backup_dir, snapshot.backup.manifest_path, { regularFile: true });
    if (!same(JSON.parse(readFileSync(snapshot.backup.manifest_path, "utf8")), snapshot.backup.manifest)) throw conflict();
    const resolver = createBackupResourceResolver({ manifest: snapshot.backup.manifest,
      backupRoot: snapshot.backup.backup_dir, jobRoot: args.jobRoot, sourceRoots: snapshot.source_roots });
    for (const row of snapshot.backup.manifest.files) resolver(row.relative_path, { kind: row.kind });
  }
  const kinds = ["config", "activation_marker", "maintenance_marker"];
  if (!Array.isArray(snapshot.recovery_assets) || snapshot.recovery_assets.length !== kinds.length ||
      kinds.some(kind => snapshot.recovery_assets.filter(asset => asset.kind === kind).length !== 1)) throw conflict();
  for (const asset of snapshot.recovery_assets) {
    if (!asset.exists) {
      if (asset.exists !== false || asset.backup_path !== null || asset.sha256 !== null || asset.byte_size !== 0) throw conflict();
      continue;
    }
    if (asset.exists !== true || asset.backup_path !== `recovery/${asset.kind}`) throw conflict();
    const file = join(args.jobRoot, asset.backup_path);
    assertManagedPath(args.paths.home, file, { regularFile: true });
    const actual = await hashFile(file);
    if (actual.sha256 !== asset.sha256 || actual.size !== asset.byte_size) throw conflict("UPGRADE_SOURCE_CONFLICT");
  }
  assertManagedPath(args.paths.home, prepared.candidate_database, { regularFile: true });
  for (const path of [args.paths.db, `${args.paths.db}-wal`, `${args.paths.db}-shm`,
    `${prepared.candidate_database}-wal`, `${prepared.candidate_database}-shm`]) {
    assertManagedPath(args.paths.home, path, { regularFile: true });
  }
  if (existsSync(`${prepared.candidate_database}-wal`) || existsSync(`${prepared.candidate_database}-shm`)) {
    throw conflict("UPGRADE_CANDIDATE_CONFLICT");
  }
  if ((await hashFile(prepared.candidate_database)).sha256 !== prepared.candidate_sha256) {
    throw conflict("UPGRADE_CANDIDATE_CONFLICT");
  }
  return { snapshot, prepared, acceptance };
}
function assertTargetRuntime(args) {
  const versionDir = resolve(ROOT, "../..");
  const appRoot = args.paths.app_root ?? resolve(versionDir, "../..");
  const pointers = runtimePointers(appRoot);
  const expected = join(appRoot, "versions", args.build.target_version);
  assertManagedPath(appRoot, expected, { directory: true });
  if (!pointers.current?.exists || realpathSync(pointers.current.target) !== realpathSync(versionDir) ||
      realpathSync(versionDir) !== realpathSync(expected)) throw conflict("UPGRADE_BUILD_CONFLICT");
}
function markerForJob(args) {
  const marker = readMigrationMarker({ markerPath: args.paths.activation_marker });
  if (!marker || marker.migration_id !== basename(args.jobRoot) ||
      marker.database_path !== args.paths.db || marker.staging_path !== join(args.jobRoot, "candidate.db")) {
    throw conflict("UPGRADE_RECOVERY_REQUIRED");
  }
  return marker;
}
function assertActive(args, record) {
  if (record.schema_version !== 1 || record.job_id !== basename(args.jobRoot) ||
      !same(record.to, args.build) || !same(record.target_schema, args.policy.target_schema) ||
      !verifyUpgradeDatabaseIdentity({ identity: record.database_identity, home: args.paths.home,
        dbPath: args.paths.db, jobId: basename(args.jobRoot), targetSchema: args.policy.target_schema }).ok) {
    throw conflict("UPGRADE_RECOVERY_REQUIRED");
  }
}
async function assertObjectPaths(args, prepared) {
  const target = join(args.paths.home, "data", "workspace", "objects");
  const source = prepared.legacy ? args.paths.objects_root : target;
  const db = createDatabase(prepared.candidate_database, { readonly: true });
  try {
    for (const row of db.prepare(`SELECT object_key,object_hash FROM workspace_resources
      WHERE storage_class IN ('object','managed_object')`).all()) {
      const key = row.object_key;
      if (typeof key !== "string" || !key || win32.isAbsolute(key) ||
          key.split(/[\\/]/).some(part => !part || part === "." || part === "..")) {
        throw conflict("UPGRADE_RESOURCE_UNAVAILABLE");
      }
      for (const root of [source, target]) {
        assertManagedPath(args.paths.home, root, { directory: true });
        assertManagedPath(root, join(root, key), { regularFile: true });
      }
      const active = join(target, key);
      if (existsSync(active) && (await hashFile(active)).sha256 !== row.object_hash) {
        throw conflict("UPGRADE_RESOURCE_UNAVAILABLE");
      }
    }
  } finally { db.close(); }
  return { source, target };
}
function persist(args, name, body) {
  const path = join(args.jobRoot, name);
  assertManagedPath(args.paths.home, path, { regularFile: true });
  const record = { ...body, record_hash: hashSourceValue(body) };
  atomicWriteJson(path, record);
  return record;
}

function assertWriterQuiesced(args) {
  if (!existsSync(args.paths.db)) return;
  const db = createDatabase(args.paths.db, { timeout: 0 });
  try {
    db.exec("BEGIN IMMEDIATE");
    db.exec("ROLLBACK");
  } catch (error) {
    throw conflict([5, 6].includes(error.errcode) || /busy|locked/i.test(error.message ?? "")
      ? "UPGRADE_WRITER_ACTIVE" : "UPGRADE_RECOVERY_REQUIRED");
  } finally { db.close(); }
}

function fileIdentity(path) {
  if (!existsSync(path)) return null;
  const stat = statSync(path, { bigint: true });
  return { device: String(stat.dev), inode: String(stat.ino) };
}
function assertClosedActiveFile(args) {
  for (const suffix of ["-wal", "-shm"]) {
    const path = `${args.paths.db}${suffix}`;
    assertManagedPath(args.paths.home, path, { regularFile: true });
    // A matching main-file hash cannot conceal newly committed WAL frames.
    if (suffix === "-wal" && existsSync(path) && statSync(path).size > 0) throw conflict("UPGRADE_RECOVERY_REQUIRED");
  }
}
function persistActivation(args, plan, activatedHash) {
  const identity = captureUpgradeDatabaseIdentity({ home: args.paths.home, dbPath: args.paths.db,
    jobId: basename(args.jobRoot), targetSchema: args.policy.target_schema });
  return persist(args, "activation.json", { schema_version: 1, job_id: basename(args.jobRoot),
    phase: "db_switched", to: args.build, target_schema: args.policy.target_schema,
    prepared_hash: plan.prepared.prepared_hash, acceptance_hash: plan.acceptance.acceptance_hash,
    source_manifest_hash: plan.snapshot.manifest_hash, activated_sha256: activatedHash, database_identity: identity });
}
async function verifyCutoverRecord(args, plan) {
  const record = sealedRecord(args, "activation.json", "record_hash");
  assertActive(args, record);
  const marker = markerForJob(args);
  assertClosedActiveFile(args);
  const log = readUpgradeJournal({ home: args.paths.home, jobRoot: args.jobRoot }).journal;
  const acceptanceStarted = log?.phase === "runtime_switched" && log.intent?.phase === "accepted" ||
    log?.phase === "accepted" && log.intent === null;
  if (record.prepared_hash !== plan.prepared.prepared_hash ||
      record.acceptance_hash !== plan.acceptance.acceptance_hash ||
      record.source_manifest_hash !== plan.snapshot.manifest_hash ||
      !(marker.status === "activated_readonly" ||
        acceptanceStarted && marker.status === "accepted" && marker.acceptance_hash === record.acceptance_hash) ||
      marker.staging_sha256 !== plan.prepared.candidate_sha256 ||
      (await hashFile(args.paths.db)).sha256 !== record.activated_sha256) throw conflict("UPGRADE_RECOVERY_REQUIRED");
  return record;
}
async function verifyPendingSwap(args, plan) {
  const intent = sealedRecord(args, "swap-intent.json", "record_hash");
  const marker = markerForJob(args);
  if (intent.job_id !== basename(args.jobRoot) || !same(intent.to, args.build) ||
      intent.prepared_hash !== plan.prepared.prepared_hash ||
      intent.source_manifest_hash !== plan.snapshot.manifest_hash ||
      intent.candidate_sha256 !== plan.prepared.candidate_sha256 ||
      marker.staging_sha256 !== plan.prepared.candidate_sha256 ||
      !["activating", "activated_readonly"].includes(marker.status) ||
      marker.backup_database_path !== (plan.snapshot.backup?.database_path ?? null)) throw conflict();
  assertClosedActiveFile(args);
  const activeHash = (await hashFile(args.paths.db)).sha256;
  const actualFile = fileIdentity(args.paths.db);
  if (!actualFile || activeHash !== intent.expected_active_sha256 ||
      (plan.prepared.needs_swap ? same(actualFile, intent.original_file) : !same(actualFile, intent.original_file))) {
    throw conflict("UPGRADE_RECOVERY_REQUIRED");
  }
  return { marker, activeHash };
}

async function recoverMissingActivation(args, plan) {
  const { marker, activeHash } = await verifyPendingSwap(args, plan);
  assertWriterQuiesced(args);
  const roots = await assertObjectPaths(args, plan.prepared);
  const { copyManagedObjects } = await import("../migration-v2/activate.js");
  await copyManagedObjects({ staging_path: plan.prepared.candidate_database,
    source_object_root: roots.source, target_object_root: roots.target });
  const verified = verifyActivatedDatabase({ database_path: args.paths.db });
  if (!verified.ok) throw conflict("UPGRADE_CANDIDATE_CONFLICT");
  writeMigrationMarker({ ...marker, marker_path: undefined, status: "activated_readonly",
    activated_sha256: activeHash, tables: verified.tables }, { markerPath: args.paths.activation_marker });
  return persistActivation(args, plan, activeHash);
}

/** Read-only validation of a database switch, including before its journal commit. */
export async function verifyUpgradeCutover(args) {
  const loaded = readUpgradeJournal({ home: args.paths.home, jobRoot: args.jobRoot });
  const expected = { from: args.source, to: args.build, paths: args.paths, job_root: args.jobRoot,
    policy_hash: args.policy.policy_hash, package_sha256: args.build.package_sha256,
    target_schema: args.policy.target_schema };
  const stage = loaded.journal;
  const resumable = stage?.phase === "verified" && stage.intent?.phase === "db_switched" ||
    stage?.phase === "db_switched" && (stage.intent === null || stage.intent?.phase === "runtime_switched") ||
    stage?.phase === "runtime_switched" && (stage.intent === null || stage.intent?.phase === "accepted") ||
    stage?.phase === "accepted" && stage.intent === null;
  if (!same(stage?.input, expected) || loaded.code !== "OK" || !resumable ||
      loaded.writeIntent.present) throw conflict("UPGRADE_RECOVERY_REQUIRED");
  return withUpgradeLocks(args, async () => {
    const plan = await activationPlan(args);
    const recordPath = join(args.jobRoot, "activation.json");
    assertManagedPath(args.paths.home, recordPath, { regularFile: true });
    if (stage.phase === "verified" && !existsSync(recordPath)) {
      await verifyPendingSwap(args, plan);
      if (!verifyActivatedDatabase({ database_path: args.paths.db }).ok) throw conflict("UPGRADE_CANDIDATE_CONFLICT");
      return { phase: "db_switched" };
    }
    const record = await verifyCutoverRecord(args, plan);
    return { phase: "db_switched", activation_hash: record.record_hash };
  });
}

export async function switchUpgradeDatabase(args) {
  boundJournal(args, "db-switch");
  return withUpgradeLocks(args, async () => {
    const plan = await activationPlan(args);
    const recordPath = join(args.jobRoot, "activation.json");
    assertManagedPath(args.paths.home, recordPath, { regularFile: true });
    if (existsSync(recordPath)) {
      const record = await verifyCutoverRecord(args, plan);
      return { phase: "db_switched", activation_hash: record.record_hash };
    }
    const intentPath = join(args.jobRoot, "swap-intent.json");
    assertManagedPath(args.paths.home, intentPath, { regularFile: true });
    if (existsSync(intentPath)) {
      const record = await recoverMissingActivation(args, plan);
      return { phase: "db_switched", activation_hash: record.record_hash };
    }
    // Recheck all source facts immediately before touching active objects or DB.
    const check = await verifyPreparedUpgradeUnlocked(args);
    if (!check.ok || check.acceptance_hash !== plan.acceptance.acceptance_hash) throw conflict("UPGRADE_CANDIDATE_CONFLICT");
    assertWriterQuiesced(args);
    const roots = await assertObjectPaths(args, plan.prepared);
    persist(args, "swap-intent.json", { schema_version: 1, job_id: basename(args.jobRoot),
      to: args.build, prepared_hash: plan.prepared.prepared_hash,
      candidate_sha256: plan.prepared.candidate_sha256, source_manifest_hash: plan.snapshot.manifest_hash,
      original_file: fileIdentity(args.paths.db),
      expected_active_sha256: plan.prepared.needs_swap ? plan.prepared.candidate_sha256
        : (await hashFile(args.paths.db)).sha256 });
    let activatedHash;
    if (plan.prepared.needs_swap) {
      const activated = await activateMigration({
        staging_path: plan.prepared.candidate_database, database_path: args.paths.db,
        source_object_root: roots.source, target_object_root: roots.target,
        marker_path: args.paths.activation_marker, migration_id: basename(args.jobRoot),
        backup_database_path: plan.snapshot.backup?.database_path ?? null,
        confirm_manifest: plan.snapshot.manifest_hash, expected_manifest_hash: plan.snapshot.manifest_hash,
        strict_sidecars: true,
      });
      activatedHash = activated.activated_sha256;
    } else {
      activatedHash = (await hashFile(args.paths.db)).sha256;
      writeMigrationMarker({ migration_id: basename(args.jobRoot), database_path: args.paths.db,
        staging_path: plan.prepared.candidate_database, staging_sha256: plan.prepared.candidate_sha256,
        backup_database_path: plan.snapshot.backup?.database_path ?? null,
        activated_sha256: activatedHash, status: "activated_readonly" },
      { markerPath: args.paths.activation_marker });
    }
    const record = persistActivation(args, plan, activatedHash);
    return { phase: "db_switched", activation_hash: record.record_hash };
  });
}

// Called only while the same two locks already cover activation. Reacquiring
// them through verifyPreparedUpgrade would deadlock the candidate process.
async function verifyPreparedUpgradeUnlocked(args) {
  const { verifyCandidate } = await import("./verify.js");
  return verifyCandidate(args);
}

export async function acceptUpgradeDatabase(args) {
  boundJournal(args, "accept");
  return withUpgradeLocks(args, async () => {
    assertTargetRuntime(args);
    const plan = await activationPlan(args);
    const record = sealedRecord(args, "activation.json", "record_hash");
    assertActive(args, record);
    const marker = markerForJob(args);
    if (!["activated_readonly", "accepted"].includes(marker.status) ||
        marker.status === "accepted" && marker.acceptance_hash !== record.acceptance_hash ||
        record.acceptance_hash !== plan.acceptance.acceptance_hash ||
        (await hashFile(args.paths.db)).sha256 !== record.activated_sha256) throw conflict("UPGRADE_RECOVERY_REQUIRED");
    const body = { schema_version: 1, job_id: basename(args.jobRoot),
      activation_hash: record.record_hash, acceptance_hash: record.acceptance_hash };
    const expected = { ...body, record_hash: hashSourceValue(body) };
    const acceptedPath = join(args.jobRoot, "accepted.json");
    assertManagedPath(args.paths.home, acceptedPath, { regularFile: true });
    const existing = existsSync(acceptedPath) ? sealedRecord(args, "accepted.json", "record_hash") : null;
    if (existing && !same(existing, expected)) throw conflict("UPGRADE_RECOVERY_REQUIRED");
    const db = createDatabase(args.paths.db, { readonly: true });
    try {
      if (!readContractCheck(db).ok || !verifyActivatedDatabase({ database_path: args.paths.db }).ok) {
        throw conflict("UPGRADE_CANDIDATE_CONFLICT");
      }
    } finally { db.close(); }
    await acceptActivation({ database_path: args.paths.db, marker_path: args.paths.activation_marker,
      confirm_acceptance: record.acceptance_hash, expected_acceptance_hash: record.acceptance_hash });
    const accepted = existing ?? persist(args, "accepted.json", body);
    return { phase: "accepted", activation_hash: record.record_hash, acceptance_hash: accepted.acceptance_hash };
  });
}

export async function openUpgradeWrites(args) {
  boundJournal(args, "open-writes");
  assertTargetRuntime(args);
  const record = sealedRecord(args, "activation.json", "record_hash");
  assertActive(args, record);
  const accepted = sealedRecord(args, "accepted.json", "record_hash");
  if (accepted.job_id !== basename(args.jobRoot) || accepted.activation_hash !== record.record_hash ||
      accepted.acceptance_hash !== record.acceptance_hash) throw conflict("UPGRADE_RECOVERY_REQUIRED");
  const marker = markerForJob(args);
  if (marker.status === "writes_enabled" && !existsSync(args.paths.maintenance_marker)) {
    const opened = sealedRecord(args, "opened.json", "record_hash");
    if (opened.activation_hash !== record.record_hash || opened.accepted_hash !== accepted.record_hash ||
        opened.job_id !== basename(args.jobRoot)) throw conflict("UPGRADE_RECOVERY_REQUIRED");
    return { phase: "writes_open", activation_hash: record.record_hash, already_open: true };
  }
  return withUpgradeLocks(args, async () => {
    if (marker.status !== "accepted" && marker.status !== "writes_enabled" ||
        marker.acceptance_hash !== record.acceptance_hash ||
        (await hashFile(args.paths.db)).sha256 !== record.activated_sha256) throw conflict("UPGRADE_RECOVERY_REQUIRED");
    await enableWrites({ database_path: args.paths.db, marker_path: args.paths.activation_marker,
      confirm_manifest: record.source_manifest_hash, expected_manifest_hash: record.source_manifest_hash });
    persist(args, "opened.json", { schema_version: 1, job_id: basename(args.jobRoot),
      activation_hash: record.record_hash, accepted_hash: accepted.record_hash });
    // The separate write-intent has already survived both journal writes.
    // Removing this gate is the final operation which permits business writes.
    rmSync(args.paths.maintenance_marker);
    return { phase: "writes_open", activation_hash: record.record_hash, already_open: false };
  });
}
