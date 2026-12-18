import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { isProcessAlive } from "../src/util.js";

const SUITE_ROOT = mkdtempSync(join(tmpdir(), "zymail-migration-command-suite-"));
const SUITE_HOME = join(SUITE_ROOT, "host-home");
const SUITE_APP = join(SUITE_ROOT, "app");
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
mkdirSync(SUITE_HOME, { recursive: true });
mkdirSync(SUITE_APP, { recursive: true });
process.env.HOME = SUITE_HOME;
process.env.ZYMAIL_HOME = SUITE_APP;

process.once("exit", () => {
  try { rmSync(SUITE_ROOT, { recursive: true, force: true }); } catch {}
});

const { createDatabase } = await import("../src/db/driver.js");
const { initLegacySchema } = await import("../src/db/index.js");
const { captureBackup } = await import("../src/migration-v2/backup.js");
const { runMigrationCommand } = await import("../src/migration-v2/command.js");
const { createMigrationHandoff, readMigrationHandoff } = await import("../src/migration-v2/handoff.js");
const { planMigration } = await import("../src/migration-v2/plan.js");

function digest(path) {
  return `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
}

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  assert.fail("timed out waiting for migration lock ownership to move");
}

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "zymail-migration-command-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const data = join(home, "data");
  const versionDir = join(root, "app", "versions", "1.20.0");
  const targetCli = join(versionDir, "node_modules", "zymail", "bin", "zy-mail.js");
  const sourceRuntime = join(root, "app", "versions", "1.18.0");
  const appRoot = join(root, "app");
  const currentLink = join(appRoot, "current");
  mkdirSync(data, { recursive: true });
  mkdirSync(sourceRuntime, { recursive: true });
  symlinkSync(sourceRuntime, currentLink, "junction");
  mkdirSync(join(versionDir, "node_modules", "zymail", "bin"), { recursive: true });
  writeFileSync(targetCli, "#!/usr/bin/env node\n");
  writeFileSync(join(home, "config.toml"), "[identity]\nname = \"fixture\"\n");
  const dbPath = join(data, "mail.db");
  const db = createDatabase(dbPath);
  try {
    initLegacySchema(db);
    db.prepare(
      "INSERT INTO emails (message_id, subject, direction) VALUES (?, ?, ?)",
    ).run("migration-fixture@example.invalid", "迁移交接测试", "inbound");
  } finally {
    db.close();
  }
  const work = join(root, "snapshot-work");
  const plan = await planMigration({ source_database: dbPath, data_root: home, work_dir: work });
  assert.equal(plan.ok, true, JSON.stringify(plan.blocking_errors));
  const backup = await captureBackup({
    plan,
    backup_root: join(work, "backups"),
    confirm_quiesced: true,
  });
  const configBackup = join(work, "recovery", "config");
  mkdirSync(join(work, "recovery"), { recursive: true });
  writeFileSync(configBackup, readFileSync(join(home, "config.toml")));
  const handoff = await createMigrationHandoff({
    paths: { zymailHome: home, data },
    source: { version: "1.18.0" },
    build: { target_version: "1.20.0" },
    versionDir,
    sourceRuntime,
    jobId: "command_fixture",
    snapshot: {
      backup_database: backup.database_path,
      backup_root: backup.backup_dir,
      backup_manifest: backup.manifest,
      job_root: work,
      recovery_assets: [{ kind: "config", exists: true, backup_path: "recovery/config" }],
      source_inventory_hash: plan.source.fingerprint,
    },
  });
  return { root, home, data, dbPath, handoff, versionDir, paths: {
    zymailHome: home, data, db: dbPath, config: join(home, "config.toml"),
    currentLink, versionsDir: join(appRoot, "versions"),
  } };
}

test("migration inspect validates the handoff without changing the source", async (t) => {
  const ctx = await fixture(t);
  const before = digest(ctx.dbPath);
  const result = await runMigrationCommand(["inspect", "--handoff", ctx.handoff.handoff_path]);
  assert.equal(result.status, "ready", JSON.stringify(result));
  assert.equal(result.code, "MIGRATION_HANDOFF_READY");
  assert.equal(result.data.source.emails, 1);
  assert.match(result.next_actions[0].command, new RegExp(ctx.handoff.target_cli.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(digest(ctx.dbPath), before);
});

test("migration prepare chains the existing migration stages on the snapshot", async (t) => {
  const ctx = await fixture(t);
  const sourceBefore = digest(ctx.dbPath);
  const result = await runMigrationCommand(
    ["prepare", "--handoff", ctx.handoff.handoff_path],
    { paths: ctx.paths },
  );
  assert.equal(result.status, "ready", JSON.stringify(result));
  assert.equal(result.code, "MIGRATION_PREPARED");
  assert.match(result.data.acceptance_hash, /^sha256:[a-f0-9]{64}$/);
  assert.equal(result.data.source_counts.emails, 1);
  assert.equal(digest(ctx.dbPath), sourceBefore);
});

test("the published migration example reaches the confirmation gate through the public CLI", async (t) => {
  const ctx = await fixture(t);
  const prepared = await runMigrationCommand(["prepare", "--handoff", ctx.handoff.handoff_path], { paths: ctx.paths });
  assert.equal(prepared.code, "MIGRATION_PREPARED", JSON.stringify(prepared));
  const reference = readFileSync(join(REPO_ROOT, "skill", "references", "install-and-recovery.md"), "utf8");
  const command = reference.match(/`(migration apply [^`]+)`/u)?.[1];
  assert.ok(command, "the shipped reference must include an apply invocation");
  const values = new Map([
    ["<handoff_path>", ctx.handoff.handoff_path],
    ["<state_path>", prepared.data.state_path],
    ["<acceptance_hash>", `sha256:${"0".repeat(64)}`],
  ]);
  const result = spawnSync(process.execPath, [
    "bin/zy-mail.js", ...command.split(" ").map((part) => values.get(part) ?? part), "--agent-json",
  ], {
    cwd: REPO_ROOT,
    env: { ...process.env, ZYMAIL_HOME: ctx.home },
    encoding: "utf8",
  });
  assert.equal(result.status, 2, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout).code, "MIGRATION_CONFIRMATION_INVALID");
  const guide = readFileSync(ctx.handoff.guide_path, "utf8");
  assert.match(guide, /停止并等待用户明确确认/u);
  assert.match(guide, /migration status --handoff/u);
  assert.match(ctx.handoff.prompt, /停止并等待用户明确确认/u);
  assert.match(ctx.handoff.prompt, /target_cli.*handoff_path/u);
});

