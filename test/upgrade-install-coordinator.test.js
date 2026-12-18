import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { activateVersion, writeVerifiedRuntimeIdentity } from "../src/install/runtime.js";
import { claimInstallation, inspectInstallation, withStandardInstallation } from "../src/install/shared-installation.js";
import { acquireWorkerLock } from "../src/managed/local-store.js";
import { createSharedService, SHARED_SERVICE_DIRECTORY } from "../src/managed/shared-service.js";
import { inspectInstallUpgrade, runInstalledCandidatePhase } from "../src/install/upgrade.js";
import { inspectInstallUpgradeJobs, readBoundInstallMigration } from "../src/install/upgrade-coordinator.js";
import { readActiveReleaseRuntime, readVersionedReleaseRuntime } from "../src/update/install-source.js";
import { runMarketplaceCommand } from "../src/update/marketplace.js";
import { readMarketplaceOfflinePending } from "../src/update/marketplace-offline.js";
import { readManagedUpdateConfig } from "../src/update/config.js";
import { marketplaceRegistryDigest } from "../src/update/transaction.js";
import { createHash } from "node:crypto";
import { detectUpgradeSource } from "../src/upgrade/source.js";
import { readUpgradeJournal } from "../src/upgrade/journal.js";
import { hashSourceValue, loadSourceCatalog } from "../src/upgrade/catalog.js";
import { withCandidateJob, commandFileHash } from "./helpers/upgrade-command-fixture.js";

const read = file => JSON.parse(readFileSync(file, "utf8"));
// This public snapshot only ships the current reviewed release. Mechanical
// coordinator cases run against that in-window source; the private full-history
// mirror keeps the older 1.17/1.18 source windows covered.
const currentSourceVersion = loadSourceCatalog().releases.at(-1).version;
async function withInstall(callback, options = { sourceVersion: currentSourceVersion, variant: "fresh" }) {
  return withCandidateJob(async ctx => {
    rmSync(ctx.paths.maintenance_marker);
    rmSync(ctx.jobRoot, { recursive: true });
    const paths = { zymailHome: ctx.paths.home, db: ctx.paths.db, appRoot: ctx.appRoot,
      currentLink: join(ctx.appRoot, "current"), previousLink: join(ctx.appRoot, "previous"),
      versionsDir: join(ctx.appRoot, "versions") };
    const inspection = { status: "ready", source: ctx.input.from, build: ctx.build, policy: ctx.policy };
    const events = [];
    const adapters = {
      inspectService: async () => { events.push("status"); return { active: false, registered: false, enabled: false }; },
      stopService: async () => { events.push("stop"); return { ok: true, active: false }; },
      activateRuntime: async args => { events.push("runtime"); return activateVersion(args); },
      installSkill: async () => { events.push("skill"); return { status: "skipped" }; },
      startService: async ({ readonly }) => {
        events.push(readonly ? "readonly-health" : "normal-health");
        const marker = read(ctx.paths.activation_marker);
        assert.equal(marker.status, readonly ? "activated_readonly" : "writes_enabled");
        assert.equal(existsSync(ctx.paths.maintenance_marker), readonly);
        return { ok: true, registered: true, enabled: true, active: true, healthy: true };
      },
    };
    const args = { paths, inspection, versionDir: ctx.versionDir, jobId: "up_install", adapters };
    return callback({ ...ctx, installPaths: paths, args, events, adapters,
      installedJob: join(ctx.paths.home, "data", "upgrade", "jobs", "up_install") });
  }, options);
}

function useFixtureInstallationEnvironment(t, ctx) {
  const { HOME, USERPROFILE = HOME, LOCALAPPDATA = join(HOME, "AppData", "Local") } = ctx.source.env;
  const environment = { HOME, USERPROFILE, LOCALAPPDATA, ZYMAIL_HOME: ctx.paths.home };
  const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

async function claimPreactivatedInstall(t, ctx) {
  useFixtureInstallationEnvironment(t, ctx);
  // The first install published the CLI before login and left no database.
  symlinkSync(ctx.versionDir, ctx.installPaths.currentLink, "junction");
  const claimed = await claimInstallation({ verifiedInstallation: {
    kind: "active", appRoot: ctx.installPaths.appRoot, dataHome: ctx.paths.home,
    version: ctx.build.target_version, packageSha256: ctx.build.package_sha256,
  } });
  assert.equal(claimed.data_home, realpathSync(ctx.paths.home));
  const source = await detectUpgradeSource({
    dbPath: ctx.paths.db, runtimeDir: ctx.installPaths.currentLink, markerPath: ctx.paths.activation_marker,
    policy: ctx.policy, catalog: ctx.catalog, targetBuild: ctx.build,
  });
  return { source, claimed };
}

test("a claimed pre-activated fresh install completes through the upgrade coordinator", async t => {
  await withInstall(async ctx => {
    const { source } = await claimPreactivatedInstall(t, ctx);
    assert.equal(source.route, "fresh");
    assert.equal(source.runtime.version, ctx.build.target_version);

    const result = await ctx.runInstallUpgrade({
      ...ctx.args,
      inspection: { status: "ready", source, build: ctx.build, policy: ctx.policy },
      jobId: "up_preactivated",
    });
    assert.equal(result.status, "ready", JSON.stringify(result));
    assert.equal(result.phase, "completed");
    assert.equal(realpathSync(ctx.installPaths.currentLink), realpathSync(ctx.versionDir));
    assert.equal(existsSync(ctx.installPaths.previousLink), false);
  }, { fresh: true });
});

test("a verified shared upgrade leaves the on-demand installation stopped", async t => {
  await withInstall(async ctx => {
    const { source, claimed } = await claimPreactivatedInstall(t, ctx);
    const active = inspectInstallation().active_install;
    assert.ok(active);
    const pid = 2_000_000_001;
    let runtime;
    const service = createSharedService({
      installation: { storeId: claimed.store_id, dataHome: claimed.data_home, runtimeId: active.install_id },
      launch: ({ instance_id }) => {
        runtime = service.enterRuntime({ mode: "on_demand", instanceId: instance_id, pid });
        runtime.ready();
        return pid;
      },
      isProcessGone: () => false,
    });
    const hold = { owner: { host_installation_id: "fixture", profile_id: "web", session_id: "first", generation: 1 },
      request_id: "shared-start", kind: "connection", timeout_ms: 1000, lease_ms: 30_000 };
    await service.acquireService(hold);
    runtime.exit();

    const phases = [];
    const args = { ...ctx.args, allowOnDemand: true,
      inspection: { status: "ready", source, build: ctx.build, policy: ctx.policy },
      adapters: { ...ctx.adapters, runCandidatePhase: async args => {
        phases.push(args.phase);
        return runInstalledCandidatePhase(args);
      } },
    };
    assert.equal((await ctx.runInstallUpgrade({ ...args, allowOnDemand: false })).code,
      "UPGRADE_ON_DEMAND_REATTACH_REQUIRED");
    const result = await ctx.runInstallUpgrade(args);
    assert.equal(result.status, "ready", JSON.stringify(result));
    assert.equal(result.service_mode, "on_demand");
    assert.ok(phases.indexOf("verify-health") > phases.indexOf("db-switch"));
    assert.ok(phases.indexOf("verify-health") < phases.indexOf("open-writes"));
    assert.ok(!ctx.events.some(event => event === "stop" || event.endsWith("-health")));
    assert.equal(existsSync(ctx.paths.maintenance_marker), false);
    const repeated = await ctx.runInstallUpgrade(args);
    assert.equal(repeated.status, "ready");
    assert.equal(repeated.service_mode, "on_demand");
    assert.equal(repeated.no_op, true);
    assert.equal(createSharedService({ installation: { storeId: claimed.store_id, dataHome: claimed.data_home } })
      .readServiceStatus().state, "stopped");
  }, { fresh: true });
});

test("the coordinator runs real candidate phases in order and seals completion only after normal health", async () => {
  await withInstall(async ctx => {
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.status, "ready", JSON.stringify(result));
    assert.equal(result.phase, "completed");
    assert.equal(result.state.status, "current");
    assert.equal(realpathSync(ctx.installPaths.currentLink), realpathSync(ctx.versionDir));
    assert.deepEqual(ctx.events, ["status", "stop", "status", "runtime", "skill",
      "readonly-health", "stop", "status", "normal-health"]);
    const loaded = readUpgradeJournal({ home: ctx.paths.home, jobRoot: ctx.installedJob });
    assert.equal(loaded.journal.phase, "completed");
    assert.equal(loaded.writeIntent.valid, true);
    assert.equal(existsSync(ctx.paths.maintenance_marker), false);
    assert.equal(read(join(ctx.installedJob, "completion.json")).job_id, basename(ctx.installedJob));
  });
});

