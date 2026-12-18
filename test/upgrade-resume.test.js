import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readlinkSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { installAgentSkill } from "../src/install/skill.js";
import { inspectInstallUpgrade } from "../src/install/upgrade.js";
import { hashSourceValue, loadSourceCatalog } from "../src/upgrade/catalog.js";
import { createUpgradeJournal, readUpgradeJournal } from "../src/upgrade/journal.js";
import { takeUpgradeOwnership, upgradeProcessAlive } from "../src/upgrade/ownership.js";
import { runInstallUpgrade } from "../src/install/upgrade-coordinator.js";
import { commandFileHash, withCandidateJob } from "./helpers/upgrade-command-fixture.js";
import { historicalUpgradeSkipReason } from "./helpers/historical-upgrade-release.js";
import { withInterrupted, preflightArgs } from "./helpers/upgrade-resume-fixture.js";

const read = path => JSON.parse(readFileSync(path, "utf8"));
const seal = value => ({ ...value, record_hash: hashSourceValue(value) });
const freshSourceVersion = loadSourceCatalog().releases[0].version;
// Public snapshots carry only the current reviewed source. Route-independent
// recovery cases use that in-window V2 source; the final loop keeps the frozen
// historical 1.17/1.18 variants when the full-history mirror is present.
const withCurrentInterrupted = (callback, options = {}) =>
  withInterrupted(callback, { sourceVersion: freshSourceVersion, variant: "fresh", ...options });

test("a retained DB switch intent resumes using the bound candidate and seals the actual installation", async () => {
  await withCurrentInterrupted(async ctx => {
    const inode = statSync(ctx.paths.db).ino;
    const before = commandFileHash(ctx.paths.db);
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.status, "ready", JSON.stringify(result));
    assert.equal(result.recovered, true);
    assert.equal(result.no_op, false);
    assert.equal(statSync(ctx.paths.db).ino, inode, "resume must not replace an already-switched database");
    assert.equal(commandFileHash(ctx.paths.db), before);
    assert.equal(readUpgradeJournal({ home: ctx.paths.home, jobRoot: ctx.jobRoot }).journal.phase, "completed");
    assert.equal(existsSync(ctx.paths.maintenance_marker), false);
    assert.equal(ctx.events.includes("readonly"), true);
    assert.equal(ctx.events.includes("normal"), true);
  });
});

test("revoked online recovery restores the sealed DB and original runtime before runtime cutover", async () => {
  await withCurrentInterrupted(async ctx => {
    assert.equal(ctx.input.from.route, "v2-forward");
    const original = readlinkSync(ctx.installPaths.currentLink);
    const snapshot = read(join(ctx.jobRoot, "snapshot.json"));
    ctx.adapters.authorizeRecovery = async () => {
      throw Object.assign(new Error("revoked"), { code: "UPDATE_POLICY_CHANGED" });
    };
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.phase, "restored", JSON.stringify(result));
    assert.equal(result.code, "UPDATE_POLICY_CHANGED");
    assert.equal(result.rollback_allowed, true);
    assert.equal(commandFileHash(ctx.paths.db), snapshot.backup.manifest.database.sha256);
    assert.equal(readlinkSync(ctx.installPaths.currentLink), original);
    assert.equal(read(join(ctx.jobRoot, "aborted.json")).direct_pair, true);
    assert.equal(existsSync(ctx.paths.maintenance_marker), false);
    assert.equal(existsSync(join(ctx.jobRoot, "write-intent.json")), false);
    assert.ok(ctx.events.every(event => event === "stop"));
  }, { completeSwitch: true, sourceVersion: freshSourceVersion, variant: "fresh" });
});

