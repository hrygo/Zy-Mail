/**
 * The installer owns service transitions and the durable journal. Database
 * phases execute in the independently verified installed candidate package.
 * Pre-write recovery restores a proven original pair. Later failures retain
 * the journal and the active pair for coordinated recovery.
 */
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createDatabase } from "../db/driver.js";
import { installUserService, readUserServiceStatus, stopUserService, uninstallUserService } from "../platform/index.js";
import { atomicWriteJson } from "../migration-v2/journal.js";
import { activateRuntimeCutover, inspectRuntimeCutover, verifyRuntimeCutover } from "./upgrade-runtime.js";
import { BACKUP_DATABASE_FILE, hashFile, MANIFEST_FILE } from "../migration-v2/backup.js";
import {
  createMigrationHandoff, MIGRATION_GUIDE_FILE, MIGRATION_HANDOFF_FILE, migrationHandoffRoot, readMigrationHandoff,
} from "../migration-v2/handoff.js";
import { hashSourceValue, upgradeError } from "../upgrade/catalog.js";
import { verifyUpgradeDatabaseIdentity } from "../upgrade/database-identity.js";
import { assertManagedPath, loadBoundSnapshot, runtimePointers, validateUpgradeInput } from "../upgrade/input.js";
import { createUpgradeJournal, readUpgradeJournal } from "../upgrade/journal.js";
import { createUpgradeLock, takeUpgradeOwnership } from "../upgrade/ownership.js";
import { ARCHIVE_INSTALL_ROUTE } from "../upgrade/policy.js";
import { activateVersion } from "./runtime.js";
import { beginSharedUpgradeDrain, readSharedServiceMode } from "./shared-service-handoff.js";
import { cleanupCompletedUpgradeArtifacts } from "./upgrade-retention.js";
import { captureOriginalInstallAssets, isJournalOnlyDbSwitch, isPreCutoverInstallJob, isRestoredInstallUpgrade,
  restorableInstallPair, restoreInstallPair, restoreOriginalInstallService, verifyUnswitchedSource } from "./upgrade-service-recovery.js";

const same = (a, b) => a !== undefined && b !== undefined && hashSourceValue(a) === hashSourceValue(b);
const fail = (code = "UPGRADE_RECOVERY_REQUIRED") =>
  upgradeError(code, "Installation upgrade could not verify its managed assets or service state");
const healthy = service => service?.ok === true && service.registered === true &&
  service.enabled === true && service.active === true && service.healthy === true;
const noNativeService = service => service?.active === false && service.registered === false &&
  service.enabled === false && service.code !== "SERVICE_UNSUPPORTED" &&
  !(service.definition_path && existsSync(service.definition_path));

function writerDrain(paths, stop) {
  let shared;
  return {
    async stop(options) {
      shared ??= beginSharedUpgradeDrain(paths);
      // Older standalone services can hold the writer lock without a shared instance.
      // Ask the service manager to stop them before waiting for that lock.
      const stopped = await stop(options);
      if (stopped?.ok !== true || stopped.active !== false) return stopped;
      try { await shared?.drain(); }
      catch { throw fail("UPGRADE_WRITER_ACTIVE"); }
      return stopped;
    },
    release() { shared?.release(); },
  };
}

function readRecord(home, path, digest = "record_hash") {
  assertManagedPath(home, path, { regularFile: true });
  let value;
  try { value = JSON.parse(readFileSync(path, "utf8")); } catch { throw fail(); }
  const { [digest]: hash, ...body } = value ?? {};
  if (hash !== hashSourceValue(body)) throw fail();
  return value;
}
function writeRecord(home, path, body) {
  assertManagedPath(home, path, { regularFile: true });
  const record = { ...body, record_hash: hashSourceValue(body) };
  atomicWriteJson(path, record);
  return record;
}

/** Output is control data only; candidate stderr and source contents stay local. */
export async function runInstalledCandidatePhase({
  phase, versionDir, inputPath, home, nodePath = process.execPath, spawnImpl = spawnSync,
} = {}) {
  const script = join(versionDir, "node_modules", "zymail", "scripts", "pipeline", "upgrade.js");
  let child;
  try {
    child = spawnImpl(nodePath, [script, "--phase", phase, "--input", inputPath], {
      cwd: versionDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ZYMAIL_HOME: home, ZYMAIL_AGENT_JSON: "1", NO_COLOR: "1" },
      maxBuffer: 4 * 1024 * 1024, timeout: 120_000,
    });
  } catch { throw fail("UPGRADE_CANDIDATE_CONFLICT"); }
  let payload;
  try { payload = JSON.parse(child.stdout); } catch { throw fail("UPGRADE_CANDIDATE_CONFLICT"); }
  if (child.error || child.status !== 0 || payload.status !== "ready" ||
      payload.code !== "OK" || payload.exit_code !== 0) {
    throw fail(/^(?:UPGRADE|MIGRATION)_[A-Z0-9_]+$/.test(payload?.code ?? "")
      ? payload.code : "UPGRADE_CANDIDATE_CONFLICT");
  }
  const expected = { prepare: "verified", verify: "verified", "db-switch": "db_switched", "verify-cutover": "db_switched",
    "verify-health": "health_verified",
    accept: "accepted", "open-writes": "writes_open" };
  if (payload.schema_version !== 1 || payload.data?.job_id !== basename(dirname(inputPath)) ||
      payload.data.phase !== expected[phase]) throw fail("UPGRADE_CANDIDATE_CONFLICT");
  return payload;
}

