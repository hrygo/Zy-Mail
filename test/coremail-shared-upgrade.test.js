import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const home = realpathSync(mkdtempSync(join(tmpdir(), "coremail-shared-upgrade-")));
process.env.ZYMAIL_HOME = join(home, "unused");
after(() => rmSync(home, { recursive: true, force: true }));
const { createSharedService } = await import("../src/managed/shared-service.js");
const { hasLegacyManagedData } = await import("../src/managed/shared-legacy.js");
const { processGone } = await import("../src/managed/local-store.js");

test("an upgrade blocks Forge holds through writer exit and a durable recovery gate", async t => {
  const dataHome = join(home, "coremail");
  mkdirSync(dataHome, { mode: 0o700 });
  const installation = { dataHome, storeId: randomUUID(), runtimeId: "a".repeat(64) };
  let oldGone = false;
  const service = createSharedService({ installation, isProcessGone: pid => pid === 9000 && oldGone });
  const peer = createSharedService({ installation });
  const fixtureOwner = { host_installation_id: "fixture", profile_id: "web", session_id: "first", generation: 1 };
  const hold = { owner: fixtureOwner, request_id: "before-upgrade", kind: "connection", timeout_ms: 1000, lease_ms: 30_000 };
  const original = service.enterRuntime({ mode: "standalone", pid: 9000 });
  t.after(() => original.exit());
  original.ready();
  assert.equal((await service.acquireService(hold)).instance_id, original.instanceId);

  const drain = service.beginUpgradeDrain();
  t.after(() => drain.release());
  let drained = false;
  const stopped = drain.drain().then(() => { drained = true; });
  assert.equal(original.shouldStop(), true);
  assert.equal(peer.readServiceStatus().state, "maintenance");
  assert.deepEqual(await service.releaseService(hold), { stop_state: "still_in_use", revoked: true });
  await assert.rejects(peer.acquireService({ ...hold, request_id: "during-upgrade" }), { code: "MANAGED_MAINTENANCE" });
  original.exit();
  await delay(45);
  assert.equal(drained, false);
  oldGone = true;
  await stopped;

  const stateDir = join(dataHome, "data", "upgrade");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const marker = join(stateDir, "maintenance.json");
  writeFileSync(marker, "retained job", { mode: 0o600 });
  const newRuntime = createSharedService({ installation: { ...installation, runtimeId: "b".repeat(64) } });
  let readonly;
  await newRuntime.withNativeStart(() => {
    readonly = newRuntime.enterRuntime({ mode: "standalone" });
    readonly.ready();
  });
  assert.equal(newRuntime.readServiceStatus().state, "maintenance");
  await assert.rejects(peer.acquireService({ ...hold, request_id: "during-verification" }), { code: "MANAGED_MAINTENANCE" });
  readonly.exit();
  drain.release();
  const restartedCoordinator = createSharedService({ installation });
  assert.equal(restartedCoordinator.readServiceStatus().state, "maintenance");
  await assert.rejects(restartedCoordinator.acquireService({ ...hold, request_id: "after-crash" }), { code: "MANAGED_MAINTENANCE" });
  rmSync(marker);
  assert.equal(restartedCoordinator.readServiceStatus().state, "stopping");
});

