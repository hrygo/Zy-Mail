import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createDatabase } from "../db/driver.js";
import { activateVersion } from "../install/runtime.js";
import { replacePath } from "../install/atomic.js";
import { installUserService, readUserServiceStatus, stopUserService } from "../platform/index.js";
import {
  createFileLock,
} from "../services/maintenance-lock.js";
import { inspectSourceSchema } from "../upgrade/catalog.js";
import { resolveUpdateInstallPaths } from "../update/installation.js";
import { captureBackup } from "./backup.js";
import { clearJournalSidecars } from "./database-sidecars.js";
import {
  createMigrationHandoff,
  readMigrationHandoff,
  updateMigrationHandoff,
  verifyMigrationHandoffBackup,
} from "./handoff.js";
import { atomicWriteJson, hashJsonValue } from "./journal.js";
import { planMigration } from "./plan.js";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const STAGE_SCRIPT = join(ROOT, "scripts", "knowledge-v2", "migrate.js");
const CODE = /^[A-Z][A-Z0-9_]{1,79}$/u;

function commandResult(status, code, message, data = {}, nextActions = []) {
  return { status, code, message, data, next_actions: nextActions };
}

function invalidInput(message) {
  return Object.assign(new Error(message), { code: "MIGRATION_INPUT_INVALID" });
}

function targetCommand(handoff, subcommand, args = []) {
  return ["node", handoff.target_cli, "migration", subcommand, ...args]
    .map((value) => JSON.stringify(String(value))).join(" ");
}

export function parseMigrationArguments(args = []) {
  if (!Array.isArray(args) || args.length === 0 || args[0].startsWith("--")) {
    throw invalidInput("A migration subcommand is required");
  }
  const [subcommand, ...rest] = args;
  const allowedFlags = {
    inspect: new Set(["handoff"]),
    prepare: new Set(["handoff"]),
    refresh: new Set(["handoff"]),
    status: new Set(["handoff"]),
    apply: new Set(["handoff", "state", "confirm"]),
  }[subcommand];
  if (!allowedFlags) throw invalidInput(`Unknown migration subcommand: ${subcommand}`);
  const flags = new Map();
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (!token.startsWith("--")) throw invalidInput(`Unexpected argument: ${token}`);
    const key = token.slice(2);
    if (!allowedFlags.has(key)) throw invalidInput(`Unknown option for ${subcommand}: --${key}`);
    if (flags.has(key)) throw invalidInput(`Duplicate option: --${key}`);
    const value = rest[index + 1];
    if (value === undefined || value.startsWith("--")) throw invalidInput(`--${key} requires a value`);
    flags.set(key, value);
    index += 1;
  }
  return { subcommand, flags };
}

function required(flags, name) {
  const value = flags.get(name);
  if (typeof value !== "string" || value === "") throw invalidInput(`--${name} is required`);
  return resolve(value);
}

function sourcePaths() {
  return resolveUpdateInstallPaths({ home: homedir(), zymailHome: process.env.ZYMAIL_HOME });
}

function parseStageOutput(child) {
  if (child?.error) throw child.error;
  const stdout = String(child?.stdout || "").trim();
  let payload;
  try { payload = JSON.parse(stdout.slice(stdout.indexOf("{"))); } catch {
    throw Object.assign(new Error("Migration stage returned malformed output"), {
      code: "MIGRATION_STAGE_FAILED",
    });
  }
  if (child.status !== 0 || payload?.ok !== true) {
    throw Object.assign(new Error(payload?.error?.message || "Migration stage failed"), {
      code: CODE.test(payload?.error?.code ?? "") ? payload.error.code : "MIGRATION_STAGE_FAILED",
      details: payload?.error?.details ?? {},
    });
  }
  return payload;
}