function assertRuntime(paths, versionDir, build) {
  assertManagedPath(paths.appRoot, versionDir, { directory: true });
  assertManagedPath(paths.appRoot, join(versionDir, ".runtime-identity.json"), { regularFile: true });
  let identity;
  try { identity = JSON.parse(readFileSync(join(versionDir, ".runtime-identity.json"), "utf8")); }
  catch { throw fail("UPGRADE_BUILD_CONFLICT"); }
  const expected = { version: build.target_version, build_id: build.build_id,
    package_sha256: build.package_sha256, source_revision: build.source_revision,
    policy_hash: build.policy_hash, migration_bundle_hash: build.migration_bundle_hash };
  if (versionDir !== join(paths.versionsDir, build.target_version) ||
      Object.entries(expected).some(([key, value]) => identity[key] !== value)) throw fail("UPGRADE_BUILD_CONFLICT");
  return identity;
}

function writerProbe(input) {
  const { home, db: file } = input.paths;
  for (const path of [file, `${file}-wal`, `${file}-shm`]) assertManagedPath(home, path, { regularFile: true });
  if (!existsSync(file)) return;
  const db = createDatabase(file, { timeout: 0 });
  try { db.exec("BEGIN IMMEDIATE"); db.exec("ROLLBACK"); }
  catch { throw fail("UPGRADE_WRITER_ACTIVE"); }
  finally { db.close(); }
}

/** Locks cover only parent probing; child database phases take their own locks. */
async function withParentLocks(input, action) {
  const locks = ["migration-maintenance.lock", "thread-maintenance.lock"].map(name => createUpgradeLock(input, name));
  locks[0].acquire();
  try { locks[1].acquire(); try { return await action(); } finally { locks[1].release(); } }
  finally { locks[0].release(); }
}

function readCompletedInstallUpgrade({ paths, jobRoot, build }) {
  const loaded = readUpgradeJournal({ home: paths.zymailHome, jobRoot });
  if (!loaded.journal || loaded.journal.phase !== "completed" || !loaded.writeIntent.valid ||
      !same(loaded.journal.input.to, build)) throw fail();
  const record = readRecord(paths.zymailHome, join(jobRoot, "completion.json"));
  const activation = readRecord(paths.zymailHome, join(jobRoot, "activation.json"));
  const accepted = readRecord(paths.zymailHome, join(jobRoot, "accepted.json"));
  const opened = readRecord(paths.zymailHome, join(jobRoot, "opened.json"));
  const input = loaded.journal.input;
  const expectedPaths = {
    home: paths.zymailHome, db: join(paths.zymailHome, "data", "mail.db"),
    config: join(paths.zymailHome, "config.toml"),
    activation_marker: join(paths.zymailHome, "data", "migration", "activation-marker.json"),
    maintenance_marker: join(paths.zymailHome, "data", "upgrade", "maintenance.json"),
    backup_root: join(jobRoot, "backups"), objects_root: join(jobRoot, "objects"),
  };
  if (input.job_root !== jobRoot || Object.entries(expectedPaths).some(([key, value]) => input.paths[key] !== value) ||
      input.paths.app_root !== null && input.paths.app_root !== paths.appRoot ||
      input.paths.runtime_dir !== null && input.paths.runtime_dir !== paths.currentLink) throw fail();
  for (const file of [input.paths.activation_marker, input.paths.maintenance_marker]) {
    assertManagedPath(paths.zymailHome, file, { regularFile: true });
  }
  const completion = loaded.journal.history.find(event => event.kind === "complete" && event.phase === "completed");
  const pointers = runtimePointers(paths.appRoot);
  const target = join(paths.versionsDir, build.target_version);
  assertRuntime(paths, target, build);
  let marker;
  try { marker = JSON.parse(readFileSync(input.paths.activation_marker, "utf8")); } catch { throw fail(); }
  if (record.job_id !== basename(jobRoot) || activation.job_id !== record.job_id ||
      accepted.job_id !== record.job_id || opened.job_id !== record.job_id ||
      !same(record.to, build) || !same(activation.to, build) ||
      !same(activation.target_schema, input.target_schema) ||
      accepted.activation_hash !== activation.record_hash ||
      accepted.acceptance_hash !== activation.acceptance_hash ||
      record.activation_hash !== activation.record_hash || record.opened_hash !== opened.record_hash ||
      record.runtime_hash !== hashSourceValue(pointers) || completion?.evidence.completion_hash !== record.record_hash ||
      opened.activation_hash !== activation.record_hash || opened.accepted_hash !== accepted.record_hash ||
      marker.migration_id !== basename(jobRoot) || marker.status !== "writes_enabled" ||
      existsSync(input.paths.maintenance_marker) || !pointers.current.exists ||
      realpathSync(pointers.current.target) !== realpathSync(target) ||
      !verifyUpgradeDatabaseIdentity({ identity: activation.database_identity,
        home: input.paths.home, dbPath: input.paths.db, jobId: basename(jobRoot), targetSchema: input.target_schema }).ok) {
    throw fail();
  }
  if (record.service_mode !== undefined) {
    const installation = readRecord(paths.zymailHome, join(jobRoot, "installation.json"));
    if (record.service_mode !== "on_demand" || installation.service_mode !== record.service_mode ||
        installation.input_hash !== loaded.journal.input_hash) throw fail();
  }
  return { input, serviceMode: record.service_mode };
}