test("migration apply refuses a confirmation that is not the rehearsed acceptance", async (t) => {
  const ctx = await fixture(t);
  const prepared = await runMigrationCommand(
    ["prepare", "--handoff", ctx.handoff.handoff_path],
    { paths: ctx.paths },
  );
  assert.equal(prepared.status, "ready", JSON.stringify(prepared));
  const result = await runMigrationCommand([
    "apply", "--handoff", ctx.handoff.handoff_path,
    "--state", prepared.data.state_path,
    "--confirm", `sha256:${"0".repeat(64)}`,
  ], { paths: ctx.paths });
  assert.equal(result.status, "blocked");
  assert.equal(result.code, "MIGRATION_CONFIRMATION_INVALID");
});

test("migration apply refuses changed source data without overwriting it", async (t) => {
  const ctx = await fixture(t);
  const prepared = await runMigrationCommand(
    ["prepare", "--handoff", ctx.handoff.handoff_path],
    { paths: ctx.paths },
  );
  assert.equal(prepared.status, "ready", JSON.stringify(prepared));
  const changed = createDatabase(ctx.dbPath);
  try {
    changed.prepare("UPDATE emails SET subject=? WHERE id=1").run("交接后新增的旧版修改");
  } finally { changed.close(); }
  let active = true;
  const result = await runMigrationCommand([
    "apply", "--handoff", ctx.handoff.handoff_path,
    "--state", prepared.data.state_path,
    "--confirm", prepared.data.acceptance_hash,
  ], {
    paths: ctx.paths,
    inspectService: async () => ({ ok: true, active, registered: true, enabled: true, healthy: active }),
    stopService: async () => { active = false; return { ok: true, active: false }; },
    startService: async () => { active = true; return { ok: true, active: true, healthy: true }; },
  });
  assert.equal(result.status, "failed");
  assert.equal(result.code, "MIGRATION_SOURCE_CHANGED");
  assert.equal(result.data.writes_opened, false);
  assert.equal(active, true);
  assert.equal(existsSync(join(ctx.data, "migration", "activation-marker.json")), false);
  const retained = createDatabase(ctx.dbPath, { readonly: true });
  try {
    assert.equal(retained.prepare("SELECT subject FROM emails WHERE id=1").get().subject,
      "交接后新增的旧版修改");
  } finally { retained.close(); }
});