function runStage(stage, args, {
  nodePath = process.execPath,
  home = process.env.ZYMAIL_HOME,
  maintenanceLocksHeldBy = null,
} = {}) {
  const child = spawnSync(nodePath, [STAGE_SCRIPT, stage, ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      ...(home ? { ZYMAIL_HOME: resolve(home) } : {}),
      ...(Number.isInteger(maintenanceLocksHeldBy) ? { ZYMAIL_MIGRATION_LOCKS_HELD_BY: String(maintenanceLocksHeldBy) } : {}),
      NO_COLOR: "1",
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 8 * 1024 * 1024,
    timeout: 10 * 60 * 1000,
  });
  return parseStageOutput(child);
}

function tableCount(db, table) {
  try {
    return Number(db.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get().count);
  } catch {
    return null;
  }
}

function inspectDatabase(path) {
  const db = createDatabase(path, { readonly: true });
  try {
    const tables = db.prepare(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all().map((row) => row.name);
    return {
      integrity: db.prepare("PRAGMA integrity_check").get()?.integrity_check ?? null,
      foreign_key_violations: db.prepare("PRAGMA foreign_key_check").all().length,
      user_version: Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0),
      tables: tables.length,
      emails: tables.includes("emails") ? tableCount(db, "emails") : null,
      attachments: tables.includes("attachments") ? tableCount(db, "attachments") : null,
      knowledge_entries: tables.includes("knowledge_entries") ? tableCount(db, "knowledge_entries") : null,
    };
  } finally {
    db.close();
  }
}

async function inspect(flags) {
  const handoffPath = required(flags, "handoff");
  const handoff = readMigrationHandoff(handoffPath);
  const backup = await verifyMigrationHandoffBackup(handoff);
  return commandResult("ready", "MIGRATION_HANDOFF_READY", "迁移交接和只读快照已核验", {
    handoff,
    backup: {
      database_sha256: backup.database_sha256,
      database_bytes: backup.database_bytes,
      object_files: backup.object_files,
    },
    source: inspectDatabase(handoff.backup_path),
    target: {
      version: handoff.target_version,
      runtime: handoff.target_runtime,
      cli: handoff.target_cli,
    },
  }, [{
    code: "PREPARE_MIGRATION",
    command: targetCommand(handoff, "prepare", ["--handoff", handoffPath]),
  }]);
}

function migrationRootPaths(handoff) {
  return [
    ["root-workspace-objects", handoff.backup_root_paths.workspace_objects],
    ["root-attachments", handoff.backup_root_paths.attachments],
    ["root-obsidian-output", handoff.backup_root_paths.obsidian_output],
    ["root-workspace-exports", handoff.backup_root_paths.workspace_exports],
    ["root-workspace-trash", handoff.backup_root_paths.workspace_trash],
    ["root-policy", handoff.backup_root_paths.policy],
  ].filter(([, value]) => typeof value === "string").flatMap(([flag, value]) => [`--${flag}`, value]);
}

function preparationReceiptPath(handoff, paths) {
  return join(paths.data, "migration", "work", handoff.handoff_id, "preparation.json");
}

function readPreparationReceipt(path) {
  let receipt;
  try { receipt = JSON.parse(readFileSync(path, "utf8")); } catch {
    throw Object.assign(new Error("迁移准备回执不可读"), { code: "MIGRATION_PREPARATION_INVALID" });
  }
  const { receipt_hash: receiptHash, ...body } = receipt ?? {};
  if (receipt?.schema_version !== 1 || receiptHash !== hashJsonValue(body)) {
    throw Object.assign(new Error("迁移准备回执完整性校验失败"), { code: "MIGRATION_PREPARATION_INVALID" });
  }
  return receipt;
}