test("the first shared runtime can start under the standard installer's upgrade gate", async t => {
  const userHome = mkdtempSync(join(home, "installer-home-"));
  const localAppData = join(userHome, "LocalAppData");
  mkdirSync(localAppData, { mode: 0o700 });
  const env = { HOME: userHome, USERPROFILE: userHome, LOCALAPPDATA: localAppData };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const { resolvePlatformPaths } = await import("../src/platform/paths.js");
  const { inspectInstallation, withStandardInstallation } = await import("../src/install/shared-installation.js");
  const { beginSharedUpgradeDrain, withSharedNativeStart } = await import("../src/install/shared-service-handoff.js");
  const { activateVersion, writeVerifiedRuntimeIdentity } = await import("../src/install/runtime.js");
  const paths = resolvePlatformPaths({ home: userHome, localAppData });

  await withStandardInstallation({ paths }, async location => {
    const markerDir = join(location.data_home, "data", "upgrade");
    mkdirSync(markerDir, { recursive: true, mode: 0o700 });
    const drain = beginSharedUpgradeDrain(paths);
    try {
      await drain?.drain();
      writeFileSync(join(markerDir, "maintenance.json"), "{}");
      const version = "1.22.3";
      const versionDir = join(paths.versionsDir, version);
      const app = join(versionDir, "node_modules", "zymail");
      mkdirSync(join(app, "bin"), { recursive: true, mode: 0o700 });
      mkdirSync(join(app, "contracts"), { mode: 0o700 });
      writeFileSync(join(app, "bin", "zy-mail.js"), "");
      writeFileSync(join(app, "package.json"), JSON.stringify({ name: "zymail", version }));
      writeFileSync(join(app, "contracts", "coremail-managed-request-v2.schema.json"), "{}");
      writeVerifiedRuntimeIdentity({ versionDir, version, packageSha256: "sha256:" + "a".repeat(64), buildId: "sha256:" + "b".repeat(32) });
      assert.equal((await activateVersion({ paths, versionDir })).ok, true);
      const active = inspectInstallation();
      assert.equal(active.state, "matched");
      assert.equal(active.location.store_id, location.store_id);
      const service = createSharedService({ installation: {
        dataHome: location.data_home, storeId: location.store_id, runtimeId: active.active_install.install_id,
      } });
      assert.throws(() => service.enterRuntime({ mode: "standalone" }), { code: "MANAGED_MAINTENANCE" });
      await withSharedNativeStart(paths, () => {
        const runtime = service.enterRuntime({ mode: "standalone" });
        try {
          runtime.ready();
          assert.equal(service.readServiceStatus().state, "maintenance");
        } finally { runtime.exit(); }
      });
    } finally { drain?.release(); }
  });
});

test("legacy preparation is reusable while a second business directory requires review", () => {
  const dsh = join(home, "dsh");
  const legacy = join(dsh, "coremail-managed-v1");
  const oldHome = join(legacy, "data", "b".repeat(64));
  mkdirSync(join(legacy, "versions"), { recursive: true, mode: 0o700 });
  writeFileSync(join(legacy, "release-receipt.json"), "synthetic release receipt");
  assert.equal(hasLegacyManagedData(dsh), false);
  mkdirSync(oldHome, { recursive: true, mode: 0o700 });
  assert.equal(hasLegacyManagedData(dsh), false);
  mkdirSync(join(oldHome, "data"), { mode: 0o700 });
  const original = join(oldHome, "data", "mail.db");
  const bytes = Buffer.from("original synthetic state");
  writeFileSync(original, bytes, { mode: 0o600 });
  assert.equal(hasLegacyManagedData(dsh, join(home, "coremail")), true);
  assert.equal(hasLegacyManagedData(dsh, oldHome), false);
  assert.deepEqual(readFileSync(original), bytes);
});

test("the write drain waits for tracked background child processes to exit", async t => {
  const { createJobManager } = await import("../src/webui/routes/jobs.js");
  const { createSearchIndexScheduler } = await import("../src/webui/services/search-index-scheduler.js");
  const { spawnContactsSync } = await import("../src/webui/services/sync-scheduler.js");
  const children = [];
  const startSynthetic = (_node, _arguments, options) => {
    const child = spawn(process.execPath, ["--eval", "setInterval(() => {}, 1000)"], {
      ...options, stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    return child;
  };
  t.after(() => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  });

  const jobs = createJobManager({ spawnProcess: startSynthetic });
  assert.equal(jobs.start("fetch", { trigger: "schedule" }).status, "running");
  const index = createSearchIndexScheduler({ dbPath: join(home, "index-test.db"),
    getStatus: () => ({ status: "missing", ready: false }), spawnProcess: startSynthetic });
  index.start();
  await index.tickNow();
  const contacts = new AbortController();
  const contactJob = spawnContactsSync({ spawnProcess: startSynthetic, signal: contacts.signal });
  assert.equal(children.length, 3);
  assert.ok(children.every(child => !processGone(child.pid)));

  contacts.abort();
  await Promise.all([jobs.stop(), index.stop(), contactJob]);
  assert.equal(jobs.current()?.status, "interrupted");
  assert.ok(children.every(child => processGone(child.pid)));
});