test("migration apply cannot pass the source check while an email writer owns the maintenance lock", async (t) => {
  const ctx = await fixture(t);
  const prepared = await runMigrationCommand(
    ["prepare", "--handoff", ctx.handoff.handoff_path],
    { paths: ctx.paths },
  );
  assert.equal(prepared.status, "ready", JSON.stringify(prepared));
  const before = digest(ctx.dbPath);
  let active = true;
  const writer = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await once(writer, "spawn");
  const lockPath = join(ctx.data, "thread-maintenance.lock");
  writeFileSync(lockPath, `${writer.pid}\n${new Date().toISOString()}\n`, { mode: 0o600 });
  try {
    const result = await runMigrationCommand([
      "apply", "--handoff", ctx.handoff.handoff_path,
      "--state", prepared.data.state_path,
      "--confirm", prepared.data.acceptance_hash,
    ], {
      paths: ctx.paths,
      inspectService: async () => ({ ok: true, active, registered: true, enabled: true, healthy: active }),
      stopService: async () => { active = false; return { ok: true, active: false }; },
      startService: async () => { active = true; return { ok: true, active: true, healthy: true }; },
      activateVersion: async () => ({ ok: true }),
    });
    assert.equal(result.status, "failed");
    assert.equal(result.code, "MIGRATION_LOCKED");
    assert.equal(active, true);
    assert.equal(digest(ctx.dbPath), before);
    assert.equal(existsSync(join(ctx.data, "migration", "activation-marker.json")), false);
  } finally {
    writer.kill("SIGTERM");
    if (writer.exitCode === null) await once(writer, "exit");
    rmSync(lockPath, { force: true });
  }
});

test("migration apply carries both delegated locks through the real activation stage", async (t) => {
  const ctx = await fixture(t);
  const prepared = await runMigrationCommand(
    ["prepare", "--handoff", ctx.handoff.handoff_path],
    { paths: ctx.paths },
  );
  let active = true;
  const result = await runMigrationCommand([
    "apply", "--handoff", ctx.handoff.handoff_path,
    "--state", prepared.data.state_path,
    "--confirm", prepared.data.acceptance_hash,
  ], {
    paths: ctx.paths,
    inspectService: async () => ({ ok: true, active, registered: true, enabled: true, healthy: active }),
    stopService: async () => { active = false; return { ok: true, active: false }; },
    startService: async () => { active = true; return { ok: true, active: true, healthy: true }; },
    activateVersion: async ({ versionDir }) => {
      rmSync(ctx.paths.currentLink, { force: true });
      symlinkSync(versionDir, ctx.paths.currentLink, "junction");
      return { ok: true };
    },
  });
  assert.equal(result.status, "ready", JSON.stringify(result));
  assert.equal(result.code, "MIGRATION_COMPLETED");
  assert.equal(existsSync(join(ctx.data, "thread-maintenance.lock")), false);
  assert.equal(existsSync(join(ctx.data, "migration-maintenance.lock")), false);
});