async function prepare(flags, dependencies = {}) {
  const handoffPath = required(flags, "handoff");
  const handoff = readMigrationHandoff(handoffPath);
  if (handoff.status !== "pending") {
    return commandResult("blocked", "MIGRATION_HANDOFF_CLOSED", "该迁移交接已结束或被新快照替代", {
      handoff_path: handoffPath,
      status: handoff.status,
    });
  }
  await verifyMigrationHandoffBackup(handoff);
  const paths = dependencies.paths ?? sourcePaths();
  const workDir = join(paths.data, "migration", "work", handoff.handoff_id);
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const receiptPath = preparationReceiptPath(handoff, paths);
  if (existsSync(receiptPath)) {
    const receipt = readPreparationReceipt(receiptPath);
    if (receipt.handoff_hash === handoff.handoff_hash && receipt.acceptance_hash) {
      return commandResult("ready", "MIGRATION_PREPARED", "迁移已在隔离副本完成并保持幂等", receipt, [
        {
          code: "APPLY_MIGRATION",
          command: targetCommand(handoff, "apply", [
            "--handoff", handoffPath, "--state", receipt.state_path, "--confirm", receipt.acceptance_hash,
          ]),
        },
      ]);
    }
  }

  const run = dependencies.runStage ?? runStage;
  const common = { home: paths.zymailHome };
  const plan = run("plan", [
    "--source", handoff.backup_path,
    "--work-dir", workDir,
    "--data-root", paths.zymailHome,
    ...(handoff.config_path ? ["--config", handoff.config_path] : []),
    ...migrationRootPaths(handoff),
  ], common);
  const statePath = plan.state_path;
  run("backup", [
    "--plan", plan.plan_path,
    "--confirm-quiesced",
    "--backup-root", join(workDir, "backups"),
  ], common);
  for (const stage of ["export", "transform", "import", "index", "verify", "rehearse"]) {
    run(stage, ["--state", statePath], common);
  }
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  if (state.phase !== "rehearsed" || typeof state.acceptance_hash !== "string") {
    throw Object.assign(new Error("Migration preparation did not reach a rehearsed state"), {
      code: "MIGRATION_PREPARE_INCOMPLETE",
    });
  }
  const receipt = {
    schema_version: 1,
    handoff_hash: handoff.handoff_hash,
    handoff_path: handoffPath,
    prepared_at: new Date().toISOString(),
    work_dir: workDir,
    state_path: statePath,
    plan_path: plan.plan_path,
    acceptance_hash: state.acceptance_hash,
    rehearsal_report: state.rehearsal_report,
    source_fingerprint: plan.source.fingerprint,
    source_database_sha256: handoff.backup_database_sha256,
    source_files: (await verifyMigrationHandoffBackup(handoff)).manifest.files,
  };
  atomicWriteJson(receiptPath, { ...receipt, receipt_hash: hashJsonValue(receipt) });
  return commandResult("ready", "MIGRATION_PREPARED", "迁移已在隔离副本完成对账和演练", {
    ...receipt,
    receipt_path: receiptPath,
    source_counts: inspectDatabase(handoff.backup_path),
  }, [{
    code: "APPLY_MIGRATION",
    command: targetCommand(handoff, "apply", [
      "--handoff", handoffPath, "--state", statePath, "--confirm", state.acceptance_hash,
    ]),
  }]);
}

async function status(flags, dependencies = {}) {
  const handoffPath = required(flags, "handoff");
  const handoff = readMigrationHandoff(handoffPath);
  const paths = dependencies.paths ?? sourcePaths();
  const receiptPath = preparationReceiptPath(handoff, paths);
  const receipt = existsSync(receiptPath) ? readPreparationReceipt(receiptPath) : null;
  return commandResult("ready", "MIGRATION_STATUS_READY", "迁移交接状态已读取", {
    handoff_path: handoffPath,
    handoff_status: handoff.status,
    target_version: handoff.target_version,
    preparation: receipt,
  });
}

function sourceBaseline(db) {
  const actual = inspectSourceSchema(db);
  return { tables: actual.tables, applied_ids: actual.migrations.map((row) => row.id) };
}