async function completedInstallUpgrade({ paths, jobRoot, build }) {
  const { input, serviceMode } = readCompletedInstallUpgrade({ paths, jobRoot, build });
  let handoff;
  if (input.from.route === ARCHIVE_INSTALL_ROUTE) {
    const { backup } = loadBoundSnapshot({ paths: input.paths, source: input.from, build, jobRoot });
    if (!backup || backup.database_path !== join(backup.backup_dir, BACKUP_DATABASE_FILE) ||
        backup.manifest_path !== join(backup.backup_dir, MANIFEST_FILE)) throw fail();
    assertManagedPath(input.paths.backup_root, backup.database_path, { regularFile: true });
    assertManagedPath(input.paths.backup_root, backup.manifest_path, { regularFile: true });
    const saved = await hashFile(backup.database_path);
    if (saved.sha256 !== backup.manifest.database.sha256 || saved.size !== backup.manifest.database.byte_size ||
        !same(JSON.parse(readFileSync(backup.manifest_path, "utf8")), backup.manifest)) throw fail();
    const from = input.from.version;
    const to = build.target_version;
    handoff = { status: "pending", source_version: from, target_version: to,
      backup_path: backup.database_path, backup_manifest_path: backup.manifest_path,
      prompt: `请将 Zy-Mail ${from} 的只读备份「${backup.database_path}」迁移到本机 ${to}，先核验备份并备份新库，在隔离副本试迁和对账，校验通过后合入新库并报告结果。` };
  }
  return { status: "ready", phase: "completed", code: "OK", job_id: basename(jobRoot),
    from_version: input.from.version, to_version: build.target_version, route: input.from.route,
    report_path: join(jobRoot, "verification.json"), state: { status: "current" },
    ...(serviceMode && { service_mode: serviceMode }),
    ...(handoff ? { migration_handoff: handoff } : {}),
    next_actions: [], no_op: true, rollback_allowed: false };
}

function readCompletedMigrationHandoff({ paths, jobRoot, build, loaded }) {
  if (!loaded.journal || loaded.journal.phase !== "backed_up" || loaded.journal.intent !== null ||
      loaded.writeIntent.present || !same(loaded.journal.input.to, build)) throw fail();
  const input = loaded.journal.input;
  const record = readRecord(paths.zymailHome, join(jobRoot, "handoff-record.json"));
  if (record.job_id !== basename(jobRoot) || typeof record.handoff_path !== "string") throw fail();
  const handoffDir = dirname(record.handoff_path);
  const handoffId = basename(handoffDir);
  if (!/^mh_[0-9TZ-]+_[a-f0-9]{8}_[a-f0-9]{8}$/u.test(handoffId) ||
      record.handoff_path !== join(migrationHandoffRoot(paths), handoffId, MIGRATION_HANDOFF_FILE)) throw fail();
  const guidePath = join(handoffDir, MIGRATION_GUIDE_FILE);
  assertManagedPath(paths.zymailHome, record.handoff_path, { regularFile: true });
  assertManagedPath(paths.zymailHome, guidePath, { regularFile: true });
  if (lstatSync(record.handoff_path).size > 128 * 1024) throw fail();
  const { handoff_id, handoff_path, guide_path } = JSON.parse(readFileSync(record.handoff_path, "utf8"));
  if (handoff_id !== handoffId || handoff_path !== record.handoff_path || guide_path !== guidePath) throw fail();
  const handoff = readMigrationHandoff(record.handoff_path);
  if (record.handoff_hash !== handoff.handoff_hash ||
      handoff.source_version !== input.from.version ||
      handoff.target_version !== build.target_version) throw fail();
  const target = join(paths.versionsDir, build.target_version);
  assertRuntime(paths, target, build);
  const pointers = runtimePointers(paths.appRoot);
  const source = join(paths.versionsDir, input.from.version);
  if (handoff.target_version_dir !== target || handoff.target_runtime !== join(target, "node_modules", "zymail") ||
      handoff.target_cli !== join(handoff.target_runtime, "bin", "zy-mail.js") ||
      !pointers.current.exists || realpathSync(paths.versionsDir) !== realpathSync(dirname(source)) ||
      realpathSync(pointers.current.target) !== realpathSync(source) ||
      realpathSync(handoff.source_runtime) !== realpathSync(source) ||
      existsSync(input.paths.maintenance_marker)) throw fail();
  return { job_id: basename(jobRoot), job_root: jobRoot, handoff };
}

/** Read a caller-bound installed handoff without starting the migration. */
export function readBoundInstallMigration({ paths, jobId, sourceVersion, targetVersion, buildId, packageSha256 }) {
  if (typeof jobId !== "string" || !/^up_[a-f0-9-]{1,64}$/u.test(jobId)) throw fail();
  const jobRoot = join(paths.zymailHome, "data", "upgrade", "jobs", jobId);
  assertManagedPath(paths.zymailHome, jobRoot, { directory: true });
  const loaded = readUpgradeJournal({ home: paths.zymailHome, jobRoot });
  const input = loaded.journal?.input;
  const build = input?.to;
  if (loaded.code !== "OK" || input.from.version !== sourceVersion || build.target_version !== targetVersion ||
      build.build_id !== buildId || build.package_sha256 !== packageSha256) throw fail();
  const { handoff } = readCompletedMigrationHandoff({ paths, jobRoot, build, loaded });
  if (handoff.status !== "pending") throw fail();
  assertManagedPath(paths.appRoot, handoff.target_runtime, { directory: true });
  assertManagedPath(paths.appRoot, handoff.target_cli, { regularFile: true });
  assertManagedPath(paths.zymailHome, handoff.backup_path, { regularFile: true });
  assertManagedPath(paths.zymailHome, handoff.backup_manifest_path, { regularFile: true });
  if (lstatSync(handoff.backup_path).size !== handoff.backup_database_bytes ||
      !lstatSync(handoff.backup_manifest_path).isFile()) throw fail();
  return handoff;
}