test("activation keeps both locks after its parent is killed during the database swap", {
  skip: process.platform === "win32",
}, async (t) => {
  const ctx = await fixture(t);
  const prepared = await runMigrationCommand(
    ["prepare", "--handoff", ctx.handoff.handoff_path],
    { paths: ctx.paths },
  );
  const holderScript = join(ctx.root, "hold-migration-locks.mjs");
  const readyPath = join(ctx.root, "holder-ready.json");
  const markerPath = join(ctx.data, "migration", "activation-marker.json");
  writeFileSync(holderScript, `
import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const [modulePath, readyPath, stageScript, argsJson] = process.argv.slice(2);
const locks = await import(pathToFileURL(modulePath).href);
locks.acquireMaintenanceLock({ label: "test-parent" });
locks.acquireMaintenanceGate({ label: "test-parent" });
const child = spawn(process.execPath, [stageScript, ...JSON.parse(argsJson)], {
  env: { ...process.env, ZYMAIL_MIGRATION_LOCKS_HELD_BY: String(process.pid) },
  stdio: "ignore",
});
const temporary = readyPath + ".tmp";
writeFileSync(temporary, JSON.stringify({ child_pid: child.pid }));
renameSync(temporary, readyPath);
setInterval(() => {}, 1000);
`);
  const holder = spawn(process.execPath, [holderScript,
    join(REPO_ROOT, "src", "services", "maintenance-lock.js"),
    readyPath,
    join(REPO_ROOT, "scripts", "knowledge-v2", "migrate.js"),
    JSON.stringify([
      "activate",
      "--state", prepared.data.state_path,
      "--confirm-manifest", prepared.data.acceptance_hash,
      "--database", ctx.dbPath,
      "--marker", markerPath,
      "--target-data-root", ctx.home,
    ]),
  ], {
    env: { ...process.env, HOME: ctx.home, ZYMAIL_HOME: ctx.home },
    stdio: "ignore",
  });
  let activationPid = null;
  t.after(() => {
    try { holder.kill("SIGKILL"); } catch {}
    if (activationPid) { try { process.kill(activationPid, "SIGKILL"); } catch {} }
  });
  await waitFor(() => existsSync(readyPath));
  activationPid = JSON.parse(readFileSync(readyPath, "utf8")).child_pid;
  const lockPaths = [
    join(ctx.data, "thread-maintenance.lock"),
    join(ctx.data, "migration-maintenance.lock"),
  ];
  await waitFor(() => lockPaths.every((path) => existsSync(path)
    && readFileSync(path, "utf8").startsWith(`${activationPid}\n`)));
  process.kill(activationPid, "SIGSTOP");
  holder.kill("SIGKILL");
  if (holder.exitCode === null && holder.signalCode === null) await once(holder, "exit");

  const { createFileLock } = await import("../src/services/maintenance-lock.js");
  const threadLock = createFileLock(lockPaths[0], { name: "contender-thread" });
  const gateLock = createFileLock(lockPaths[1], { name: "contender-gate" });
  assert.throws(() => threadLock.acquire(), /another process/,
    "the activation child must still own the email lock after its parent dies");
  assert.throws(() => gateLock.acquire(), /another process/,
    "the activation child must still own the migration gate after its parent dies");

  process.kill(activationPid, "SIGCONT");
  await waitFor(() => !isProcessAlive(activationPid), { timeoutMs: 10000, intervalMs: 20 });
  activationPid = null;
  threadLock.acquire();
  gateLock.acquire();
  threadLock.release();
  gateLock.release();
});

test("migration refresh supersedes the old handoff and snapshots current old-version data", async (t) => {
  const ctx = await fixture(t);
  const db = createDatabase(ctx.dbPath);
  try {
    db.prepare("INSERT INTO emails (message_id, subject, direction) VALUES (?, ?, ?)")
      .run("new-after-handoff@example.invalid", "交接后邮件", "inbound");
  } finally { db.close(); }
  let active = true;
  const result = await runMigrationCommand(["refresh", "--handoff", ctx.handoff.handoff_path], {
    paths: ctx.paths,
    inspectService: async () => ({ ok: true, active, registered: true, enabled: true, healthy: active }),
    stopService: async () => { active = false; return { ok: true, active: false }; },
    startService: async () => { active = true; return { ok: true, active: true, healthy: true }; },
  });
  assert.equal(result.status, "ready", JSON.stringify(result));
  assert.equal(result.code, "MIGRATION_HANDOFF_REFRESHED");
  assert.equal(readMigrationHandoff(ctx.handoff.handoff_path).status, "superseded");
  const refreshed = readMigrationHandoff(result.data.handoff.handoff_path);
  assert.equal(refreshed.status, "pending");
  const snapshot = createDatabase(refreshed.backup_path, { readonly: true });
  try {
    assert.equal(snapshot.prepare("SELECT COUNT(*) AS count FROM emails").get().count, 2);
  } finally { snapshot.close(); }
  assert.equal(active, true);
  assert.equal(existsSync(join(ctx.data, "migration", "activation-marker.json")), false);
});