async function refresh(flags, dependencies = {}) {
  const oldPath = required(flags, "handoff");
  const old = readMigrationHandoff(oldPath);
  if (old.status !== "pending") {
    return commandResult("blocked", "MIGRATION_HANDOFF_CLOSED", "该迁移交接已结束或被新快照替代", {
      handoff_path: oldPath,
      status: old.status,
    });
  }
  const paths = dependencies.paths ?? sourcePaths();
  const inspectService = dependencies.inspectService ?? readUserServiceStatus;
  const stopService = dependencies.stopService ?? stopUserService;
  const startService = dependencies.startService ?? installUserService;
  const nodePath = dependencies.nodePath ?? process.execPath;
  let activeRuntime;
  try { activeRuntime = realpathSync(paths.currentLink); } catch {
    throw Object.assign(new Error("当前活动运行时不可读"), { code: "MIGRATION_SOURCE_RUNTIME_CHANGED" });
  }
  if (activeRuntime !== realpathSync(old.source_runtime)) {
    throw Object.assign(new Error("当前活动运行时已变化，旧交接不能再刷新"), {
      code: "MIGRATION_SOURCE_RUNTIME_CHANGED",
    });
  }
  const current = await inspectService({ paths, nodePath });
  const wasActive = current?.active === true;
  const refreshRoot = join(paths.data, "migration", "work", old.handoff_id, `refresh-${Date.now()}`);
  mkdirSync(refreshRoot, { recursive: true, mode: 0o700 });
  try {
    if (wasActive) {
      const stopped = await stopService({ paths, nodePath });
      const status = await inspectService({ paths, nodePath });
      if (stopped?.ok !== true || stopped.active !== false || status?.active !== false) {
        throw Object.assign(new Error("The old service did not stop for a fresh snapshot"), {
          code: "MIGRATION_WRITER_ACTIVE",
        });
      }
    }
    const db = createDatabase(paths.db, { readonly: true });
    let baseline;
    try { baseline = sourceBaseline(db); } finally { db.close(); }
    const plan = await planMigration({
      source_database: paths.db,
      data_root: paths.zymailHome,
      work_dir: refreshRoot,
      baseline,
    });
    if (!plan.ok || plan.source.foreign_key_violations !== 0) {
      throw Object.assign(new Error("The live source cannot be snapshotted safely"), {
        code: "MIGRATION_SOURCE_INVALID",
      });
    }
    const backup = await captureBackup({
      plan,
      backup_root: join(refreshRoot, "backups"),
      confirm_quiesced: true,
      inventory_passes: 2,
    });
    const configBackup = join(refreshRoot, "recovery", "config");
    mkdirSync(dirname(configBackup), { recursive: true, mode: 0o700 });
    copyFileSync(paths.config, configBackup);
    const next = await createMigrationHandoff({
      paths,
      source: { version: old.source_version },
      build: { target_version: old.target_version },
      versionDir: old.target_version_dir,
      sourceRuntime: old.source_runtime,
      jobId: old.handoff_id,
      snapshot: {
        backup_database: backup.database_path,
        backup_root: backup.backup_dir,
        backup_manifest: backup.manifest,
        job_root: refreshRoot,
        recovery_assets: [{ kind: "config", exists: true, backup_path: "recovery/config" }],
        source_inventory_hash: plan.source.fingerprint,
      },
    });
    try {
      updateMigrationHandoff(oldPath, "superseded", { superseded_by: next.handoff_path });
    } catch (error) {
      rmSync(dirname(next.handoff_path), { recursive: true, force: true });
      throw error;
    }
    return commandResult("ready", "MIGRATION_HANDOFF_REFRESHED", "已用旧版当前数据生成新的停写快照",
      { handoff: next }, [{
        code: "PREPARE_MIGRATION",
        command: targetCommand(next, "prepare", ["--handoff", next.handoff_path]),
      }]);
  } finally {
    if (wasActive) await startService({ paths, nodePath, readonly: false });
  }
}