/** Inspect every retained job before staging another target or changing policy. */
export function inspectInstallUpgradeJobs({ paths, build }) {
  const root = join(paths.zymailHome, "data", "upgrade", "jobs");
  assertManagedPath(paths.zymailHome, root, { directory: true });
  if (!existsSync(root)) return null;
  let completed = null;
  let recovery = null;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const jobRoot = join(root, entry.name);
    assertManagedPath(paths.zymailHome, jobRoot, { directory: true });
    if (!entry.isDirectory()) throw fail();
    const loaded = readUpgradeJournal({ home: paths.zymailHome, jobRoot });
    const handoffRecord = join(jobRoot, "handoff-record.json");
    if (isRestoredInstallUpgrade({ home: paths.zymailHome, jobRoot, loaded }) &&
        !(loaded.journal?.phase === "backed_up" && existsSync(handoffRecord))) continue;
    if (!loaded.journal || loaded.code !== "OK") throw fail();
    if (loaded.journal.phase === "backed_up" && existsSync(handoffRecord)) {
      const handoff = readCompletedMigrationHandoff({ paths, jobRoot, build, loaded });
      if (completed) throw fail();
      completed = handoff;
      continue;
    }
    if (loaded.journal.phase !== "completed") {
      const preCutover = isPreCutoverInstallJob(loaded, paths.zymailHome, jobRoot);
      const resumable = preCutover || loaded.journal.phase === "verified" && loaded.journal.intent?.phase === "db_switched" ||
        loaded.journal.phase === "db_switched" &&
          (loaded.journal.intent === null || loaded.journal.intent?.phase === "runtime_switched") ||
        loaded.journal.phase === "runtime_switched" &&
          (loaded.journal.intent === null || loaded.journal.intent?.phase === "accepted") ||
        loaded.journal.phase === "accepted" && loaded.journal.intent === null;
      if (!resumable || loaded.writeIntent.present || loaded.journal.write_intent ||
          !same(loaded.journal.input.to, build) || recovery) throw fail();
      recovery = { job_id: entry.name, job_root: jobRoot, input: loaded.journal.input, resume: true,
        ...(preCutover && { pre_cutover: true }) };
      continue;
    }
    if (same(loaded.journal.input.to, build)) {
      const { input } = readCompletedInstallUpgrade({ paths, jobRoot, build });
      completed = { job_id: entry.name, job_root: jobRoot, input };
    }
  }
  if (recovery && completed) throw fail();
  return recovery ?? completed;
}