test("failed old-service health keeps the activation gate closed", async (t) => {
  const ctx = await fixture(t);
  const prepared = await runMigrationCommand(
    ["prepare", "--handoff", ctx.handoff.handoff_path],
    { paths: ctx.paths },
  );
  const state = JSON.parse(readFileSync(prepared.data.state_path, "utf8"));
  const markerPath = join(ctx.data, "migration", "activation-marker.json");
  let active = true;
  let recoveryStarted = false;
  const result = await runMigrationCommand([
    "apply", "--handoff", ctx.handoff.handoff_path,
    "--state", prepared.data.state_path,
    "--confirm", prepared.data.acceptance_hash,
  ], {
    paths: ctx.paths,
    runStage: (stage) => {
      if (stage === "activate") {
        for (const suffix of ["-wal", "-shm"]) rmSync(`${ctx.dbPath}${suffix}`, { force: true });
        copyFileSync(state.staging_db, ctx.dbPath);
        mkdirSync(join(ctx.data, "migration"), { recursive: true });
        writeFileSync(markerPath, JSON.stringify({ status: "activated_readonly" }));
      }
      return { ok: true };
    },
    inspectService: async () => ({ ok: true, active, registered: true, enabled: true, healthy: active }),
    stopService: async () => { active = false; return { ok: true, active: false }; },
    startService: async ({ readonly, recovery }) => {
      if (readonly) return { ok: false, active: false, healthy: false };
      recoveryStarted = recovery === true;
      active = true;
      return { ok: true, active: true, healthy: false };
    },
    activateVersion: async ({ versionDir }) => {
      rmSync(ctx.paths.currentLink, { force: true });
      symlinkSync(versionDir, ctx.paths.currentLink, "junction");
      return { ok: true };
    },
  });
  assert.equal(result.status, "failed");
  assert.equal(result.code, "MIGRATION_TARGET_UNHEALTHY");
  assert.equal(recoveryStarted, true);
  assert.equal(result.data.recovery.ok, false);
  assert.equal(existsSync(markerPath), true);
});

test("failed old-runtime reactivation keeps the activation gate closed", async (t) => {
  const ctx = await fixture(t);
  const prepared = await runMigrationCommand(
    ["prepare", "--handoff", ctx.handoff.handoff_path],
    { paths: ctx.paths },
  );
  const state = JSON.parse(readFileSync(prepared.data.state_path, "utf8"));
  const markerPath = join(ctx.data, "migration", "activation-marker.json");
  let active = true;
  let activations = 0;
  const result = await runMigrationCommand([
    "apply", "--handoff", ctx.handoff.handoff_path,
    "--state", prepared.data.state_path,
    "--confirm", prepared.data.acceptance_hash,
  ], {
    paths: ctx.paths,
    runStage: (stage) => {
      if (stage === "activate") {
        for (const suffix of ["-wal", "-shm"]) rmSync(`${ctx.dbPath}${suffix}`, { force: true });
        copyFileSync(state.staging_db, ctx.dbPath);
        mkdirSync(join(ctx.data, "migration"), { recursive: true });
        writeFileSync(markerPath, JSON.stringify({ status: "activated_readonly" }));
      }
      return { ok: true };
    },
    inspectService: async () => ({ ok: true, active, registered: true, enabled: true, healthy: active }),
    stopService: async () => { active = false; return { ok: true, active: false }; },
    startService: async ({ readonly }) => {
      if (readonly) return { ok: false, active: false, healthy: false };
      return { ok: true, active: true, healthy: true };
    },
    activateVersion: async ({ versionDir }) => {
      activations += 1;
      if (activations === 2) throw Object.assign(new Error("old runtime activation failed"), { code: "MIGRATION_RESTORE_FAILED" });
      rmSync(ctx.paths.currentLink, { force: true });
      symlinkSync(versionDir, ctx.paths.currentLink, "junction");
      return { ok: true };
    },
  });
  assert.equal(result.status, "failed");
  assert.equal(result.data.recovery.ok, false);
  assert.equal(existsSync(markerPath), true);
});