test("a standalone upgrade stops the old unbound worker before waiting for its writer lock", async t => {
  await withInstall(async ctx => {
    useFixtureInstallationEnvironment(t, ctx);
    const dataHome = realpathSync(ctx.paths.home);
    const controlRoot = join(dataHome, SHARED_SERVICE_DIRECTORY);
    const workerModule = new URL("../src/managed/shared-webui.js", import.meta.url).href;
    const worker = spawn(process.execPath, ["--input-type=module", "--eval", `
      const { lockUnboundSharedService } = await import(process.argv[1]);
      const release = lockUnboundSharedService(process.argv[2]);
      process.once("message", () => {
        release();
        process.disconnect();
      });
      process.send("locked");
    `, workerModule, dataHome], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const exited = once(worker, "exit");
    try {
      const [message] = await Promise.race([once(worker, "message"), exited]);
      assert.equal(message, "locked");
      assert.equal(acquireWorkerLock(controlRoot), null);
      assert.equal(existsSync(join(controlRoot, "shared-state.sqlite3")), false);

      let active = true;
      const { startService } = ctx.adapters;
      ctx.adapters.inspectService = async () => ({ active, registered: true, enabled: true, healthy: active });
      ctx.adapters.stopService = async () => {
        if (worker.connected) {
          worker.send("stop");
          assert.deepEqual(await exited, [0, null]);
        }
        active = false;
        return { ok: true, active };
      };
      ctx.adapters.startService = async options => {
        const result = await startService(options);
        active = result.active;
        return result;
      };

      const result = await withStandardInstallation({ paths: ctx.installPaths }, async location => {
        assert.equal(location.data_home, dataHome);
        const service = createSharedService({ installation: { storeId: location.store_id, dataHome } });
        assert.equal(service.readServiceStatus().instance_id, null);
        return ctx.runInstallUpgrade(ctx.args);
      });
      assert.equal(result.status, "ready", JSON.stringify(result));
      assert.equal(result.phase, "completed");
      assert.equal(result.no_op, false);
      assert.equal(result.service.healthy, true);
      assert.equal(worker.exitCode, 0);
      const release = acquireWorkerLock(controlRoot);
      assert.ok(release);
      release();
      assert.equal(realpathSync(ctx.installPaths.currentLink), realpathSync(ctx.versionDir));
      assert.equal(existsSync(ctx.paths.maintenance_marker), false);
      const db = createDatabase(ctx.paths.db, { readonly: true });
      try {
        assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
        assert.equal(db.prepare("SELECT count(*) AS count FROM emails").get().count, ctx.source.seed.emails);
        assert.equal(db.prepare("SELECT subject FROM emails WHERE message_id = 'fixture-1'").get().subject, "合成迁移邮件 1");
      } finally { db.close(); }
    } finally {
      if (worker.exitCode === null && worker.signalCode === null) worker.kill();
      await exited;
    }
  }, {
    sourceVersion: loadSourceCatalog().releases.at(-1).version,
    variant: "fresh",
    prepareSource: ({ runtimeDir, sourceVersion, sourceRevision }) => {
      const installed = join(runtimeDir, "node_modules", "zymail");
      mkdirSync(join(installed, "bin"), { recursive: true });
      for (const relative of ["package.json", "bin/zy-mail.js"]) {
        copyFileSync(join(runtimeDir, relative), join(installed, relative));
      }
      writeVerifiedRuntimeIdentity({ versionDir: runtimeDir, version: sourceVersion,
        packageSha256: `sha256:${"a".repeat(64)}`, buildId: `sha256:${"b".repeat(32)}`, sourceRevision });
    },
  });
});

test("assisted handoff preserves committed WAL data while the old database stays active", async () => {
  await withInstall(async ctx => {
    const walWriter = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { DatabaseSync } from "node:sqlite";
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
      db.exec("UPDATE emails SET subject='archived WAL proof' WHERE id=(SELECT MIN(id) FROM emails)");
      process.exit(0);
    `, ctx.paths.db], { encoding: "utf8" });
    assert.equal(walWriter.status, 0, walWriter.stderr);
    assert.equal(existsSync(`${ctx.paths.db}-wal`), true);

    const oldRuntime = realpathSync(ctx.installPaths.currentLink);
    const result = await ctx.runInstallMigrationHandoff(ctx.args);
    assert.equal(result.status, "ready", JSON.stringify(result));
    assert.equal(result.route, "archive-and-install");
    assert.equal(result.migration_handoff.status, "pending");
    assert.equal(result.migration_handoff.source_version, currentSourceVersion);
    assert.ok(result.migration_handoff.prompt.includes(result.migration_handoff.handoff_path));

    const saved = createDatabase(result.migration_handoff.backup_path, { readonly: true });
    const active = createDatabase(ctx.paths.db, { readonly: true });
    try {
      assert.equal(saved.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      assert.equal(saved.prepare("SELECT subject FROM emails ORDER BY id LIMIT 1").get().subject, "archived WAL proof");
      assert.equal(active.prepare("SELECT subject FROM emails ORDER BY id LIMIT 1").get().subject, "archived WAL proof");
    } finally {
      saved.close();
      active.close();
    }
    assert.equal(realpathSync(ctx.installPaths.currentLink), oldRuntime);
  }, { sourceVersion: currentSourceVersion, variant: "fresh", archiveOldData: true });
});

test("assisted install retains the old runtime and database and publishes a verified handoff", async () => {
  await withInstall(async ctx => {
    const oldRuntime = realpathSync(ctx.installPaths.currentLink);
    const before = createDatabase(ctx.paths.db, { readonly: true });
    const subject = before.prepare("SELECT subject FROM emails ORDER BY id LIMIT 1").get()?.subject;
    before.close();
    let active = true;
    ctx.adapters.inspectService = async () => ({ active, registered: true, enabled: true, healthy: active });
    ctx.adapters.stopService = async () => {
      active = false;
      return { ok: true, active };
    };
    ctx.adapters.startService = async () => {
      active = true;
      return { ok: true, registered: true, enabled: true, active: true, healthy: true };
    };

    const options = { ...ctx.args, jobId: "up_aabc-dec0" };
    const result = await ctx.runInstallMigrationHandoff(options);
    assert.equal(result.status, "ready", JSON.stringify(result));
    assert.equal(result.phase, "migration_handoff");
    assert.equal(result.code, "MIGRATION_AGENT_HANDOFF_READY");
    assert.equal(realpathSync(ctx.installPaths.currentLink), oldRuntime);
    assert.equal(active, true);
    assert.equal(existsSync(ctx.paths.maintenance_marker), false);
    const after = createDatabase(ctx.paths.db, { readonly: true });
    try {
      assert.equal(after.prepare("SELECT subject FROM emails ORDER BY id LIMIT 1").get()?.subject, subject);
    } finally {
      after.close();
    }
    const handoff = read(result.migration_handoff.handoff_path);
    assert.equal(handoff.status, "pending");
    assert.equal(handoff.source_version, ctx.input.from.version);
    assert.equal(handoff.target_version, ctx.build.target_version);
    assert.equal(existsSync(handoff.guide_path), true);
    const backup = createDatabase(handoff.backup_path, { readonly: true });
    try {
      assert.equal(backup.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    } finally {
      backup.close();
    }
    const repeated = await ctx.runInstallMigrationHandoff(options);
    assert.equal(repeated.status, "ready", JSON.stringify(repeated));
    assert.equal(repeated.migration_handoff.handoff_path, result.migration_handoff.handoff_path);
    const identity = { paths: ctx.installPaths, jobId: result.job_id, sourceVersion: handoff.source_version,
      targetVersion: handoff.target_version, buildId: ctx.build.build_id, packageSha256: ctx.build.package_sha256 };
    assert.equal(readBoundInstallMigration(identity).handoff_id, handoff.handoff_id);
    assert.throws(() => readBoundInstallMigration({ ...identity, packageSha256: `sha256:${"0".repeat(64)}` }),
      { code: "UPGRADE_RECOVERY_REQUIRED" });

    // The historical fixture puts its executable at the version root. Supply
    // the equivalent managed runtime layout used by the marketplace probe.
    const oldPackage = join(oldRuntime, "node_modules", "zymail");
    mkdirSync(join(oldPackage, "bin"), { recursive: true });
    for (const relative of ["package.json", "bin/zy-mail.js"]) copyFileSync(join(oldRuntime, relative), join(oldPackage, relative));
    const paths = { ...ctx.installPaths, data: join(ctx.paths.home, "data") };
    const source = readActiveReleaseRuntime(paths, { allowLegacy: true })?.identity;
    assert.equal(source?.version, handoff.source_version);
    assert.equal(readVersionedReleaseRuntime(realpathSync(handoff.target_runtime))?.package_sha256, ctx.build.package_sha256);
    const receipts = join(paths.data, "online-update");
    mkdirSync(receipts);
    const path = join(receipts, "last-receipt.json");
    const registry = "https://fixture.invalid/npm/";
    const candidate = "a".repeat(64);
    const saved = { phase: "migration_handoff", channel: "production", candidate_id: candidate, job_id: result.job_id,
      source_version: handoff.source_version, target_version: handoff.target_version, build_id: ctx.build.build_id,
      application_sha256: ctx.build.package_sha256.slice("sha256:".length), migration_handoff: handoff };
    const command = (args) => runMarketplaceCommand(["--registry", registry, ...args],
      { paths, root: handoff.target_runtime, bootstrap: assert.fail, readConfig: assert.fail });
    writeFileSync(path, JSON.stringify(saved));
    assert.equal((await command(["--pending"])).code, "UPDATE_MIGRATION_HANDOFF_UNVERIFIED");
    saved.marketplace_registry_sha256 = marketplaceRegistryDigest(registry);
    saved.marketplace_source = source;
    writeFileSync(path, JSON.stringify(saved));
    const retained = await command(["--pending"]);
    assert.equal(retained.code, "UPDATE_MIGRATION_HANDOFF", JSON.stringify(retained));
    assert.equal(retained.data.candidate_id, candidate);
    assert.equal(retained.data.job_id, result.job_id);
    assert.equal(retained.data.migration_handoff.handoff_path, handoff.handoff_path);
    assert.equal(retained.data.migration_handoff.prompt, undefined);
    assert.equal((await command(["--continue", "b".repeat(64)])).code, "UPDATE_MIGRATION_HANDOFF_UNVERIFIED");
    const other = await runMarketplaceCommand(["--registry", "https://other.invalid/", "--pending"],
      { paths, root: handoff.target_runtime, bootstrap: assert.fail });
    assert.equal(other.code, "UPDATE_MIGRATION_HANDOFF_UNVERIFIED");

    const offlineReceipt = join(receipts, "offline-migration-handoff.json");
    const approved = Buffer.from("synthetic immutable approval");
    writeFileSync(offlineReceipt, JSON.stringify({ schema_version: 1, job_id: result.job_id, handoff_id: handoff.handoff_id,
      source, source_version: handoff.source_version, target_version: handoff.target_version, build_id: ctx.build.build_id,
      application_sha256: saved.application_sha256, approval_sha256: createHash("sha256").update(approved).digest("hex") }));
    const policyPath = join(paths.zymailHome, "device-update-policy.json");
    writeFileSync(policyPath, '{"enabled":false}', { mode: 0o600 });
    const policy = process.platform === "win32"
      ? { platform: "win32", configPath: policyPath, realpath: () => "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        execFile: () => "OK:" + readFileSync(policyPath).toString("base64") }
      : { configPath: policyPath, trustRoot: paths.zymailHome, administratorUid: process.getuid() };
    const offline = { paths, expectedVersion: handoff.target_version,
      readPolicy: () => readManagedUpdateConfig(policy), readReceipt: () => approved };
    const offlinePending = await readMarketplaceOfflinePending(offline);
    assert.equal(offlinePending.code, "UPDATE_MIGRATION_HANDOFF");
    assert.equal(offlinePending.data.job_id, result.job_id);
    assert.equal(offlinePending.data.migration_handoff.handoff_path, handoff.handoff_path);
    await assert.rejects(readMarketplaceOfflinePending({ ...offline, readReceipt: () => Buffer.from("new approval") }),
      { code: "UPDATE_MIGRATION_HANDOFF_UNVERIFIED" });
    await assert.rejects(readMarketplaceOfflinePending({ ...offline, expectedVersion: "2.0.0" }),
      { code: "UPDATE_MIGRATION_HANDOFF_UNVERIFIED" });
    writeFileSync(join(oldPackage, "bin", "zy-mail.js"), "// A different executable of the same version");
    assert.equal((await command(["--pending"])).code, "UPDATE_MIGRATION_HANDOFF_UNVERIFIED");
    await assert.rejects(readMarketplaceOfflinePending(offline), { code: "UPDATE_MIGRATION_HANDOFF_UNVERIFIED" });
    assert.equal(realpathSync(ctx.installPaths.currentLink), oldRuntime);
  }, { sourceVersion: currentSourceVersion, variant: "fresh", archiveOldData: true });
});

test("archive install restores the verified old database and runtime if readonly health fails", async () => {
  await withInstall(async ctx => {
    const oldRuntime = realpathSync(ctx.installPaths.currentLink);
    const before = createDatabase(ctx.paths.db, { readonly: true });
    const emails = before.prepare("SELECT count(*) AS count FROM emails").get().count;
    before.close();
    let active = true;
    ctx.adapters.inspectService = async () => ({ active, registered: true, enabled: true });
    ctx.adapters.stopService = async () => {
      active = false;
      return { ok: true, active };
    };
    ctx.adapters.startService = async ({ readonly, recovery }) => {
      if (readonly) return { ok: false, active: false, healthy: false };
      assert.equal(recovery, true);
      assert.equal(realpathSync(ctx.installPaths.currentLink), oldRuntime);
      active = true;
      return { ok: true, active, registered: true, enabled: true, healthy: true };
    };

    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.phase, "restored", JSON.stringify(result));
    assert.equal(result.code, "UPGRADE_SERVICE_UNAVAILABLE");
    assert.equal(active, true);
    assert.equal(existsSync(ctx.paths.maintenance_marker), false);
    assert.equal(readUpgradeJournal({ home: ctx.paths.home, jobRoot: ctx.installedJob }).writeIntent.present, false);
    assert.equal(inspectInstallUpgradeJobs({ paths: ctx.installPaths, build: ctx.build }), null);
    const restored = createDatabase(ctx.paths.db, { readonly: true });
    try { assert.equal(restored.prepare("SELECT count(*) AS count FROM emails").get().count, emails); }
    finally { restored.close(); }
  }, { sourceVersion: currentSourceVersion, variant: "fresh", archiveOldData: true });
});

test("upgrade call order keeps inspection, stop, backup, db-switch, runtime, read-only verify and open-writes in sequence", async () => {
  await withInstall(async ctx => {
    const order = [];
    const wrap = (name, fn) => async (...args) => { order.push(name); return fn(...args); };
    const origin = ctx.adapters.runCandidatePhase;
    const candidate = origin ?? runInstalledCandidatePhase;
    const args = { ...ctx.args,
      adapters: { ...ctx.adapters,
        runCandidatePhase: async (phaseArgs) => {
          order.push(`candidate:${phaseArgs.phase}`);
          return candidate(phaseArgs);
        },
      } };
    const before = { db: commandFileHash(ctx.paths.db),
      current: realpathSync(ctx.installPaths.currentLink) };
    const probing = { ...ctx.adapters,
      inspectService: wrap("inspect", ctx.adapters.inspectService),
      stopService: wrap("stop", ctx.adapters.stopService),
      activateRuntime: wrap("activate-runtime", ctx.adapters.activateRuntime),
      installSkill: wrap("install-skill", ctx.adapters.installSkill),
      startService: wrap("start-service", ctx.adapters.startService) };
    const probed = { ...args, adapters: { ...args.adapters, ...probing } };
    const result = await ctx.runInstallUpgrade(probed);
    assert.equal(result.status, "ready", JSON.stringify(result));
    const seen = (name) => order.indexOf(name);
    assert.ok(seen("stop") < seen("candidate:prepare"), order.join(" > "));
    assert.ok(seen("candidate:prepare") < seen("candidate:verify"), order.join(" > "));
    assert.ok(seen("candidate:verify") < seen("candidate:db-switch"), order.join(" > "));
    assert.ok(seen("candidate:db-switch") < seen("activate-runtime"), order.join(" > "));
    assert.ok(seen("activate-runtime") < seen("install-skill"), order.join(" > "));
    assert.ok(seen("candidate:accept") < seen("candidate:open-writes"), order.join(" > "));
    assert.ok(order.indexOf("start-service") < seen("candidate:accept"), order.join(" > "));
    assert.notEqual(commandFileHash(ctx.paths.db), before.db);
    assert.notEqual(realpathSync(ctx.installPaths.currentLink), before.current);
  });
});

test("a negative inspection writes no database, runtime pointer or Skill state", async () => {
  await withInstall(async ctx => {
    const before = { db: commandFileHash(ctx.paths.db),
      current: realpathSync(ctx.installPaths.currentLink) };
    ctx.adapters.stopService = async () => ({ ok: false, active: false });
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.status, "failed");
    assert.equal(commandFileHash(ctx.paths.db), before.db);
    assert.equal(realpathSync(ctx.installPaths.currentLink), before.current);
    assert.equal(ctx.events.includes("skill"), false);
    assert.equal(existsSync(join(ctx.installedJob, "snapshot.json")), false);
  });
});

test("completed inspection is idempotent after normal writes change the database hash", async () => {
  await withInstall(async ctx => {
    assert.equal((await ctx.runInstallUpgrade(ctx.args)).status, "ready");
    const before = commandFileHash(ctx.paths.db);
    const db = createDatabase(ctx.paths.db);
    try { db.prepare("UPDATE emails SET subject=? WHERE id=1").run("post-upgrade synthetic value"); }
    finally { db.close(); }
    const changed = commandFileHash(ctx.paths.db);
    assert.notEqual(changed, before);
    ctx.events.length = 0;
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.status, "ready");
    assert.equal(result.no_op, true);
    assert.deepEqual(ctx.events, []);
    assert.equal(commandFileHash(ctx.paths.db), changed);
  });
});

test("a stopped command without confirmed inactive service cannot start a backup or switch any asset", async () => {
  await withInstall(async ctx => {
    const before = commandFileHash(ctx.paths.db);
    ctx.adapters.inspectService = async () => ({ active: true, registered: true, enabled: true });
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.status, "failed");
    assert.equal(result.code, "UPGRADE_WRITER_ACTIVE");
    assert.equal(commandFileHash(ctx.paths.db), before);
    assert.equal(existsSync(join(ctx.installedJob, "snapshot.json")), false);
    assert.equal(read(join(ctx.installPaths.currentLink, "package.json")).version, currentSourceVersion);
    assert.equal(ctx.events.includes("skill"), false);
  });
});

test("an independent SQLite writer refuses preparation before any snapshot is captured", async () => {
  await withInstall(async ctx => {
    const before = commandFileHash(ctx.paths.db);
    const writer = createDatabase(ctx.paths.db);
    try {
      writer.exec("BEGIN IMMEDIATE");
      const result = await ctx.runInstallUpgrade(ctx.args);
      assert.equal(result.code, "UPGRADE_WRITER_ACTIVE");
      assert.equal(commandFileHash(ctx.paths.db), before);
      assert.equal(existsSync(join(ctx.installedJob, "snapshot.json")), false);
    } finally { writer.exec("ROLLBACK"); writer.close(); }
  });
});

test("read-only service health failure keeps the target pair closed and never opens writes", async () => {
  await withInstall(async ctx => {
    ctx.adapters.startService = async () => ({ ok: false, active: false, healthy: false });
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.status, "failed");
    assert.equal(result.phase, "recovery_required");
    assert.equal(realpathSync(ctx.installPaths.currentLink), realpathSync(ctx.versionDir));
    assert.ok(existsSync(ctx.paths.maintenance_marker));
    assert.equal(read(ctx.paths.activation_marker).status, "activated_readonly");
    assert.equal(existsSync(join(ctx.installedJob, "write-intent.json")), false);
    assert.equal(existsSync(join(ctx.installedJob, "completion.json")), false);
  });
});

test("normal service failure after write intent preserves active data and refuses independent runtime rollback", async () => {
  await withInstall(async ctx => {
    const revisionId = "kr_after_write_intent";
    const deliveryId = "dl_after_write_intent";
    let retainedRevision;
    let retainedAttempt;
    const start = ctx.adapters.startService;
    ctx.adapters.startService = async args => {
      if (args.readonly) return start(args);
      const db = createDatabase(ctx.paths.db);
      try {
        assert.equal(readUpgradeJournal({ home: ctx.paths.home, jobRoot: ctx.installedJob }).writeIntent.valid, true);
        const prior = db.prepare("SELECT * FROM knowledge_revisions ORDER BY entry_id,revision_no DESC LIMIT 1").get();
        const revision = { ...prior, revision_id: revisionId, parent_revision_id: prior.revision_id,
          revision_no: prior.revision_no + 1, action: "revise", title: "new post-intent knowledge",
          created_at: "2026-10-05T12:00:00.000Z" };
        const attempt = { ...db.prepare("SELECT * FROM mail_delivery_attempts WHERE stage='unknown' LIMIT 1").get(),
          delivery_id: deliveryId, request_id: "req_after_write_intent",
          created_at: "2026-10-05T12:00:00.000Z", updated_at: "2026-10-05T12:00:00.000Z" };
        assert.ok(attempt.draft_id, "a real existing approval/unknown chain is required");
        db.transaction(() => {
          for (const [table, row] of [["knowledge_revisions", revision], ["mail_delivery_attempts", attempt]]) {
            const keys = Object.keys(row);
            db.prepare(`INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`)
              .run(...keys.map(key => row[key]));
          }
          db.prepare("UPDATE knowledge_entries SET current_revision_id=?,version=version+1 WHERE entry_id=?")
            .run(revisionId, prior.entry_id);
          db.prepare("UPDATE emails SET subject=? WHERE id=1").run("written after durable intent");
        })();
        retainedRevision = db.prepare("SELECT * FROM knowledge_revisions WHERE revision_id=?").get(revisionId);
        retainedAttempt = db.prepare("SELECT * FROM mail_delivery_attempts WHERE delivery_id=?").get(deliveryId);
      }
      finally { db.close(); }
      return { ok: false, active: false, healthy: false };
    };
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.ok(retainedRevision, "the post-intent revision must actually have been committed");
    assert.ok(retainedAttempt, "the post-intent unknown attempt must actually have been committed");
    assert.equal(result.status, "failed");
    assert.equal(result.phase, "recovery_required");
    assert.equal(result.rollback_allowed, false);
    assert.equal(read(ctx.paths.activation_marker).status, "writes_enabled");
    assert.equal(readUpgradeJournal({ home: ctx.paths.home, jobRoot: ctx.installedJob }).writeIntent.valid, true);
    const changed = commandFileHash(ctx.paths.db);
    const repeated = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(repeated.code, "UPGRADE_RECOVERY_REQUIRED");
    assert.equal(commandFileHash(ctx.paths.db), changed);
    assert.equal(realpathSync(ctx.installPaths.currentLink), realpathSync(ctx.versionDir));
    const db = createDatabase(ctx.paths.db, { readonly: true });
    try {
      assert.deepEqual(db.prepare("SELECT * FROM knowledge_revisions WHERE revision_id=?").get(revisionId), retainedRevision);
      assert.deepEqual(db.prepare("SELECT * FROM mail_delivery_attempts WHERE delivery_id=?").get(deliveryId), retainedAttempt);
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM mail_delivery_attempts WHERE request_id=?")
        .get("req_after_write_intent").count, 1, "recovery must not repeat an unknown delivery");
      assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
    } finally { db.close(); }
  });
});

test("fresh installs use the same coordinator without an old runtime or database", async () => {
  await withInstall(async ctx => {
    assert.equal(existsSync(ctx.paths.db), false);
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.status, "ready", JSON.stringify(result));
    assert.equal(result.route, "fresh");
    assert.equal(existsSync(ctx.paths.db), true);
    assert.equal(read(ctx.paths.activation_marker).status, "writes_enabled");
  }, { fresh: true });
});

function engineOptions(ctx, overrides = {}) {
  const version = ctx.build.target_version;
  return { version, paths: ctx.installPaths, packagePath: join(dirname(ctx.appRoot), "synthetic-candidate.tgz"),
    releaseManifest: { schema_version: 2, cli_version: version, build: ctx.buildSummary },
    upgradePreflightImpl: async () => { ctx.events.push("source"); return ctx.args.inspection; },
    preparePolicyImpl: async () => ({ status: "ready" }),
    installRuntimeImpl: async () => {
      ctx.events.push("stage");
      return { versionDir: ctx.versionDir, entryPath: join(ctx.runtimeRoot, "bin", "zy-mail.js"),
        commit: () => ctx.events.push("commit"), rollback: () => ctx.events.push("rollback-runtime") };
    },
    ensureBrowserImpl: async () => ({ status: "ready" }),
    onboardStatusImpl: async () => ({ status: "ready" }),
    migrationPreflightImpl: () => assert.fail("schema 2 installation must not run the old V1 repair"),
    writeWrapperImpl: () => ctx.events.push("wrapper"),
    stopServiceImpl: ctx.adapters.stopService, inspectServiceImpl: ctx.adapters.inspectService,
    installServiceImpl: ctx.adapters.startService, activateVersionImpl: ctx.adapters.activateRuntime,
    installSkillImpl: ctx.adapters.installSkill,
    ...overrides };
}

test("the shared install engine uses candidate coordination and never the old active-database repair", async () => {
  await withInstall(async ctx => {
    const result = await ctx.runInstall(engineOptions(ctx));
    assert.equal(result.status, "ready", JSON.stringify(result));
    assert.equal(result.migration.phase, "completed");
    assert.equal(result.migration.state.status, "current");
    assert.ok(ctx.events.indexOf("source") < ctx.events.indexOf("stage"));
    assert.ok(ctx.events.indexOf("stop") < ctx.events.indexOf("runtime"));
    assert.equal(ctx.events.includes("rollback-runtime"), false);
  });
});

test("browser or onboarding handoff keeps the source pair intact until prerequisites are ready", async () => {
  await withInstall(async ctx => {
    const before = commandFileHash(ctx.paths.db);
    const current = realpathSync(ctx.installPaths.currentLink);
    const result = await ctx.runInstall(engineOptions(ctx, {
      onboardStatusImpl: async () => ({ status: "needs_user_action", phase: "configuration", next_actions: [] }),
    }));
    assert.equal(result.status, "needs_user_action");
    assert.equal(result.installation.status, "staged");
    assert.equal(commandFileHash(ctx.paths.db), before);
    assert.equal(realpathSync(ctx.installPaths.currentLink), current);
    assert.equal(ctx.events.includes("runtime"), false);
    assert.equal(ctx.events.includes("skill"), false);
    assert.equal(existsSync(ctx.paths.maintenance_marker), false);
  });
});

test("a fresh install with unready onboarding still publishes its runtime for first use", async () => {
  await withInstall(async ctx => {
    // Fresh machines have no live database or runtime to protect: the
    // handoff activates the staged runtime (symlink, wrapper, Skill) so the
    // user gets a working CLI to complete onboarding with. Upgrade routes
    // keep the staged runtime unpublished until the candidate switches DB.
    const fresh = { ...ctx.args.inspection.source, version: null, route: "fresh" };
    const inspection = { ...ctx.args.inspection, source: fresh };
    const result = await ctx.runInstall(engineOptions(ctx, {
      upgradePreflightImpl: async () => { ctx.events.push("source"); return inspection; },
      onboardStatusImpl: async () => ({ status: "needs_user_action", phase: "configuration", next_actions: [] }),
    }));
    assert.equal(result.status, "needs_user_action");
    assert.equal(result.phase, "configuration");
    assert.equal(result.installation.status, "installed");
    assert.equal(result.migration.route, "fresh");
    assert.ok(ctx.events.includes("wrapper"), "the fresh handoff writes the CLI wrapper");
    assert.equal(realpathSync(ctx.installPaths.currentLink), realpathSync(ctx.versionDir));
  }, { fresh: true });
});

test("engine failure after database switching retains runtime and Skill recovery copies", async () => {
  await withInstall(async ctx => {
    const result = await ctx.runInstall(engineOptions(ctx, {
      installServiceImpl: async () => ({ ok: false, registered: true, active: false, healthy: false }),
      rollbackSkillImpl: () => assert.fail("independent Skill rollback is unsafe"),
    }));
    assert.equal(result.status, "failed");
    assert.equal(result.phase, "recovery_required");
    assert.equal(result.installation.status, "recovery_required");
    assert.equal(ctx.events.includes("rollback-runtime"), false);
    assert.equal(realpathSync(ctx.installPaths.currentLink), realpathSync(ctx.versionDir));
    assert.equal(read(ctx.paths.activation_marker).status, "activated_readonly");
  });
});

test("the same interrupted job is retained for resume when target and package identity are unchanged", async () => {
  await withInstall(async ctx => {
    ctx.adapters.startService = async () => ({ ok: false, active: false, healthy: false });
    assert.equal((await ctx.runInstallUpgrade(ctx.args)).status, "failed");
    const retained = inspectInstallUpgradeJobs({ paths: ctx.installPaths, build: ctx.build });
    assert.equal(retained?.resume, true);
    assert.equal(retained.job_root, ctx.installedJob);
    assert.equal(JSON.stringify(retained.input.from), JSON.stringify(ctx.args.inspection.source));
  });
});

test("a different target package hash for the same version refuses the retained job", async () => {
  await withInstall(async ctx => {
    ctx.adapters.startService = async () => ({ ok: false, active: false, healthy: false });
    assert.equal((await ctx.runInstallUpgrade(ctx.args)).status, "failed");
    const other = { ...ctx.build, package_sha256: `sha256:${"e".repeat(64)}` };
    assert.throws(() => inspectInstallUpgradeJobs({ paths: ctx.installPaths, build: other }),
      error => error.code === "UPGRADE_RECOVERY_REQUIRED");
  });
});

test("another installer cannot create a new job while a retained interrupted job owns the application", async () => {
  await withInstall(async ctx => {
    // A failed read-only health check is after cutover and needs paired recovery.
    ctx.adapters.startService = async () => ({ ok: false, active: false, healthy: false });
    assert.equal((await ctx.runInstallUpgrade(ctx.args)).status, "failed");
    const before = commandFileHash(ctx.paths.db);
    ctx.events.length = 0;
    const result = await ctx.runInstallUpgrade({ ...ctx.args, jobId: "up_competing" });
    assert.equal(result.code, "UPGRADE_RECOVERY_REQUIRED");
    assert.equal(existsSync(join(ctx.paths.home, "data", "upgrade", "jobs", "up_competing")), false);
    assert.deepEqual(ctx.events, []);
    assert.equal(commandFileHash(ctx.paths.db), before);
  });
});

function sourceService(ctx) {
  let active = true;
  const state = () => ({ ok: true, active, registered: true, enabled: true, healthy: active });
  ctx.adapters.inspectService = async () => state();
  ctx.adapters.stopService = async () => { active = false; return state(); };
  ctx.adapters.startService = async ({ recovery }) => {
    assert.equal(recovery, true);
    assert.equal(read(join(ctx.installPaths.currentLink, "package.json")).version, currentSourceVersion);
    assert.equal(existsSync(ctx.paths.maintenance_marker), false);
    active = true;
    return state();
  };
  return state;
}

test("a maintenance lock failure restores the active source service and retires the job without touching the unknown lock", async () => {
  await withInstall(async ctx => {
    const state = sourceService(ctx);
    const before = commandFileHash(ctx.paths.db);
    const lock = join(ctx.paths.home, "data", "migration-maintenance.lock");
    const unknownOwner = "unknown owner: retain for inspection\n";
    writeFileSync(lock, unknownOwner);
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.status, "failed");
    assert.equal(result.code, "UPGRADE_LOCKED");
    assert.equal(result.phase, "restored");
    assert.equal(result.recovery.ok, true);
    assert.equal(result.rollback_allowed, true);
    assert.equal(state().active, true);
    assert.equal(readFileSync(lock, "utf8"), unknownOwner);
    assert.equal(commandFileHash(ctx.paths.db), before);
    assert.equal(existsSync(join(ctx.installedJob, "snapshot.json")), false);
    assert.equal(existsSync(ctx.paths.maintenance_marker), false);
    assert.equal(read(join(ctx.installedJob, "aborted.json")).phase, "restored");
    assert.equal(inspectInstallUpgradeJobs({ paths: ctx.installPaths, build: ctx.build }), null);
  });
});

test("a reported stop failure after the service actually stopped restarts the original service", async () => {
  await withInstall(async ctx => {
    const state = sourceService(ctx);
    const stop = ctx.adapters.stopService;
    ctx.adapters.stopService = async args => { await stop(args); return { ok: false, active: false }; };
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.code, "UPGRADE_WRITER_ACTIVE");
    assert.equal(result.phase, "restored");
    assert.equal(state().active, true);
    assert.equal(existsSync(ctx.paths.activation_marker), false);
    assert.equal(existsSync(ctx.paths.maintenance_marker), false);
  });
});

test("failure after real candidate preparation restores the source service and retains the candidate and backup", async () => {
  await withInstall(async ctx => {
    const state = sourceService(ctx);
    const before = commandFileHash(ctx.paths.db);
    ctx.adapters.runCandidatePhase = async args => {
      await runInstalledCandidatePhase(args);
      throw Object.assign(new Error("synthetic failure after candidate preparation"), { code: "ENOSPC" });
    };
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.phase, "restored", JSON.stringify(result));
    assert.equal(state().active, true);
    assert.equal(commandFileHash(ctx.paths.db), before);
    assert.ok(existsSync(join(ctx.installedJob, "candidate.db")));
    const snapshot = read(join(ctx.installedJob, "snapshot.json"));
    assert.ok(existsSync(snapshot.backup.database_path));
    assert.equal(readUpgradeJournal({ home: ctx.paths.home, jobRoot: ctx.installedJob }).journal.phase, "verified");
    assert.equal(existsSync(ctx.paths.activation_marker), false);
    assert.equal(existsSync(ctx.paths.maintenance_marker), false);
    assert.equal(existsSync(join(ctx.installedJob, "write-intent.json")), false);
  });
});

test("source service recovery after a writer probe failure removes only its own gate", async () => {
  await withInstall(async ctx => {
    const state = sourceService(ctx);
    const writer = createDatabase(ctx.paths.db);
    try {
      writer.exec("BEGIN IMMEDIATE");
      const result = await ctx.runInstallUpgrade(ctx.args);
      assert.equal(result.code, "UPGRADE_WRITER_ACTIVE");
      assert.equal(result.phase, "restored");
      assert.equal(state().active, true);
      assert.equal(existsSync(ctx.paths.maintenance_marker), false);
      assert.equal(existsSync(ctx.paths.activation_marker), false);
    } finally { writer.exec("ROLLBACK"); writer.close(); }
  });
});

test("an originally inactive service remains inactive when a preparation failure is safely restored", async () => {
  await withInstall(async ctx => {
    const writer = createDatabase(ctx.paths.db);
    try {
      writer.exec("BEGIN IMMEDIATE");
      ctx.adapters.startService = async () => assert.fail("must not start an originally inactive service");
      const result = await ctx.runInstallUpgrade(ctx.args);
      assert.equal(result.phase, "restored");
      assert.equal(result.recovery.service.active, false);
      assert.equal(existsSync(ctx.paths.maintenance_marker), false);
    } finally { writer.exec("ROLLBACK"); writer.close(); }
  });
});

test("source restart failure retains the gate and reports recovery required instead of a successful rollback", async () => {
  await withInstall(async ctx => {
    const state = sourceService(ctx);
    const writer = createDatabase(ctx.paths.db);
    try {
      writer.exec("BEGIN IMMEDIATE");
      ctx.adapters.startService = async () => ({ ok: false, active: false, healthy: false });
      const result = await ctx.runInstallUpgrade(ctx.args);
      assert.equal(result.phase, "recovery_required");
      assert.equal(result.rollback_allowed, false);
      assert.equal(state().active, false);
      assert.ok(existsSync(ctx.paths.maintenance_marker));
      assert.equal(existsSync(join(ctx.installedJob, "aborted.json")), false);
      assert.equal(read(join(ctx.installPaths.currentLink, "package.json")).version, currentSourceVersion);
    } finally { writer.exec("ROLLBACK"); writer.close(); }
  });
});

test("an unexpected original runtime pointer change refuses source recovery", async () => {
  await withInstall(async ctx => {
    sourceService(ctx);
    const stop = ctx.adapters.stopService;
    ctx.adapters.stopService = async args => {
      await stop(args);
      symlinkSync(ctx.versionDir, ctx.installPaths.previousLink, "junction");
      return { ok: false, active: false };
    };
    ctx.adapters.startService = async () => assert.fail("must not start an unverified pair");
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.phase, "recovery_required");
    assert.equal(result.rollback_allowed, false);
    assert.equal(existsSync(join(ctx.installedJob, "aborted.json")), false);
    assert.equal(realpathSync(ctx.installPaths.previousLink), realpathSync(ctx.versionDir));
  });
});

test("a concurrent configuration edit refuses recovery and preserves the edited file behind the gate", async () => {
  await withInstall(async ctx => {
    sourceService(ctx);
    const changed = '[credentials]\nmethod="env"\n# synthetic concurrent edit\n';
    ctx.adapters.runCandidatePhase = async () => {
      writeFileSync(ctx.paths.config, changed);
      throw new Error("synthetic candidate failure");
    };
    ctx.adapters.startService = async () => assert.fail("must not start an unverified source");
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.phase, "recovery_required");
    assert.equal(result.rollback_allowed, false);
    assert.equal(readFileSync(ctx.paths.config, "utf8"), changed);
    assert.ok(existsSync(ctx.paths.maintenance_marker));
    assert.equal(existsSync(join(ctx.installedJob, "aborted.json")), false);
  });
});

test("an unexpected gate owner cannot be removed or archived by source service recovery", async () => {
  await withInstall(async ctx => {
    sourceService(ctx);
    let changed;
    ctx.adapters.runCandidatePhase = async () => {
      changed = { ...read(ctx.paths.maintenance_marker), job_id: "up_unrelated" };
      writeFileSync(ctx.paths.maintenance_marker, JSON.stringify(changed));
      throw new Error("synthetic concurrent gate takeover");
    };
    ctx.adapters.startService = async () => assert.fail("unknown gate must remain closed");
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.phase, "recovery_required");
    assert.equal(result.rollback_allowed, false);
    assert.deepEqual(read(ctx.paths.maintenance_marker), changed);
    assert.equal(existsSync(join(ctx.installedJob, "aborted.json")), false);
  });
});

test("a restored job permits a new read-only package preflight without replacing any runtime", async () => {
  await withInstall(async ctx => {
    const stop = ctx.adapters.stopService;
    ctx.adapters.stopService = async args => { await stop(args); return { ok: false, active: false }; };
    assert.equal((await ctx.runInstallUpgrade(ctx.args)).phase, "restored");
    const { releaseManifest, packagePath } = engineOptions(ctx);
    const before = commandFileHash(ctx.paths.db);
    const result = await inspectInstallUpgrade({ paths: ctx.installPaths, version: ctx.build.target_version,
      releaseManifest, packagePath, policy: ctx.policy, catalog: ctx.catalog });
    assert.equal(result.status, "ready");
    assert.equal(result.source.route, "v2-forward");
    assert.equal(result.capability, "direct");
    assert.equal(result.completed_job, null);
    assert.equal(commandFileHash(ctx.paths.db), before);
    assert.equal(existsSync(ctx.paths.maintenance_marker), false);
  });
});

test("a forged or corrupt abort receipt cannot retire an interrupted job", async () => {
  await withInstall(async ctx => {
    const stop = ctx.adapters.stopService;
    ctx.adapters.stopService = async args => { await stop(args); return { ok: false, active: false }; };
    assert.equal((await ctx.runInstallUpgrade(ctx.args)).phase, "restored");
    const path = join(ctx.installedJob, "aborted.json");
    const { record_hash, ...body } = read(path);
    body.journal_checksum = "sha256:" + "0".repeat(64);
    writeFileSync(path, JSON.stringify({ ...body, record_hash: hashSourceValue(body) }));
    assert.throws(() => inspectInstallUpgradeJobs({ paths: ctx.installPaths, build: ctx.build }),
      error => error.code === "UPGRADE_RECOVERY_REQUIRED");
    writeFileSync(path, "{partial");
    assert.throws(() => inspectInstallUpgradeJobs({ paths: ctx.installPaths, build: ctx.build }),
      error => error.code === "UPGRADE_RECOVERY_REQUIRED");
  });
});

test("an unexpected runtime pointer change after DB switching refuses activation and leaves both gates closed", async () => {
  await withInstall(async ctx => {
    ctx.adapters.prepareRuntime = async () => {
      symlinkSync(ctx.versionDir, ctx.installPaths.previousLink, "junction");
    };
    const result = await ctx.runInstallUpgrade(ctx.args);
    assert.equal(result.code, "UPGRADE_JOB_CONFLICT");
    assert.equal(ctx.events.includes("runtime"), false);
    assert.equal(ctx.events.includes("skill"), false);
    assert.equal(read(ctx.paths.activation_marker).status, "activated_readonly");
    assert.ok(existsSync(ctx.paths.maintenance_marker));
  });
});

test("a rehashed completed journal with an unbound active path is refused without touching data", async () => {
  await withInstall(async ctx => {
    assert.equal((await ctx.runInstallUpgrade(ctx.args)).status, "ready");
    const path = join(ctx.installedJob, "journal.json");
    const { checksum, ...body } = read(path);
    body.input.paths.db = join(ctx.paths.home, "data", "unexpected.db");
    body.input_hash = hashSourceValue(body.input);
    writeFileSync(path, JSON.stringify({ ...body, checksum: hashSourceValue(body) }));
    const intentPath = join(ctx.installedJob, "write-intent.json");
    const { checksum: intentChecksum, ...intent } = read(intentPath);
    intent.input_hash = body.input_hash;
    writeFileSync(intentPath, JSON.stringify({ ...intent, checksum: hashSourceValue(intent) }));
    assert.equal(readUpgradeJournal({ home: ctx.paths.home, jobRoot: ctx.installedJob }).writeIntent.valid, true);
    const changed = commandFileHash(ctx.paths.db);
    assert.equal((await ctx.runInstallUpgrade(ctx.args)).code, "UPGRADE_RECOVERY_REQUIRED");
    assert.equal(existsSync(body.input.paths.db), false);
    assert.equal(commandFileHash(ctx.paths.db), changed);
  });
});