export async function runInstallUpgrade({
  paths, inspection, versionDir, nodePath = process.execPath,
  jobId = `up_${randomUUID()}`, allowOnDemand = false, reuseOnDemand = false, adapters = {},
} = {}) {
  let input;
  let skill;
  let service;
  let gateCreated = false;
  let policy;
  let onDemand = false;
  const sameBuildTakeover = reuseOnDemand && !allowOnDemand && inspection?.source?.route === "reinstall";
  const jobRoot = join(paths.zymailHome, "data", "upgrade", "jobs", jobId);
  const phase = async name => (adapters.runCandidatePhase ?? runInstalledCandidatePhase)({
    phase: name, versionDir, inputPath: join(jobRoot, "input.json"), home: paths.zymailHome, nodePath });
  const log = () => createUpgradeJournal({ input, policy });
  const stop = adapters.stopService ?? stopUserService;
  const cutover = writerDrain(paths, options => onDemand ? { ok: true, active: false } : stop(options));
  const inspect = adapters.inspectService ?? readUserServiceStatus;
  const start = adapters.startService ?? installUserService;
  const quiesce = async () => {
    const stopped = await cutover.stop({ paths, nodePath });
    const observed = await inspect({ paths, nodePath });
    if (stopped?.ok !== true || stopped.active !== false || observed?.active !== false ||
        (onDemand && !noNativeService(observed))) throw fail("UPGRADE_WRITER_ACTIVE");
  };
  const requireServiceMode = mode => {
    if (mode === "on_demand" && !allowOnDemand) throw fail("UPGRADE_ON_DEMAND_REATTACH_REQUIRED");
    if (mode !== "on_demand" && allowOnDemand) throw fail("UPGRADE_STANDALONE_REQUIRED");
  };
  const complete = async root => {
    const result = await completedInstallUpgrade({ paths, jobRoot: root, build: inspection.build });
    if (sameBuildTakeover && result.service_mode === "on_demand") await adapters.beforeCutover?.();
    else requireServiceMode(result.service_mode);
    await cleanupCompletedUpgradeArtifacts(paths.zymailHome, root);
    return result;
  };
  let recoveryAuthorizationFailed = false;
  let recoveringExisting = false;
  let recoveringBeforeCutover = false;
  const authorizeRecovery = async () => {
    try { await adapters.authorizeRecovery?.(); }
    catch (error) {
      recoveryAuthorizationFailed = true;
      throw error;
    }
  };
  const finish = async ({ pointers, runtimeIdentity, recovering = false }) => {
    const build = input.to;
    const activation = readRecord(paths.zymailHome, join(jobRoot, "activation.json"));
    const state = log().current();
    const runtimeOptions = { input, paths, versionDir, original: pointers, runtimeIdentity };
    if (state.phase === "db_switched") {
      if (state.intent && state.intent.phase !== "runtime_switched") throw fail("UPGRADE_JOB_CONFLICT");
      inspectRuntimeCutover(runtimeOptions);
      if (!state.intent) log().begin("runtime_switched", { runtime_identity: runtimeIdentity });
      await adapters.prepareRuntime?.({ paths, versionDir });
      const current = await activateRuntimeCutover({
        ...runtimeOptions, activate: adapters.activateRuntime ?? activateVersion,
      });
      if (!current.current.exists || realpathSync(current.current.target) !== realpathSync(versionDir)) throw fail("UPGRADE_BUILD_CONFLICT");
      skill = await (adapters.installSkill ?? (() => ({ status: "skipped" })))({ paths, upgrade: { input, policy } });
      if (!["installed", "skipped"].includes(skill?.status)) throw fail("UPGRADE_SKILL_CONFLICT");
      const skillBody = { schema_version: 1, job_id: jobId, skill };
      const skillPath = join(jobRoot, "skill.json");
      if (existsSync(skillPath)) {
        if (!same(readRecord(paths.zymailHome, skillPath), {
          ...skillBody, record_hash: hashSourceValue(skillBody) })) throw fail("UPGRADE_SKILL_CONFLICT");
      } else writeRecord(paths.zymailHome, skillPath, skillBody);
      log().complete("runtime_switched", { runtime_identity: runtimeIdentity,
        current: current.current, previous: current.previous, skill_backups: skill });
    } else {
      if (!(state.phase === "runtime_switched" && (state.intent === null || state.intent?.phase === "accepted") ||
          state.phase === "accepted" && state.intent === null)) throw fail("UPGRADE_JOB_CONFLICT");
      const current = verifyRuntimeCutover(runtimeOptions);
      const completed = state.history.find(event => event.kind === "complete" && event.phase === "runtime_switched");
      const savedSkill = readRecord(paths.zymailHome, join(jobRoot, "skill.json"));
      if (!same(completed?.evidence.runtime_identity, runtimeIdentity) ||
          !same(completed?.evidence.current, current.current) || !same(completed?.evidence.previous, current.previous) ||
          savedSkill.job_id !== jobId || !same(savedSkill.skill, completed?.evidence.skill_backups)) throw fail("UPGRADE_JOB_CONFLICT");
      skill = await (adapters.installSkill ?? (() => ({ status: "skipped" })))({
        paths, upgrade: { input, policy, verify_only: true },
      });
      if (!same(skill, savedSkill.skill)) throw fail("UPGRADE_SKILL_CONFLICT");
    }
    if (onDemand) await phase("verify-health");
    else {
      service = await start({ paths, nodePath, readonly: true });
      if (!healthy(service)) throw fail("UPGRADE_SERVICE_UNAVAILABLE");
    }
    await quiesce();
    if (log().current().phase === "runtime_switched") {
      if (!log().current().intent) log().begin("accepted");
      await phase("accept");
      log().complete("accepted", { acceptance_hash: activation.acceptance_hash });
    }
    const acceptedBody = { schema_version: 1, job_id: jobId,
      activation_hash: activation.record_hash, acceptance_hash: activation.acceptance_hash };
    if (!same(readRecord(paths.zymailHome, join(jobRoot, "accepted.json")), {
      ...acceptedBody, record_hash: hashSourceValue(acceptedBody) })) throw fail();
    if (recovering) await authorizeRecovery();
    log().begin("write_intent", { database_identity: activation.database_identity });
    await phase("open-writes");
    log().complete("write_intent");
    if (onDemand) {
      if (!noNativeService(await inspect({ paths, nodePath }))) throw fail("UPGRADE_WRITER_ACTIVE");
    } else {
      service = await start({ paths, nodePath, readonly: false });
      if (!healthy(service)) throw fail("UPGRADE_SERVICE_UNAVAILABLE");
    }
    log().begin("completed");
    const completion = writeRecord(paths.zymailHome, join(jobRoot, "completion.json"), {
      schema_version: 1, job_id: jobId, to: build, activation_hash: activation.record_hash,
      completed_at: new Date().toISOString(),
      opened_hash: readRecord(paths.zymailHome, join(jobRoot, "opened.json")).record_hash,
      runtime_hash: hashSourceValue(runtimePointers(paths.appRoot)),
      ...(onDemand && { service_mode: "on_demand" }),
    });
    log().complete("completed", { completion_hash: completion.record_hash });
    return { ...await complete(jobRoot), no_op: false, skill, service };
  };
  const resume = async loaded => {
    const retained = inspectInstallUpgradeJobs({ paths, build: inspection.build });
    if (!retained?.resume || retained.job_root !== jobRoot || !loaded.journal) throw fail();
    input = loaded.journal.input;
    policy = inspection.policy;
    validateUpgradeInput(input, { policy, expectedHome: paths.zymailHome });
    assertManagedPath(paths.zymailHome, join(jobRoot, "input.json"), { regularFile: true });
    if (!same(input.from, inspection.source) || !same(input.to, inspection.build) ||
        input.paths.app_root !== null && input.paths.app_root !== paths.appRoot ||
        input.paths.runtime_dir !== null && input.paths.runtime_dir !== paths.currentLink ||
        !same(JSON.parse(readFileSync(join(jobRoot, "input.json"), "utf8")), input)) throw fail("UPGRADE_JOB_CONFLICT");
    const runtimeIdentity = assertRuntime(paths, versionDir, input.to);
    const installation = readRecord(paths.zymailHome, join(jobRoot, "installation.json"));
    if (installation.input_hash !== loaded.journal.input_hash ||
        !same(installation.runtime_identity, runtimeIdentity)) throw fail();
    if (installation.service_mode !== undefined && installation.service_mode !== "on_demand") throw fail();
    requireServiceMode(installation.service_mode);
    onDemand = installation.service_mode === "on_demand";
    if (retained.pre_cutover) {
      recoveringBeforeCutover = true;
      throw fail("UPDATE_INSTALLER_INTERRUPTED");
    }
    const snapshot = readRecord(paths.zymailHome, join(jobRoot, "snapshot.json"), "manifest_hash");
    const pointers = installation.original_assets?.pointers;
    if (!same(snapshot.paths, input.paths) || !same(snapshot.from, input.from) || !same(snapshot.to, input.to) ||
        (await hashFile(input.paths.config)).sha256 !== installation.original_assets?.config.sha256 ||
        (await hashFile(input.paths.maintenance_marker)).sha256 !==
          snapshot.recovery_assets.find(asset => asset.kind === "maintenance_marker")?.sha256) throw fail();
    if (["runtime_switched", "accepted"].includes(loaded.journal.phase)) {
      verifyRuntimeCutover({ input, paths, versionDir, original: pointers, runtimeIdentity });
    } else if (loaded.journal.intent?.phase === "runtime_switched") {
      inspectRuntimeCutover({ input, paths, versionDir, original: pointers, runtimeIdentity });
    } else if (!same(runtimePointers(paths.appRoot), pointers)) throw fail();
    takeUpgradeOwnership(input);
    await quiesce();
    await withParentLocks(input, () => writerProbe(input));
    await authorizeRecovery();
    if (loaded.journal.phase === "verified") {
      await phase("db-switch");
      const activation = readRecord(paths.zymailHome, join(jobRoot, "activation.json"));
      log().complete("db_switched", { database_identity: activation.database_identity,
        activated_sha256: activation.activated_sha256 });
    } else await phase("verify-cutover");
    return { ...await finish({ pointers, runtimeIdentity, recovering: true }), recovered: true };
  };
  try {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(jobId) ||
        inspection?.status !== "ready") throw fail("UPGRADE_JOB_CONFLICT");
    assertManagedPath(paths.zymailHome, jobRoot, { directory: true });
    if (existsSync(join(jobRoot, "journal.json"))) {
      recoveringExisting = true;
      const loaded = readUpgradeJournal({ home: paths.zymailHome, jobRoot });
      if (loaded.journal?.phase === "completed") return await complete(jobRoot);
      return await resume(loaded);
    }
    const completed = inspectInstallUpgradeJobs({ paths, build: inspection.build });
    if (completed) {
      if (completed.resume) throw fail();
      return await complete(completed.job_root);
    }
    assertManagedPath(paths.zymailHome, join(paths.zymailHome, "data", "upgrade", "maintenance.json"), { regularFile: true });
    if (existsSync(join(paths.zymailHome, "data", "upgrade", "maintenance.json"))) throw fail();
    const { source, build } = inspection;
    policy = inspection.policy;
    const runtimeIdentity = assertRuntime(paths, versionDir, build);
    const pointers = runtimePointers(paths.appRoot);
    const jobPaths = { home: paths.zymailHome, db: join(paths.zymailHome, "data", "mail.db"),
      config: join(paths.zymailHome, "config.toml"),
      activation_marker: join(paths.zymailHome, "data", "migration", "activation-marker.json"),
      maintenance_marker: join(paths.zymailHome, "data", "upgrade", "maintenance.json"),
      app_root: pointers.current.exists ? paths.appRoot : null,
      runtime_dir: pointers.current.exists ? paths.currentLink : null,
      backup_root: join(jobRoot, "backups"), objects_root: join(jobRoot, "objects") };
    input = { from: source, to: build, paths: jobPaths, job_root: jobRoot,
      policy_hash: policy.policy_hash, package_sha256: build.package_sha256, target_schema: policy.target_schema };
    validateUpgradeInput(input, { policy });
    const initialService = await inspect({ paths, nodePath });
    const sharedMode = readSharedServiceMode(paths);
    if (sameBuildTakeover && sharedMode === "on_demand") {
      if (!pointers.current.exists || pointers.current.target !== realpathSync(versionDir)) throw fail("UPGRADE_BUILD_CONFLICT");
      await adapters.beforeCutover?.();
      // The installer starts the native service through the shared writer gate.
      return { status: "ready", phase: "completed", code: "OK", route: source.route,
        from_version: source.version, to_version: build.target_version, state: { status: "current" },
        next_actions: [], no_op: true, rollback_allowed: false };
    }
    onDemand = sharedMode === "on_demand" && initialService?.registered !== true;
    requireServiceMode(onDemand ? "on_demand" : "standalone");
    if (onDemand && !noNativeService(initialService)) throw fail("UPGRADE_SERVICE_UNAVAILABLE");
    if (!onDemand && (typeof initialService?.active !== "boolean" || initialService.code === "SERVICE_MANAGER_REQUIRED" ||
        initialService.code === "SERVICE_UNSUPPORTED")) throw fail("UPGRADE_SERVICE_UNAVAILABLE");
    mkdirSync(jobRoot, { recursive: true, mode: 0o700 });
    const inputPath = join(jobRoot, "input.json");
    assertManagedPath(paths.zymailHome, inputPath, { regularFile: true });
    if (existsSync(inputPath)) throw fail("UPGRADE_JOB_CONFLICT");
    atomicWriteJson(inputPath, input);
    writeRecord(paths.zymailHome, join(jobRoot, "installation.json"), { schema_version: 1,
      job_id: jobId, input_hash: hashSourceValue(input), runtime_identity: runtimeIdentity,
      original_assets: await captureOriginalInstallAssets({ paths, input, policy, catalog: inspection.catalog }),
      original_service: { active: initialService.active, registered: initialService.registered === true,
        enabled: initialService.enabled === true },
      ...(onDemand && { service_mode: "on_demand" }) });
    log().begin("quiesced", { current: pointers.current, previous: pointers.previous });
    await quiesce();
    await withParentLocks(input, async () => {
      // Persist the gate before probing so a cached new-runtime writer also
      // refuses. Old runtime processes must already be stopped independently.
      atomicWriteJson(jobPaths.maintenance_marker, { schema_version: 1, job_id: jobId,
        phase: "quiesced", parent_pid: process.pid, database_path: jobPaths.db, job_root: jobRoot,
        service_stopped: true, source_hash: hashSourceValue(source),
        policy_hash: policy.policy_hash, package_sha256: build.package_sha256 });
      gateCreated = true;
      writerProbe(input);
    });
    log().complete("quiesced");
    log().begin("backed_up");
    await phase("prepare");
    // The candidate completed three transitions; reload the parent's handle.
    if (log().current().phase !== "verified") throw fail("UPGRADE_CANDIDATE_CONFLICT");
    await phase("verify");
    await adapters.beforeCutover?.();
    log().begin("db_switched");
    await phase("db-switch");
    const activation = readRecord(paths.zymailHome, join(jobRoot, "activation.json"));
    log().complete("db_switched", { database_identity: activation.database_identity,
      activated_sha256: activation.activated_sha256 });
    return await finish({ pointers, runtimeIdentity });
  } catch (error) {
    // Restore only a sealed pair while the original write gate remains held.
    const started = existsSync(join(jobRoot, "journal.json"));
    let recovery = null;
    if (started && input && policy) {
      try {
        const loaded = readUpgradeJournal({ home: paths.zymailHome, jobRoot });
        const journalOnlyDbSwitch = recoveryAuthorizationFailed &&
          isJournalOnlyDbSwitch(loaded, paths.zymailHome, jobRoot);
        const restorable = journalOnlyDbSwitch ? null : restorableInstallPair(loaded);
        const pair = restorable === "archive" || recoveryAuthorizationFailed ? restorable : null;
        if (recoveringExisting && !recoveringBeforeCutover && !journalOnlyDbSwitch && !pair) throw fail();
        if (pair) {
          takeUpgradeOwnership(input);
          await quiesce();
          await phase("verify-cutover");
          const runtimeIdentity = assertRuntime(paths, versionDir, input.to);
          await withParentLocks(input, async () => {
            writerProbe(input);
            await restoreInstallPair({ paths, input, versionDir, runtimeIdentity, pair });
          });
        } else if (journalOnlyDbSwitch || recoveringBeforeCutover && existsSync(input.paths.maintenance_marker)) {
          takeUpgradeOwnership(input);
          await withParentLocks(input, async () => {
            writerProbe(input);
            if (journalOnlyDbSwitch) await verifyUnswitchedSource(input);
          });
        }
        recovery = await restoreOriginalInstallService({ paths, input, policy, catalog: inspection.catalog, nodePath,
          inspect: async options => {
            const observed = await inspect(options);
            if (onDemand && !noNativeService(observed)) throw fail("UPGRADE_WRITER_ACTIVE");
            return observed;
          }, stop, start, pair, journalOnlyDbSwitch, remove: adapters.removeService ?? uninstallUserService });
      } catch { /* Unverified or post-cutover assets must remain preserved. */ }
    }
    return { status: "failed", phase: recovery?.ok ? "restored" : started || gateCreated ? "recovery_required" : "rejected",
      code: (!(recoveryAuthorizationFailed || recoveringBeforeCutover) || recovery?.ok) &&
        /^(?:UPGRADE|MIGRATION|UPDATE)_[A-Z0-9_]+$/.test(error?.code ?? "") ? error.code : "UPGRADE_RECOVERY_REQUIRED",
      job_id: jobId, from_version: input?.from.version ?? null,
      to_version: inspection?.build?.target_version ?? null,
      route: input?.from.route ?? null, report_path: join(jobRoot, "verification.json"),
      next_actions: [{ code: "INSPECT_UPGRADE_REPORT", interactive: false, secret: false }],
      rollback_allowed: recovery?.ok === true || !started && !gateCreated,
      ...(recovery ? { recovery } : {}), ...(skill ? { skill } : {}), ...(service ? { service } : {}) };
  } finally {
    cutover.release();
  }
}