test("pre-write target health failure restores the old runtime and database", async (t) => {
  const ctx = await fixture(t);
  const prepared = await runMigrationCommand(
    ["prepare", "--handoff", ctx.handoff.handoff_path],
    { paths: ctx.paths },
  );
  const sourceBefore = createDatabase(ctx.dbPath, { readonly: true });
  let sourceRows;
  try {
    sourceRows = sourceBefore.prepare("SELECT id, message_id, subject, direction FROM emails ORDER BY id").all();
  } finally { sourceBefore.close(); }
  let active = true;
  const switched = [];
  const result = await runMigrationCommand([
    "apply", "--handoff", ctx.handoff.handoff_path,
    "--state", prepared.data.state_path,
    "--confirm", prepared.data.acceptance_hash,
  ], {
    paths: ctx.paths,
    runStage: () => ({ ok: true }),
    inspectService: async () => ({ ok: true, active, registered: true, enabled: true, healthy: active }),
    stopService: async () => { active = false; return { ok: true, active: false }; },
    startService: async ({ readonly, recovery }) => {
      if (readonly) return { ok: false, active: false, healthy: false };
      assert.equal(recovery, true);
      active = true;
      return { ok: true, active: true, healthy: true };
    },
    activateVersion: async ({ versionDir }) => {
      switched.push(versionDir);
      rmSync(ctx.paths.currentLink, { force: true });
      symlinkSync(versionDir, ctx.paths.currentLink, "junction");
      return { ok: true, activeVersion: versionDir };
    },
  });
  assert.equal(result.status, "failed");
  assert.equal(result.code, "MIGRATION_TARGET_UNHEALTHY");
  assert.equal(result.data.recovery.ok, true);
  assert.deepEqual(switched.map(path => realpathSync(path)),
    [ctx.versionDir, ctx.handoff.source_runtime].map(path => realpathSync(path)));
  assert.equal(realpathSync(ctx.paths.currentLink), realpathSync(ctx.handoff.source_runtime));
  const restored = createDatabase(ctx.dbPath, { readonly: true });
  try {
    assert.deepEqual(restored.prepare("SELECT id, message_id, subject, direction FROM emails ORDER BY id").all(),
      sourceRows);
  } finally { restored.close(); }
  assert.equal(active, true);
});