test("a quiesced job left before DB cutover restores its original service without requiring online authorization", async () => {
  const originalService = { active: true, enabled: true, registered: true };
  await withCurrentInterrupted(async ctx => {
    let currentService = { ...originalService, active: false };
    ctx.adapters.inspectService = () => currentService;
    ctx.adapters.startService = async ({ readonly, recovery }) => {
      assert.equal(readonly, false);
      assert.equal(recovery, true);
      currentService = originalService;
      return { ...currentService, ok: true, healthy: true };
    };
    ctx.adapters.authorizeRecovery = () => assert.fail("restore locally before online authorization");
    const originalDb = commandFileHash(ctx.paths.db);
    const originalLink = readlinkSync(ctx.installPaths.currentLink);
    assert.equal(readUpgradeJournal({ home: ctx.paths.home, jobRoot: ctx.jobRoot }).journal.phase, "verified");

    const result = await runInstallUpgrade(ctx.args);
    assert.equal(result.phase, "restored", JSON.stringify(result));
    assert.equal(result.rollback_allowed, true);
    assert.equal(commandFileHash(ctx.paths.db), originalDb);
    assert.equal(readlinkSync(ctx.installPaths.currentLink), originalLink);
    assert.equal(existsSync(ctx.paths.maintenance_marker), false);
    assert.equal(read(join(ctx.jobRoot, "aborted.json")).phase, "restored");
    assert.equal(currentService.active, true);
  }, { beforeCutover: true, deadParent: true, originalService, sourceVersion: freshSourceVersion, variant: "fresh" });
});

for (const conflict of [null, "inode", "content"]) {
  test(`a journal-only database switch ${conflict ? `retains the gate on conflicting ${conflict}` : "restores the unchanged source after authorization expires"}`, async () => {
    const originalService = { active: true, enabled: true, registered: true };
    await withCurrentInterrupted(async ctx => {
      ctx.log().begin("db_switched");
      const originalDb = commandFileHash(ctx.paths.db);
      const originalLink = readlinkSync(ctx.installPaths.currentLink);
      const inode = statSync(ctx.paths.db).ino;
      let service = { ...originalService, active: false };
      ctx.adapters.inspectService = () => service;
      ctx.adapters.authorizeRecovery = () => {
        throw Object.assign(new Error("revoked"), { code: "UPDATE_POLICY_CHANGED" });
      };
      ctx.adapters.runCandidatePhase = () => assert.fail("must not start a candidate phase");
      ctx.adapters.startService = ({ readonly, recovery }) => {
        assert.equal(conflict, null);
        assert.equal(readonly, false);
        assert.equal(recovery, true);
        service = originalService;
        return { ...service, ok: true, healthy: true };
      };
      assert.equal(existsSync(join(ctx.jobRoot, "swap-intent.json")), false);
      if (conflict === "inode") {
        const unexpected = `${ctx.paths.db}.unexpected`;
        writeFileSync(unexpected, readFileSync(ctx.paths.db));
        renameSync(unexpected, ctx.paths.db);
      }
      if (conflict === "content") {
        const db = createDatabase(ctx.paths.db);
        try { db.exec("UPDATE emails SET subject='changed fixture' WHERE id=(SELECT MIN(id) FROM emails)"); }
        finally { db.close(); }
        assert.equal(statSync(ctx.paths.db).ino, inode);
        assert.notEqual(commandFileHash(ctx.paths.db), originalDb);
      }
      const beforeRecovery = commandFileHash(ctx.paths.db);
      const result = await runInstallUpgrade(ctx.args);
      assert.equal(result.phase, conflict ? "recovery_required" : "restored", JSON.stringify(result));
      assert.equal(result.code, conflict ? "UPGRADE_RECOVERY_REQUIRED" : "UPDATE_POLICY_CHANGED");
      assert.equal(service.active, !conflict);
      assert.equal(commandFileHash(ctx.paths.db), beforeRecovery);
      if (!conflict) assert.equal(statSync(ctx.paths.db).ino, inode);
      assert.equal(readlinkSync(ctx.installPaths.currentLink), originalLink);
      assert.equal(existsSync(ctx.paths.maintenance_marker), Boolean(conflict));
      assert.equal(existsSync(ctx.paths.activation_marker), false);
      assert.equal(existsSync(join(ctx.jobRoot, "aborted.json")), !conflict);
    }, { beforeCutover: true, deadParent: true, originalService, sourceVersion: freshSourceVersion, variant: "fresh" });
  });
}