async function exactSourceCheck({ handoff, receipt, paths }) {
  const db = createDatabase(paths.db, { readonly: true });
  let baseline;
  try { baseline = sourceBaseline(db); } finally { db.close(); }
  const checkRoot = join(paths.data, "migration", "work", handoff.handoff_id,
    `apply-check-${Date.now()}-${process.pid}`);
  const plan = await planMigration({
    source_database: paths.db,
    data_root: paths.zymailHome,
    work_dir: checkRoot,
    baseline,
  });
  if (!plan.ok || plan.source.foreign_key_violations !== 0) return false;
  const check = await captureBackup({
    plan,
    backup_root: join(checkRoot, "backups"),
    confirm_quiesced: true,
    inventory_passes: 2,
  });
  const expectedFiles = JSON.stringify([...(receipt.source_files ?? [])]
    .map(({ kind, relative_path, byte_size, sha256 }) => ({ kind, relative_path, byte_size, sha256 }))
    .sort((a, b) => `${a.kind}\0${a.relative_path}`.localeCompare(`${b.kind}\0${b.relative_path}`)));
  const actualFiles = JSON.stringify(check.manifest.files.map(({ kind, relative_path, byte_size, sha256 }) => ({
    kind, relative_path, byte_size, sha256,
  })).sort((a, b) => `${a.kind}\0${a.relative_path}`.localeCompare(`${b.kind}\0${b.relative_path}`)));
  return check.manifest.database.sha256 === receipt.source_database_sha256 && actualFiles === expectedFiles;
}

async function restoreOldInstallation({ paths, handoff, oldRuntime, markerPath, nodePath, inspectService, stopService, startService, activate }) {
  const stopped = await stopService({ paths, nodePath }).catch(() => null);
  const observedBeforeRestore = await inspectService({ paths, nodePath });
  if (stopped?.ok !== true || stopped.active !== false || observedBeforeRestore?.active !== false) {
    return { ok: false, code: "MIGRATION_WRITER_ACTIVE", service: stopped };
  }
  const restore = join(paths.data, "migration", "work", handoff.handoff_id, `restore-${Date.now()}.db`);
  copyFileSync(handoff.backup_path, restore);
  clearJournalSidecars(paths.db, { strict: true });
  replacePath(restore, paths.db);
  await activate({ paths, versionDir: oldRuntime, verifyService: async () => true });
  const service = await startService({ paths, nodePath, readonly: false, recovery: true });
  const observed = await inspectService({ paths, nodePath });
  if (service?.ok !== true || service.active !== true || service.healthy !== true ||
      observed?.active !== true || observed.healthy !== true) {
    return { ok: false, service };
  }
  rmSync(markerPath, { force: true });
  return { ok: true, service };
}

async function restartOldService({ paths, wasActive, nodePath, inspectService, startService }) {
  if (!wasActive) return { ok: true, restarted: false, service: null };
  const current = await inspectService({ paths, nodePath });
  if (current?.active === true) {
    return current.healthy === true
      ? { ok: true, restarted: false, service: current }
      : { ok: false, restarted: false, service: current };
  }
  try {
    const service = await startService({ paths, nodePath, readonly: false, recovery: true });
    return {
      ok: service?.ok === true && service.active === true && service.healthy === true,
      restarted: true,
      service,
    };
  } catch (error) {
    return {
      ok: false,
      restarted: false,
      service: { ok: false, code: error?.code ?? "MIGRATION_SERVICE_RESTORE_FAILED" },
    };
  }
}