test("recovery never replaces the database while the target service is still active", async (t) => {
  const ctx = await fixture(t);
  const prepared = await runMigrationCommand(
    ["prepare", "--handoff", ctx.handoff.handoff_path],
    { paths: ctx.paths },
  );
  const state = JSON.parse(readFileSync(prepared.data.state_path, "utf8"));
  const markerPath = join(ctx.data, "migration", "activation-marker.json");
  let active = true;
  let stopCalls = 0;
  const result = await runMigrationCommand([
    "apply", "--handoff", ctx.handoff.handoff_path,
    "--state", prepared.data.state_path,
    "--confirm", prepared.data.acceptance_hash,
  ], {
    paths: ctx.paths,
    runStage: (stage) => {
      if (stage === "activate") {
        for (const suffix of ["-wal", "-shm"]) rmSync(`${ctx.dbPath}${suffix}`, { force: true });
        copyFileSync(state.staging_db, ctx.dbPath);
        const migrated = createDatabase(ctx.dbPath);
        try {
          migrated.prepare("INSERT INTO emails (message_id, subject, direction) VALUES (?, ?, ?)")
            .run("target-only@example.invalid", "目标服务未停写", "inbound");
        } finally { migrated.close(); }
        mkdirSync(join(ctx.data, "migration"), { recursive: true });
        writeFileSync(markerPath, JSON.stringify({ status: "activated_readonly" }));
      }
      return { ok: true };
    },
    inspectService: async () => ({ ok: true, active, registered: true, enabled: true, healthy: active }),
    stopService: async () => {
      stopCalls += 1;
      if (stopCalls === 1) {
        active = false;
        return { ok: true, active: false };
      }
      return { ok: false, active: true };
    },
    startService: async ({ readonly }) => {
      active = true;
      return { ok: true, active: true, healthy: Boolean(readonly) || active };
    },
    activateVersion: async ({ versionDir }) => {
      rmSync(ctx.paths.currentLink, { force: true });
      symlinkSync(versionDir, ctx.paths.currentLink, "junction");
      return { ok: true };
    },
  });
  assert.equal(result.status, "failed");
  assert.equal(result.code, "MIGRATION_WRITER_ACTIVE");
  assert.equal(result.data.recovery.ok, false);
  assert.equal(result.data.recovery.code, "MIGRATION_WRITER_ACTIVE");
  assert.equal(stopCalls, 3);
  assert.equal(existsSync(markerPath), true);
  const retained = createDatabase(ctx.dbPath, { readonly: true });
  try {
    assert.equal(retained.prepare("SELECT COUNT(*) AS count FROM emails WHERE message_id=?")
      .get("target-only@example.invalid").count, 1, "recovery must not overwrite an active target database");
  } finally { retained.close(); }
});

test("a failure after writes open preserves migrated data instead of restoring the old snapshot", async (t) => {
  const ctx = await fixture(t);
  const prepared = await runMigrationCommand(
    ["prepare", "--handoff", ctx.handoff.handoff_path],
    { paths: ctx.paths },
  );
  const state = JSON.parse(readFileSync(prepared.data.state_path, "utf8"));
  let active = true;
  const result = await runMigrationCommand([
    "apply", "--handoff", ctx.handoff.handoff_path,
    "--state", prepared.data.state_path,
    "--confirm", prepared.data.acceptance_hash,
  ], {
    paths: ctx.paths,
    runStage: (stage) => {
      if (stage === "activate") {
        for (const suffix of ["-wal", "-shm"]) rmSync(`${ctx.dbPath}${suffix}`, { force: true });
        copyFileSync(state.staging_db, ctx.dbPath);
      }
      return { ok: true };
    },
    inspectService: async () => ({ ok: true, active, registered: true, enabled: true, healthy: active }),
    stopService: async () => { active = false; return { ok: true, active: false }; },
    startService: async ({ readonly }) => {
      if (readonly) {
        active = true;
        return { ok: true, active: true, healthy: true };
      }
      const db = createDatabase(ctx.dbPath);
      try {
        db.prepare("INSERT INTO emails (message_id, subject, direction) VALUES (?, ?, ?)")
          .run("target-write@example.invalid", "目标服务已写入", "inbound");
      } finally { db.close(); }
      active = false;
      return { ok: false, active: false, healthy: false };
    },
    activateVersion: async ({ versionDir }) => {
      rmSync(ctx.paths.currentLink, { force: true });
      symlinkSync(versionDir, ctx.paths.currentLink, "junction");
      return { ok: true, activeVersion: versionDir };
    },
  });
  assert.equal(result.status, "failed");
  assert.equal(result.code, "MIGRATION_SERVICE_FAILED");
  assert.equal(result.data.writes_opened, true);
  assert.equal(realpathSync(ctx.paths.currentLink), realpathSync(ctx.versionDir));
  const retained = createDatabase(ctx.dbPath, { readonly: true });
  try {
    assert.equal(retained.prepare("SELECT subject FROM emails WHERE message_id=?")
      .get("target-write@example.invalid").subject, "目标服务已写入");
  } finally { retained.close(); }
});