for (const killAfterSwap of [false, true]) {
  test(`unavailable online authorization rolls back the closed DB switch using ${killAfterSwap ? "swap intent" : "sealed activation"}`, async () => {
    await withCurrentInterrupted(async ctx => {
      const original = readlinkSync(ctx.installPaths.currentLink);
      const snapshot = read(join(ctx.jobRoot, "snapshot.json"));
      const journal = readUpgradeJournal({ home: ctx.paths.home, jobRoot: ctx.jobRoot }).journal;
      assert.equal(journal.phase, "verified");
      assert.equal(journal.intent.phase, "db_switched");
      assert.equal(existsSync(join(ctx.jobRoot, "activation.json")), !killAfterSwap);
      ctx.adapters.authorizeRecovery = async () => {
        throw Object.assign(new Error("offline"), { code: "UPDATE_REGISTRY_NETWORK" });
      };
      const result = await runInstallUpgrade(ctx.args);
      assert.equal(result.phase, "restored", JSON.stringify(result));
      assert.equal(result.code, "UPDATE_REGISTRY_NETWORK");
      assert.equal(result.rollback_allowed, true);
      assert.equal(commandFileHash(ctx.paths.db), snapshot.backup.manifest.database.sha256);
      assert.equal(readlinkSync(ctx.installPaths.currentLink), original);
      assert.equal(existsSync(ctx.paths.maintenance_marker), false);
      assert.equal(existsSync(join(ctx.jobRoot, "write-intent.json")), false);
    }, { sourceVersion: freshSourceVersion, variant: "fresh", killAfterSwap });
  });
}

test("authorization lost after runtime cutover preserves the recovery gate without opening writes", async () => {
  await withCurrentInterrupted(async ctx => {
    let checks = 0;
    ctx.adapters.authorizeRecovery = async () => {
      if (++checks > 1) throw Object.assign(new Error("unavailable"), { code: "UPDATE_REGISTRY_UNREACHABLE" });
    };
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(checks, 2);
    assert.equal(result.phase, "recovery_required", JSON.stringify(result));
    assert.equal(result.code, "UPGRADE_RECOVERY_REQUIRED");
    assert.equal(result.rollback_allowed, false);
    assert.equal(readUpgradeJournal({ home: ctx.paths.home, jobRoot: ctx.jobRoot }).journal.phase, "accepted");
    assert.equal(existsSync(ctx.paths.maintenance_marker), true);
    assert.equal(existsSync(join(ctx.jobRoot, "aborted.json")), false);
    assert.equal(existsSync(join(ctx.jobRoot, "write-intent.json")), false);
    assert.equal(ctx.events.includes("normal"), false);
  }, { completeSwitch: true, sourceVersion: freshSourceVersion, variant: "fresh" });
});

test("SIGKILL after atomic DB replacement is recovered without losing or replacing the verified active file", async () => {
  await withCurrentInterrupted(async ctx => {
    const inode = statSync(ctx.paths.db).ino;
    const hash = commandFileHash(ctx.paths.db);
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.status, "ready", JSON.stringify(result));
    assert.equal(result.recovered, true);
    assert.equal(statSync(ctx.paths.db).ino, inode);
    assert.equal(commandFileHash(ctx.paths.db), hash);
    assert.ok(existsSync(join(ctx.jobRoot, "activation.json")));
    assert.equal(read(ctx.paths.activation_marker).status, "writes_enabled");
    assert.equal(existsSync(join(ctx.paths.home, "data", "migration-maintenance.lock")), false);
    assert.equal(existsSync(join(ctx.paths.home, "data", "thread-maintenance.lock")), false);
  }, { killAfterSwap: true });
});

test("real preflight identifies the retained job and the engine resumes without restaging or changing policy", async () => {
  await withCurrentInterrupted(async ctx => {
    const options = preflightArgs(ctx);
    const inspection = await inspectInstallUpgrade(options);
    assert.equal(inspection.recovery_job.job_id, basename(ctx.jobRoot));
    assert.equal(inspection.completed_job, null);
    const result = await ctx.runInstall({ ...options,
      upgradePreflightImpl: input => inspectInstallUpgrade({ ...input, policy: ctx.policy, catalog: ctx.catalog }),
      preparePolicyImpl: () => assert.fail("recovery must not rewrite policy before proving assets"),
      installRuntimeImpl: () => assert.fail("recovery must not replace its bound installed candidate"),
      ensureBrowserImpl: () => assert.fail("recovery must not change browser prerequisites"),
      onboardStatusImpl: () => assert.fail("recovery must not revisit authentication"),
      installServiceImpl: ctx.adapters.startService, stopServiceImpl: ctx.adapters.stopService,
      inspectServiceImpl: ctx.adapters.inspectService, installSkillImpl: ctx.adapters.installSkill,
      writeWrapperImpl: () => {},
    });
    assert.equal(result.status, "ready", JSON.stringify(result));
    assert.equal(result.migration.recovered, true);
    assert.equal(result.migration.job_id, basename(ctx.jobRoot));
  });
});

