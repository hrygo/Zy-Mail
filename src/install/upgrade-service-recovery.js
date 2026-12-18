/**
 * Recovery restores the original service before cutover. A closed-write job
 * can restore its original database/runtime pair when the sealed evidence
 * covers every transition already attempted.
 * A sealed abort receipt retires the job with its evidence intact.
 */
import { copyFileSync, existsSync, readFileSync, rmSync, statSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { createDatabase } from "../db/driver.js";
import { hashFile } from "../migration-v2/backup.js";
import { clearJournalSidecars } from "../migration-v2/database-sidecars.js";
import { atomicWriteJson } from "../migration-v2/journal.js";
import { planMigration } from "../migration-v2/plan.js";
import { hashSourceValue, inspectSourceSchema, upgradeError } from "../upgrade/catalog.js";
import { assertManagedPath, loadBoundSnapshot, runtimePointers } from "../upgrade/input.js";
import { assertResourceTrees, inventoryHash } from "../upgrade/inventory.js";
import { readUpgradeJournal, UPGRADE_PHASES } from "../upgrade/journal.js";
import { assertUpgradeOwnership } from "../upgrade/ownership.js";
import { ARCHIVE_INSTALL_ROUTE } from "../upgrade/policy.js";
import { detectUpgradeSource } from "../upgrade/source.js";
import { replacePath } from "./atomic.js";
import { replaceRuntimeLink } from "./runtime.js";
import { inspectRuntimeCutover } from "./upgrade-runtime.js";

const same = (a, b) => a !== undefined && b !== undefined && hashSourceValue(a) === hashSourceValue(b);
const fail = () => upgradeError("UPGRADE_RECOVERY_REQUIRED", "The original installation cannot be safely reopened");
const healthy = service => service?.ok === true && service.registered === true &&
  service.enabled === true && service.active === true && service.healthy === true;

function readRecord(home, path) {
  assertManagedPath(home, path, { regularFile: true });
  try {
    const record = JSON.parse(readFileSync(path, "utf8"));
    const { record_hash: hash, ...body } = record;
    if (hash !== hashSourceValue(body)) throw fail();
    return record;
  } catch { throw fail(); }
}
function databaseFile(input) {
  const { home, db } = input.paths;
  for (const file of [db, `${db}-wal`, `${db}-shm`]) assertManagedPath(home, file, { regularFile: true });
  if (!existsSync(db)) return { exists: false };
  const stat = statSync(db, { bigint: true });
  return { exists: true, device: String(stat.dev), inode: String(stat.ino) };
}

export async function captureOriginalInstallAssets({ paths, input, policy, catalog }) {
  const pointers = runtimePointers(paths.appRoot);
  const source = await detectUpgradeSource({ dbPath: input.paths.db,
    runtimeDir: input.paths.runtime_dir, markerPath: input.paths.activation_marker,
    policy, catalog, targetBuild: input.to, archiveOldData: input.from.route === ARCHIVE_INSTALL_ROUTE });
  if (!same(source, input.from)) throw fail();
  const result = { database_file: databaseFile(input), pointers };
  for (const kind of ["config", "activation_marker"]) {
    const path = input.paths[kind];
    assertManagedPath(input.paths.home, path, { regularFile: true });
    const hash = await hashFile(path);
    result[kind] = { sha256: hash.sha256, byte_size: hash.size };
  }
  return result;
}

function beforeCutover(loaded) {
  const journal = loaded.journal;
  const phase = journal?.intent?.phase ?? journal?.phase;
  return Boolean(journal && loaded.code === "OK" && !loaded.writeIntent.present &&
    !journal.write_intent && UPGRADE_PHASES.indexOf(phase) >= 0 &&
    UPGRADE_PHASES.indexOf(phase) < UPGRADE_PHASES.indexOf("db_switched"));
}

function noCutoverRecords(home, jobRoot) {
  return ["swap-intent.json", "activation.json", "skill.json", "accepted.json", "opened.json", "completion.json"].every(name => {
    const path = join(jobRoot, name);
    assertManagedPath(home, path, { regularFile: true });
    return !existsSync(path);
  });
}

export function isPreCutoverInstallJob(loaded, home, jobRoot) {
  return beforeCutover(loaded) && noCutoverRecords(home, jobRoot);
}

export function isJournalOnlyDbSwitch(loaded, home, jobRoot) {
  const journal = loaded.journal;
  return loaded.code === "OK" && journal?.phase === "verified" && journal.intent?.phase === "db_switched" &&
    !loaded.writeIntent.present && !journal.write_intent && noCutoverRecords(home, jobRoot);
}

/** Called with the original gate and both writer locks held. */
export async function verifyUnswitchedSource(input) {
  const { paths, job_root: jobRoot } = input;
  const loaded = readUpgradeJournal({ home: paths.home, jobRoot });
  if (!isJournalOnlyDbSwitch(loaded, paths.home, jobRoot) || !same(loaded.journal.input, input)) throw fail();
  assertUpgradeOwnership(input);
  const snapshot = loadBoundSnapshot({ paths, source: input.from, build: input.to, jobRoot });
  const backup = loaded.journal.history.find(event => event.kind === "complete" && event.phase === "backed_up");
  if (snapshot.manifest_hash !== backup?.evidence.snapshot_hash) throw fail();
  const resources = assertResourceTrees(paths.home);
  if (!snapshot.original_database_exists) {
    if (input.from.route !== "fresh" || existsSync(paths.db) || resources !== 0) throw fail();
    return;
  }
  if (!snapshot.backup) throw fail();
  const saved = await hashFile(snapshot.backup.database_path);
  if (saved.sha256 !== snapshot.backup.manifest.database.sha256 || saved.size !== snapshot.backup.manifest.database.byte_size) throw fail();
  const db = createDatabase(paths.db, { readonly: true });
  let shape;
  try { shape = inspectSourceSchema(db); } finally { db.close(); }
  const plan = await planMigration({ source_database: paths.db, data_root: paths.home, work_dir: jobRoot,
    baseline: { tables: shape.tables, applied_ids: shape.migrations.map(row => row.id) } });
  if (!plan.ok || inventoryHash(plan) !== snapshot.source_inventory_hash) throw fail();
}

export function restorableInstallPair(loaded) {
  const journal = loaded.journal;
  if (loaded.code !== "OK" || !journal || loaded.writeIntent.present || journal.write_intent) return null;
  const pendingDbSwitch = journal.phase === "verified" && journal.intent?.phase === "db_switched";
  if (journal.input.from.route === ARCHIVE_INSTALL_ROUTE &&
      (pendingDbSwitch || ["db_switched", "runtime_switched", "accepted"].includes(journal.phase) &&
      [undefined, "runtime_switched", "accepted"].includes(journal.intent?.phase))) return "archive";
  if (["legacy-to-v2", "v2-forward"].includes(journal.input.from.route) &&
      (pendingDbSwitch || journal.phase === "db_switched" && journal.intent === null)) return "direct";
  return null;
}

/** The coordinator has stopped the target and reverified its sealed cutover.
 * The two writer locks and the owner's write gate stay held here. */
export async function restoreInstallPair({ paths, input, versionDir, runtimeIdentity, pair }) {
  const { home, db, activation_marker: markerPath } = input.paths;
  const jobRoot = input.job_root;
  const loaded = readUpgradeJournal({ home, jobRoot });
  if (!pair || restorableInstallPair(loaded) !== pair || !same(input, loaded.journal.input)) throw fail();
  assertUpgradeOwnership(input);
  const installation = readRecord(home, join(jobRoot, "installation.json"));
  const activationPath = join(jobRoot, "activation.json");
  assertManagedPath(home, activationPath, { regularFile: true });
  // verify-cutover already proved the actual replacement and the sealed swap
  // intent when the process died before publishing an activation record.
  const activatedSha256 = loaded.journal.phase === "verified" && !existsSync(activationPath)
    ? readRecord(home, join(jobRoot, "swap-intent.json")).expected_active_sha256
    : readRecord(home, activationPath).activated_sha256;
  const original = installation.original_assets;
  const { backup, recovery_assets: assets, runtime_pointers: savedPointers } = loadBoundSnapshot({
    paths: input.paths, source: input.from, build: input.to, jobRoot,
  });
  if (!backup || !same(original.pointers, savedPointers) ||
      installation.input_hash !== loaded.journal.input_hash ||
      !same(installation.runtime_identity, runtimeIdentity) ||
      (await hashFile(db)).sha256 !== activatedSha256 ||
      (await hashFile(input.paths.config)).sha256 !== original.config.sha256 ||
      (await hashFile(`${db}-wal`)).size !== 0) throw fail();
  inspectRuntimeCutover({ input, paths, versionDir, original: original.pointers, runtimeIdentity });
  if (pair === "direct" && !same(runtimePointers(paths.appRoot), original.pointers)) throw fail();
  const marker = assets.find(asset => asset.kind === "activation_marker");
  if (!marker || marker.sha256 !== original.activation_marker.sha256) throw fail();

  const stagedDb = join(jobRoot, "restore-mail.db");
  assertManagedPath(home, stagedDb, { regularFile: true });
  if (existsSync(stagedDb)) throw fail();
  copyFileSync(backup.database_path, stagedDb);
  if ((await hashFile(stagedDb)).sha256 !== backup.manifest.database.sha256) throw fail();
  const stagedMarker = join(jobRoot, "restore-activation.json");
  if (marker.exists) {
    assertManagedPath(home, stagedMarker, { regularFile: true });
    if (existsSync(stagedMarker)) throw fail();
    copyFileSync(join(jobRoot, marker.backup_path), stagedMarker);
    if ((await hashFile(stagedMarker)).sha256 !== marker.sha256) throw fail();
  }
  clearJournalSidecars(db, { strict: true });
  replacePath(stagedDb, db);
  if (marker.exists) replacePath(stagedMarker, markerPath);
  else rmSync(markerPath);
  const actual = runtimePointers(paths.appRoot);
  for (const [name, link] of [["current", paths.currentLink], ["previous", paths.previousLink]]) {
    const wanted = original.pointers[name];
    if (same(actual[name], wanted)) continue;
    if (wanted.exists) replaceRuntimeLink(link, wanted.link_text);
    else unlinkSync(link);
  }
}

/**
 * This receipt proves an already-retired job, not the application's current
 * identity: a subsequent successful upgrade may legitimately change it.
 * The new installation still performs its own live source inspection.
 */
export function isRestoredInstallUpgrade({ home, jobRoot, loaded = readUpgradeJournal({ home, jobRoot }) }) {
  if (!existsSync(join(jobRoot, "aborted.json"))) return false;
  const record = readRecord(home, join(jobRoot, "aborted.json"));
  const pair = record.archive_pair === true ? "archive" : record.direct_pair === true ? "direct" : null;
  if (!(pair ? restorableInstallPair(loaded) === pair :
    isPreCutoverInstallJob(loaded, home, jobRoot) || isJournalOnlyDbSwitch(loaded, home, jobRoot))) throw fail();
  const installation = readRecord(home, join(jobRoot, "installation.json"));
  if (record.schema_version !== 1 || record.phase !== "restored" ||
      record.job_id !== basename(jobRoot) || installation.job_id !== record.job_id ||
      record.input_hash !== loaded.journal.input_hash ||
      installation.input_hash !== loaded.journal.input_hash ||
      record.journal_checksum !== loaded.journal.checksum ||
      record.installation_hash !== installation.record_hash ||
      !same(record.original_assets, installation.original_assets) ||
      !same(record.original_service, installation.original_service)) throw fail();
  return true;
}

/** Called by the coordinator while its installer lock remains held. */
export async function restoreOriginalInstallService({
  paths, input, policy, catalog, nodePath, inspect, stop, start, remove, pair = null, journalOnlyDbSwitch = false,
}) {
  const home = input.paths.home;
  const jobRoot = input.job_root;
  const loaded = readUpgradeJournal({ home, jobRoot });
  const canRestore = stage => pair ? restorableInstallPair(stage) === pair :
    journalOnlyDbSwitch ? isJournalOnlyDbSwitch(stage, home, jobRoot) : isPreCutoverInstallJob(stage, home, jobRoot);
  if (!canRestore(loaded)) throw fail();
  const installation = readRecord(home, join(jobRoot, "installation.json"));
  if (installation.job_id !== basename(jobRoot) ||
      installation.input_hash !== loaded.journal.input_hash ||
      !same(input, loaded.journal.input) || !installation.original_assets) throw fail();
  const verify = async () => {
    const actual = await captureOriginalInstallAssets({ paths, input, policy, catalog });
    const original = installation.original_assets;
    if (pair) {
      if (!actual.database_file.exists || !original.database_file.exists ||
          !same(actual.pointers, original.pointers) || !same(actual.config, original.config) ||
          !same(actual.activation_marker, original.activation_marker)) throw fail();
    } else if (!same(actual, original)) throw fail();
  };
  await verify();
  const markerPath = input.paths.maintenance_marker;
  assertManagedPath(home, markerPath, { regularFile: true });
  let gate = null;
  if (journalOnlyDbSwitch || existsSync(markerPath)) {
    gate = assertUpgradeOwnership(input);
  }
  const original = installation.original_service;
  if (typeof original.active !== "boolean" || typeof original.registered !== "boolean" ||
      typeof original.enabled !== "boolean") throw fail();
  let status = await inspect({ paths, nodePath });
  if (typeof status?.active !== "boolean") throw fail();
  // If stopping failed and the source is already running, leave it running.
  // It still needs the gate removed to recover cached writer connections.
  if (!original.active && status.active) {
    const stopped = await stop({ paths, nodePath });
    if (stopped?.ok !== true || stopped.active !== false) throw fail();
  }
  if (pair && !original.registered && status.registered) {
    const removed = await remove({ paths, nodePath });
    if (removed?.ok !== true) throw fail();
    status = await inspect({ paths, nodePath });
  }
  await verify();
  if (gate) {
    if (!same(JSON.parse(readFileSync(markerPath, "utf8")), gate)) throw fail();
    rmSync(markerPath);
  }
  try {
    let service = status;
    if (original.active && !status.active) {
      service = await start({ paths, nodePath, readonly: false, recovery: true });
      if (!healthy(service)) throw fail();
    }
    const after = await inspect({ paths, nodePath });
    if (after?.active !== original.active || after?.registered !== original.registered ||
        after?.enabled !== original.enabled) throw fail();
    await verify();
    // Another stage or write intent must not have appeared during service IO.
    const final = readUpgradeJournal({ home, jobRoot });
    if (!canRestore(final) || final.journal.checksum !== loaded.journal.checksum ||
        existsSync(markerPath)) throw fail();
    const body = { schema_version: 1, job_id: basename(jobRoot), phase: "restored",
      input_hash: loaded.journal.input_hash, journal_checksum: loaded.journal.checksum,
      installation_hash: installation.record_hash, original_assets: installation.original_assets,
      original_service: original,
      ...(pair === "archive" && { archive_pair: true }),
      ...(pair === "direct" && { direct_pair: true }) };
    atomicWriteJson(join(jobRoot, "aborted.json"), { ...body, record_hash: hashSourceValue(body) });
    return { ok: true, phase: "restored", service };
  } catch (error) {
    // Restoration did not finish; preserve the original evidence and keep
    // unsafe future writers closed. Never overwrite an unexpected new gate.
    if (gate && !existsSync(markerPath)) atomicWriteJson(markerPath, gate);
    throw error;
  }
}