async function apply(flags, dependencies = {}) {
  const handoffPath = required(flags, "handoff");
  const statePath = required(flags, "state");
  const confirm = flags.get("confirm");
  if (typeof confirm !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(confirm)) {
    throw invalidInput("--confirm must be the preparation acceptance hash");
  }
  const handoff = readMigrationHandoff(handoffPath);
  if (handoff.status !== "pending") {
    return commandResult("blocked", "MIGRATION_HANDOFF_CLOSED", "该迁移交接已结束或被新快照替代");
  }
  await verifyMigrationHandoffBackup(handoff);
  const paths = dependencies.paths ?? sourcePaths();
  const receiptPath = preparationReceiptPath(handoff, paths);
  if (!existsSync(receiptPath)) {
    return commandResult("blocked", "MIGRATION_NOT_PREPARED", "请先执行 migration prepare");
  }
  const receipt = readPreparationReceipt(receiptPath);
  if (receipt.handoff_hash !== handoff.handoff_hash || resolve(receipt.state_path) !== statePath ||
      receipt.acceptance_hash !== confirm) {
    return commandResult("blocked", "MIGRATION_CONFIRMATION_INVALID", "state 或 acceptance hash 与准备回执不一致");
  }
  const inspectService = dependencies.inspectService ?? readUserServiceStatus;
  const stopService = dependencies.stopService ?? stopUserService;
  const startService = dependencies.startService ?? installUserService;
  const activate = dependencies.activateVersion ?? activateVersion;
  const nodePath = dependencies.nodePath ?? process.execPath;
  const markerPath = join(paths.data, "migration", "activation-marker.json");
  let oldRuntime;
  try { oldRuntime = realpathSync(paths.currentLink); } catch {
    return commandResult("blocked", "MIGRATION_SOURCE_RUNTIME_CHANGED", "当前活动运行时不可读");
  }
  if (oldRuntime !== realpathSync(handoff.source_runtime)) {
    return commandResult("blocked", "MIGRATION_SOURCE_RUNTIME_CHANGED", "当前活动运行时已变化，交接不再适用");
  }
  const currentService = await inspectService({ paths, nodePath });
  const wasActive = currentService?.active === true;
  let activationStarted = false;
  let writesOpened = false;
  const threadLock = createFileLock(join(paths.data, "thread-maintenance.lock"), { name: "maintenance" });
  const gateLock = createFileLock(join(paths.data, "migration-maintenance.lock"), { name: "migration-gate" });
  const reclaimApplyLocks = () => {
    threadLock.reclaim({ label: "migration-apply-reclaim" });
    gateLock.reclaim({ label: "migration-gate-reclaim" });
  };
  let maintenanceLockHeld = false;
  let maintenanceGateHeld = false;
  const releaseApplyLocks = () => {
    if (maintenanceGateHeld) {
      gateLock.release();
      maintenanceGateHeld = false;
    }
    if (maintenanceLockHeld) {
      threadLock.release();
      maintenanceLockHeld = false;
    }
  };
  try {
    if (wasActive) {
      const stopped = await stopService({ paths, nodePath });
      const status = await inspectService({ paths, nodePath });
      if (stopped?.ok !== true || stopped.active !== false || status?.active !== false) {
        throw Object.assign(new Error("The old service still owns database writes"), { code: "MIGRATION_WRITER_ACTIVE" });
      }
    }
    try {
      threadLock.acquire({ label: "migration-apply" });
      maintenanceLockHeld = true;
      gateLock.acquire({ label: "migration-apply" });
      maintenanceGateHeld = true;
    } catch {
      releaseApplyLocks();
      throw Object.assign(new Error("An email, knowledge, or resource writer still owns the maintenance gate"), {
        code: "MIGRATION_LOCKED",
      });
    }
    if (!await exactSourceCheck({ handoff, receipt, paths })) {
      throw Object.assign(new Error("The live old-version data differs from the rehearsed snapshot"), {
        code: "MIGRATION_SOURCE_CHANGED",
      });
    }
    if ((await inspectService({ paths, nodePath }))?.active !== false) {
      throw Object.assign(new Error("The old service restarted while migration activation was being prepared"), {
        code: "MIGRATION_WRITER_ACTIVE",
      });
    }
    activationStarted = true;
    const run = dependencies.runStage ?? runStage;
    const common = { home: paths.zymailHome, nodePath, maintenanceLocksHeldBy: process.pid };
    try {
      run("activate", ["--state", statePath, "--confirm-manifest", confirm,
        "--database", paths.db, "--marker", markerPath, "--target-data-root", paths.zymailHome], common);
    } finally {
      reclaimApplyLocks();
    }
    run("accept", ["--state", statePath, "--confirm-acceptance", confirm, "--marker", markerPath], common);
    const switched = await activate({
      paths,
      versionDir: handoff.target_version_dir,
      verifyService: async () => true,
    });
    if (switched.ok !== true) throw Object.assign(new Error("The target runtime did not activate"), {
      code: "MIGRATION_RUNTIME_SWITCH_FAILED",
    });
    const readonly = await startService({ paths, nodePath, readonly: true });
    if (readonly?.ok !== true || readonly.active !== true || readonly.healthy !== true) {
      throw Object.assign(new Error("The target runtime did not pass its read-only health check"), {
        code: "MIGRATION_TARGET_UNHEALTHY",
      });
    }
    const readonlyStopped = await stopService({ paths, nodePath });
    const readonlyStatus = await inspectService({ paths, nodePath });
    if (readonlyStopped?.ok !== true || readonlyStopped.active !== false || readonlyStatus?.active !== false) {
      throw Object.assign(new Error("The target read-only service did not stop"), { code: "MIGRATION_WRITER_ACTIVE" });
    }
    run("enable-writes", ["--state", statePath, "--confirm-manifest", confirm, "--marker", markerPath], common);
    writesOpened = true;
    releaseApplyLocks();
    const service = await startService({ paths, nodePath, readonly: false });
    if (service?.ok !== true || service.active !== true || service.healthy !== true) {
      throw Object.assign(new Error("The target service did not become healthy"), {
        code: "MIGRATION_SERVICE_FAILED",
      });
    }
    const completedAt = new Date().toISOString();
    const completedReceipt = {
      ...receipt,
      applied_at: completedAt,
      status: "completed",
    };
    let receiptRecorded = true;
    try {
      atomicWriteJson(receiptPath, { ...completedReceipt, receipt_hash: hashJsonValue(completedReceipt) });
    } catch {
      receiptRecorded = false;
    }
    const completed = updateMigrationHandoff(handoffPath, "completed", {
      completed_at: completedAt,
      acceptance_hash: confirm,
      previous_runtime: oldRuntime,
    });
    return commandResult("ready", "MIGRATION_COMPLETED", "迁移数据、运行时和服务已通过健康检查", {
      handoff: completed,
      old_version: handoff.source_version,
      target_version: handoff.target_version,
      service,
      receipt_recorded: receiptRecorded,
      verification: inspectDatabase(paths.db),
    });
  } catch (error) {
    let recovery;
    if (!writesOpened) {
      try {
        recovery = activationStarted
          ? await restoreOldInstallation({
            paths, handoff, oldRuntime, markerPath, nodePath, inspectService, stopService, startService, activate,
          })
          : await restartOldService({ paths, wasActive, nodePath, inspectService, startService });
      } catch (restoreError) {
        recovery = { ok: false, code: restoreError?.code ?? "MIGRATION_RESTORE_FAILED" };
      }
    }
    const preserved = writesOpened;
    const recovered = recovery?.ok === true;
    return commandResult("failed", CODE.test(error?.code ?? "") ? error.code : "MIGRATION_APPLY_FAILED",
      preserved
        ? "迁移数据已启用，但目标服务未完成验收；请保留当前数据并检查服务"
        : recovered
          ? "迁移未完成，旧数据库、旧运行时和旧服务仍可用"
          : "迁移未完成，恢复仍需人工核对",
      { recovery, handoff_path: handoffPath, writes_opened: writesOpened },
      [{ code: "INSPECT_MIGRATION_STATUS", command: targetCommand(handoff, "status", ["--handoff", handoffPath]) }]);
  } finally {
    releaseApplyLocks();
  }
}

export async function runMigrationCommand(args, dependencies = {}) {
  try {
    const { subcommand, flags } = parseMigrationArguments(args);
    if (subcommand === "inspect") return await inspect(flags);
    if (subcommand === "prepare") return await prepare(flags, dependencies);
    if (subcommand === "refresh") return await refresh(flags, dependencies);
    if (subcommand === "status") return await status(flags, dependencies);
    if (subcommand === "apply") return await apply(flags, dependencies);
    throw invalidInput(`Unknown migration subcommand: ${subcommand}`);
  } catch (error) {
    return commandResult("failed", CODE.test(error?.code ?? "") ? error.code : "MIGRATION_FAILED",
      error?.message || "Migration command failed", { details: error?.details ?? {} });
  }
}