for (const cut of ["current", "previous", "skill"]) {
  test(`real SIGKILL after ${cut} publication resumes the original runtime and Skill transaction`, async () => {
    await withCurrentInterrupted(async ctx => {
      const home = join(ctx.paths.home, "agent-host-home");
      const sourceDir = join(ctx.jobRoot, "synthetic-skill");
      mkdirSync(sourceDir);
      writeFileSync(join(sourceDir, "SKILL.md"), "---\nname: zy-mail\nx-entry-profile: cli\n---\nTarget Skill\n");
      const hosts = ["agents", "codex", "claude"];
      for (const host of hosts) {
        const path = join(home, `.${host}`, "skills", "zy-mail");
        mkdirSync(path, { recursive: true });
        writeFileSync(join(path, "SKILL.md"), `Original ${host}\n`);
      }
      const skillOptions = { home, sourceDir, validate: false, onlyHosts: hosts };
      const previous = readlinkSync(ctx.installPaths.currentLink);
      const killedPath = cut === "skill" ? join(home, ".codex", "skills", "zy-mail")
        : ctx.installPaths[`${cut}Link`];
      const { adapters: ignored, ...args } = ctx.args;
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
import {runInstallUpgrade} from ${JSON.stringify(join(ctx.runtimeRoot, "src/install/upgrade-coordinator.js"))};
import {installAgentSkill} from ${JSON.stringify(join(ctx.runtimeRoot, "src/install/skill.js"))};
const rename = fs.renameSync;
fs.renameSync = (...args) => {
  const result = rename(...args);
  if (args[1] === ${JSON.stringify(killedPath)}) process.kill(process.pid, "SIGKILL");
  return result;
};
syncBuiltinESMExports();
const result = await runInstallUpgrade({...${JSON.stringify(args)}, adapters:{
  stopService:async()=>({ok:true,active:false}),
  inspectService:async()=>({active:false,registered:false,enabled:false}),
  startService:async()=>({ok:true,active:true,registered:true,enabled:true,healthy:true}),
  installSkill:({upgrade})=>installAgentSkill({...${JSON.stringify(skillOptions)},upgrade}),
}});
console.log(JSON.stringify(result));
`], { cwd: ctx.runtimeRoot, env: { ...process.env, ZYMAIL_HOME: ctx.paths.home },
        encoding: "utf8", timeout: 120_000 });
      assert.equal(child.signal, "SIGKILL", child.stdout + child.stderr);
      const inode = statSync(ctx.paths.db).ino;
      const hash = commandFileHash(ctx.paths.db);
      const inspection = await inspectInstallUpgrade(preflightArgs(ctx));
      assert.equal(inspection.recovery_job.job_id, basename(ctx.jobRoot));
      const result = await ctx.runInstallUpgrade({ ...ctx.args, adapters: { ...ctx.adapters,
        installSkill: ({ upgrade }) => installAgentSkill({ ...skillOptions, upgrade }) } });
      assert.equal(result.status, "ready", JSON.stringify(result));
      assert.equal(result.recovered, true);
      assert.equal(statSync(ctx.paths.db).ino, inode);
      assert.equal(commandFileHash(ctx.paths.db), hash);
      assert.equal(readlinkSync(ctx.installPaths.currentLink), ctx.versionDir);
      assert.equal(readlinkSync(ctx.installPaths.previousLink), previous);
      for (const receipt of result.skill.receipts) {
        assert.equal(readFileSync(join(receipt.backup_path, "SKILL.md"), "utf8"), `Original ${receipt.host}\n`);
      }
    }, { deadParent: true });
  });
}

test("a different package cannot take over the retained job or its maintenance gate", async () => {
  await withCurrentInterrupted(async ctx => {
    const options = preflightArgs(ctx);
    const before = commandFileHash(ctx.paths.db);
    const gate = readFileSync(ctx.paths.maintenance_marker, "utf8");
    writeFileSync(options.packagePath, "different package bytes");
    await assert.rejects(() => inspectInstallUpgrade(options),
      error => /^UPGRADE_/.test(error.code));
    assert.equal(commandFileHash(ctx.paths.db), before);
    assert.equal(readFileSync(ctx.paths.maintenance_marker, "utf8"), gate);
    assert.deepEqual(ctx.events, []);
  });
});

test("unknown maintenance lock ownership refuses resume and retains every active asset", async () => {
  await withCurrentInterrupted(async ctx => {
    const lock = join(ctx.paths.home, "data", "migration-maintenance.lock");
    writeFileSync(lock, "999999999\n2026-10-05T00:00:00Z\n");
    const before = commandFileHash(ctx.paths.db);
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.status, "failed");
    assert.equal(result.code, "UPGRADE_LOCKED");
    assert.equal(commandFileHash(ctx.paths.db), before);
    assert.equal(readFileSync(lock, "utf8"), "999999999\n2026-10-05T00:00:00Z\n");
    assert.equal(read(ctx.paths.activation_marker).status, "activated_readonly");
    assert.ok(existsSync(ctx.paths.maintenance_marker));
    assert.equal(existsSync(join(ctx.jobRoot, "completion.json")), false);
  });
});

test("changed active facts before writes open cannot be overwritten by candidate recovery", async () => {
  await withCurrentInterrupted(async ctx => {
    const db = createDatabase(ctx.paths.db);
    try { db.prepare("UPDATE emails SET subject=? WHERE id=1").run("synthetic unbound writer"); }
    finally { db.close(); }
    const before = commandFileHash(ctx.paths.db);
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.status, "failed");
    assert.equal(result.phase, "recovery_required");
    assert.equal(commandFileHash(ctx.paths.db), before);
    assert.equal(read(ctx.paths.activation_marker).status, "activated_readonly");
    assert.ok(existsSync(ctx.paths.maintenance_marker));
    assert.equal(ctx.events.includes("normal"), false);
  });
});

test("a completed DB switch resumes with read-only verification and never replaces the active file", async () => {
  await withCurrentInterrupted(async ctx => {
    const before = commandFileHash(ctx.paths.db);
    const inode = statSync(ctx.paths.db).ino;
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.status, "ready", JSON.stringify(result));
    assert.equal(result.recovered, true);
    assert.equal(commandFileHash(ctx.paths.db), before);
    assert.equal(statSync(ctx.paths.db).ino, inode);
  }, { completeSwitch: true });
});

test("a new installer takes over a dead parent without rewriting its bound gate", async () => {
  await withCurrentInterrupted(async ctx => {
    const gate = readFileSync(ctx.paths.maintenance_marker, "utf8");
    const before = commandFileHash(ctx.paths.db);
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.status, "ready", JSON.stringify(result));
    assert.equal(result.recovered, true);
    assert.equal(commandFileHash(ctx.paths.db), before);
    assert.equal(read(join(ctx.jobRoot, "recovery-owner.json")).parent_pid, process.pid);
    const snapshot = read(join(ctx.jobRoot, "snapshot.json"));
    const originalGate = snapshot.recovery_assets.find(asset => asset.kind === "maintenance_marker");
    assert.equal(readFileSync(join(ctx.jobRoot, originalGate.backup_path), "utf8"), gate);
  }, { deadParent: true });
});

for (const damaged of ["backup_database", "backup_resource", "recovery_config", "swap_intent"]) {
  test(`resume rejects a damaged ${damaged} before switching runtime or opening writes`, async () => {
    await withCurrentInterrupted(async ctx => {
      const snapshot = read(join(ctx.jobRoot, "snapshot.json"));
      let path;
      if (damaged === "backup_database") path = snapshot.backup.database_path;
      if (damaged === "backup_resource") {
        assert.ok(snapshot.backup.manifest.files.length > 0);
        path = join(snapshot.backup.backup_dir, snapshot.backup.manifest.files[0].backup_path);
      }
      if (damaged === "recovery_config") {
        path = join(ctx.jobRoot, snapshot.recovery_assets.find(asset => asset.kind === "config").backup_path);
      }
      if (damaged === "swap_intent") path = join(ctx.jobRoot, "swap-intent.json");
      writeFileSync(path, "damaged retained asset");
      const before = commandFileHash(ctx.paths.db);
      const result = await ctx.runInstallUpgrade(ctx.args);
      assert.equal(result.status, "failed", JSON.stringify(result));
      assert.equal(result.phase, "recovery_required");
      assert.equal(commandFileHash(ctx.paths.db), before);
      assert.equal(ctx.events.includes("skill"), false);
      assert.ok(existsSync(ctx.paths.maintenance_marker));
    }, { killAfterSwap: true });
  });
}

test("a committed WAL cannot hide active changes from missing-receipt recovery", async () => {
  await withCurrentInterrupted(async ctx => {
    const db = createDatabase(ctx.paths.db);
    try {
      db.exec("PRAGMA journal_mode=WAL");
      db.prepare("UPDATE emails SET subject=? WHERE id=1").run("synthetic WAL writer");
      const walHash = commandFileHash(`${ctx.paths.db}-wal`);
      const result = await ctx.runInstallUpgrade(ctx.args);
      assert.equal(result.status, "failed", JSON.stringify(result));
      assert.equal(ctx.events.includes("normal"), false);
      assert.equal(commandFileHash(`${ctx.paths.db}-wal`), walHash);
      assert.equal(db.prepare("SELECT subject FROM emails WHERE id=1").get().subject, "synthetic WAL writer");
    } finally { db.close(); }
  }, { killAfterSwap: true });
});

test("recovery never takes a gate from a different live installer", async () => {
  await withCandidateJob(async ctx => {
    createUpgradeJournal({ input: ctx.input, policy: ctx.policy });
    assert.equal(upgradeProcessAlive(process.ppid), true);
    const gate = { ...read(ctx.paths.maintenance_marker), parent_pid: process.ppid };
    writeFileSync(ctx.paths.maintenance_marker, JSON.stringify(gate));
    const before = readFileSync(ctx.paths.maintenance_marker, "utf8");
    assert.throws(() => takeUpgradeOwnership(ctx.input), error => error.code === "UPGRADE_LOCKED");
    assert.equal(readFileSync(ctx.paths.maintenance_marker, "utf8"), before);
    assert.equal(existsSync(join(ctx.jobRoot, "recovery-owner.json")), false);
  }, { sourceVersion: freshSourceVersion, variant: "fresh" });
});

test("a foreign sealed recovery owner is preserved instead of replaced", async () => {
  await withCurrentInterrupted(async ctx => {
    const gate = read(ctx.paths.maintenance_marker);
    const file = join(ctx.jobRoot, "recovery-owner.json");
    const foreign = seal({ schema_version: 1, job_id: "up_foreign", job_root: ctx.jobRoot,
      input_hash: hashSourceValue(ctx.input), gate_hash: hashSourceValue(gate),
      original_pid: gate.parent_pid, parent_pid: 999999999 });
    writeFileSync(file, JSON.stringify(foreign));
    const before = commandFileHash(ctx.paths.db);
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.equal(result.code, "UPGRADE_LOCKED");
    assert.equal(commandFileHash(ctx.paths.db), before);
    assert.deepEqual(read(file), foreign);
    assert.equal(ctx.events.includes("skill"), false);
  });
});

test("fresh installation resumes its first DB replacement without inventing a source runtime", async () => {
  await withCurrentInterrupted(async ctx => {
    const inspection = await inspectInstallUpgrade(preflightArgs(ctx));
    assert.equal(inspection.source.route, "fresh");
    assert.equal(inspection.recovery_job.job_id, basename(ctx.jobRoot));
    const before = commandFileHash(ctx.paths.db);
    const result = await ctx.runInstallUpgrade({ ...ctx.args, inspection });
    assert.equal(result.status, "ready", JSON.stringify(result));
    assert.equal(result.recovered, true);
    assert.equal(commandFileHash(ctx.paths.db), before);
  }, { fresh: true, killAfterSwap: true });
});

for (const [sourceVersion, variant] of [["1.17.12", "migrated"], ["1.18.0", "fresh"]]) {
  test(`${sourceVersion} ${variant} resumes its verified V2 database without importing an old backup`, {
    skip: historicalUpgradeSkipReason(),
  }, async () => {
    await withInterrupted(async ctx => {
      assert.equal(ctx.input.from.route, "v2-forward");
      const before = commandFileHash(ctx.paths.db);
      const inode = statSync(ctx.paths.db).ino;
      const result = await ctx.runInstallUpgrade(ctx.args);
      assert.equal(result.status, "ready", JSON.stringify(result));
      assert.equal(result.recovered, true);
      assert.equal(commandFileHash(ctx.paths.db), before);
      assert.equal(statSync(ctx.paths.db).ino, inode);
    }, { sourceVersion, variant, killAfterSwap: true });
  });
}