/**
 * Assisted installation stops before cutover.
 *
 * The target runtime is already staged under its immutable version directory.
 * This path captures a WAL-safe source snapshot, restores the old service and
 * publishes a handoff. It never writes the active database, never switches the
 * runtime pointer and never installs the target Skill.
 */
export async function runInstallMigrationHandoff({
  paths, inspection, versionDir, nodePath = process.execPath,
  jobId = `up_${randomUUID()}`, adapters = {},
} = {}) {
  // Archive handoff is the only caller of the snapshot service. Keeping it
  // lazy prevents ordinary installs from loading the migration verifier and
  // its knowledge schemas, which are not part of a standalone installer.
  const { captureUpgradeSnapshot } = await import("../upgrade/service.js");
  let input;
  let service;
  let gateCreated = false;
  let snapshot;
  let handoff;
  const jobRoot = join(paths.zymailHome, "data", "upgrade", "jobs", jobId);
  const stop = adapters.stopService ?? stopUserService;
  const cutover = writerDrain(paths, stop);
  const inspect = adapters.inspectService ?? readUserServiceStatus;
  const start = adapters.startService ?? installUserService;
  let journal;
  try {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(jobId) ||
        inspection?.status !== "ready" || inspection.source?.route !== ARCHIVE_INSTALL_ROUTE) {
      throw fail("UPGRADE_JOB_CONFLICT");
    }
    const retained = inspectInstallUpgradeJobs({ paths, build: inspection.build });
    if (retained?.pre_cutover) {
      return await runInstallUpgrade({ paths, inspection, versionDir, nodePath, jobId: retained.job_id, adapters });
    }
    if (retained?.handoff) {
      const current = await inspect({ paths, nodePath });
      return {
        status: "ready",
        phase: "migration_handoff",
        code: "MIGRATION_AGENT_HANDOFF_READY",
        job_id: retained.job_id,
        from_version: inspection.source.version,
        to_version: inspection.build.target_version,
        route: ARCHIVE_INSTALL_ROUTE,
        migration_handoff: retained.handoff,
        service: current,
        next_actions: [{
          code: "HANDOFF_MIGRATION_TO_AGENT",
          interactive: false,
          secret: false,
          command: `node "${retained.handoff.target_cli}" migration inspect --handoff "${retained.handoff.handoff_path}"`,
        }],
        rollback_allowed: false,
      };
    }
    assertManagedPath(paths.zymailHome, jobRoot, { directory: true });
    if (existsSync(join(jobRoot, "journal.json"))) throw fail("UPGRADE_JOB_CONFLICT");
    const completed = inspectInstallUpgradeJobs({ paths, build: inspection.build });
    if (completed) throw fail("UPGRADE_JOB_CONFLICT");
    assertManagedPath(paths.zymailHome, join(paths.zymailHome, "data", "upgrade", "maintenance.json"),
      { regularFile: true });
    if (existsSync(join(paths.zymailHome, "data", "upgrade", "maintenance.json"))) throw fail();

    const runtimeIdentity = assertRuntime(paths, versionDir, inspection.build);
    const pointers = runtimePointers(paths.appRoot);
    const jobPaths = {
      home: paths.zymailHome,
      db: join(paths.zymailHome, "data", "mail.db"),
      config: join(paths.zymailHome, "config.toml"),
      activation_marker: join(paths.zymailHome, "data", "migration", "activation-marker.json"),
      maintenance_marker: join(paths.zymailHome, "data", "upgrade", "maintenance.json"),
      app_root: pointers.current.exists ? paths.appRoot : null,
      runtime_dir: pointers.current.exists ? paths.currentLink : null,
      backup_root: join(jobRoot, "backups"),
      objects_root: join(jobRoot, "objects"),
    };
    input = {
      from: inspection.source,
      to: inspection.build,
      paths: jobPaths,
      job_root: jobRoot,
      policy_hash: inspection.policy.policy_hash,
      package_sha256: inspection.build.package_sha256,
      target_schema: inspection.policy.target_schema,
    };
    validateUpgradeInput(input, { policy: inspection.policy });
    mkdirSync(jobRoot, { recursive: true, mode: 0o700 });
    const inputPath = join(jobRoot, "input.json");
    assertManagedPath(paths.zymailHome, inputPath, { regularFile: true });
    atomicWriteJson(inputPath, input);

    const initialService = await inspect({ paths, nodePath });
    if (typeof initialService?.active !== "boolean" || initialService.code === "SERVICE_MANAGER_REQUIRED" ||
        initialService.code === "SERVICE_UNSUPPORTED") throw fail("UPGRADE_SERVICE_UNAVAILABLE");
    writeRecord(paths.zymailHome, join(jobRoot, "installation.json"), {
      schema_version: 1,
      job_id: jobId,
      input_hash: hashSourceValue(input),
      runtime_identity: runtimeIdentity,
      original_assets: await captureOriginalInstallAssets({ paths, input, policy: inspection.policy }),
      original_service: {
        active: initialService.active,
        registered: initialService.registered === true,
        enabled: initialService.enabled === true,
      },
    });
    journal = createUpgradeJournal({ input, policy: inspection.policy });
    journal.begin("quiesced", { current: pointers.current, previous: pointers.previous });
    const stopped = await cutover.stop({ paths, nodePath });
    const status = await inspect({ paths, nodePath });
    if (stopped?.ok !== true || stopped.active !== false || status?.active !== false) {
      throw fail("UPGRADE_WRITER_ACTIVE");
    }
    await withParentLocks(input, async () => {
      atomicWriteJson(jobPaths.maintenance_marker, {
        schema_version: 1,
        job_id: jobId,
        phase: "quiesced",
        parent_pid: process.pid,
        database_path: jobPaths.db,
        job_root: jobRoot,
        service_stopped: true,
        source_hash: hashSourceValue(inspection.source),
        policy_hash: inspection.policy.policy_hash,
        package_sha256: inspection.build.package_sha256,
      });
      gateCreated = true;
      writerProbe(input);
    });
    journal.complete("quiesced");
    journal.begin("backed_up");
    snapshot = await captureUpgradeSnapshot({
      paths: jobPaths,
      source: inspection.source,
      policy: inspection.policy,
      build: inspection.build,
      jobRoot,
    });
    journal.complete("backed_up", {
      snapshot_hash: snapshot.manifest_hash,
      backup_database: snapshot.backup_database,
      backup_sha256: snapshot.backup_manifest?.database?.sha256 ?? null,
    });

    const restored = await restoreOriginalInstallService({
      paths, input, policy: inspection.policy, nodePath, inspect, stop, start,
      remove: adapters.removeService ?? uninstallUserService,
    });
    if (restored.ok !== true) throw fail("UPGRADE_SERVICE_UNAVAILABLE");
    gateCreated = false;
    service = restored.service;
    handoff = await createMigrationHandoff({
      paths: { zymailHome: paths.zymailHome, data: join(paths.zymailHome, "data") },
      source: inspection.source,
      build: inspection.build,
      versionDir,
      snapshot,
      sourceRuntime: pointers.current.target,
      jobId,
    });
    writeRecord(paths.zymailHome, join(jobRoot, "handoff-record.json"), {
      schema_version: 1,
      job_id: jobId,
      handoff_path: handoff.handoff_path,
      handoff_hash: handoff.handoff_hash,
    });
    return {
      status: "ready",
      phase: "migration_handoff",
      code: "MIGRATION_AGENT_HANDOFF_READY",
      job_id: jobId,
      from_version: inspection.source.version,
      to_version: inspection.build.target_version,
      route: ARCHIVE_INSTALL_ROUTE,
      migration_handoff: handoff,
      service,
      next_actions: [{
        code: "HANDOFF_MIGRATION_TO_AGENT",
        interactive: false,
        secret: false,
        command: `node "${handoff.target_cli}" migration inspect --handoff "${handoff.handoff_path}"`,
      }],
      rollback_allowed: false,
    };
  } catch (error) {
    let recovery = null;
    if (input && journal) {
      try {
        recovery = await restoreOriginalInstallService({
          paths, input, policy: inspection.policy, nodePath, inspect, stop, start,
          remove: adapters.removeService ?? uninstallUserService,
        });
        gateCreated = false;
      } catch { /* preserve the gate and evidence */ }
    }
    return {
      status: "failed",
      phase: recovery?.ok ? "restored" : gateCreated || snapshot ? "recovery_required" : "rejected",
      code: /^(?:UPGRADE|MIGRATION|UPDATE)_[A-Z0-9_]+$/.test(error?.code ?? "")
        ? error.code : "MIGRATION_HANDOFF_FAILED",
      job_id: jobId,
      from_version: input?.from?.version ?? null,
      to_version: inspection?.build?.target_version ?? null,
      route: input?.from?.route ?? null,
      next_actions: [{ code: "INSPECT_UPGRADE_REPORT", interactive: false, secret: false }],
      rollback_allowed: recovery?.ok === true || !journal,
      ...(recovery ? { recovery } : {}),
      ...(service ? { service } : {}),
    };
  } finally {
    cutover.release();
  }
}
