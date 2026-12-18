import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";

import {
  COLLECTOR_REL,
  PREPARE_USER_REL,
  REPO_ROOT,
  SEED_SOURCE_REL,
  createRepoSourceArchive,
  generateEphemeralTlsCert,
  readAcceptancePlan,
  removeWindowsClone,
  resolveSourceLauncher,
  selectSnapshotId,
  startHostFixtureServer,
} from "../.agents/skills/zymail-megacube-release/harness/shared.mjs";
import { probeMigrationFixture, readWebUiHealth } from "../.agents/skills/zymail-megacube-release/harness/seed-source.mjs";
import { latestUpgradeBaseline } from "../.agents/skills/zymail-megacube-release/scripts/candidate-acceptance.mjs";
import { installDefaultPolicyDocuments, loadRecipientPolicy } from "../src/policy/package.js";
import { defaultProductProfileDocument, loadProductProfile } from "../src/product-profile.js";
import { createUpdateRegistry } from "../src/update/registry.js";

const run = promisify(execFile);
const isolatedEnv = (dir) => ({
  ...process.env, HOME: dir, USERPROFILE: dir, ZYMAIL_HOME: dir, XDG_DATA_HOME: join(dir, "xdg"),
});

test("first-run continuation keeps the installed default policy valid while pointing the profile at the fixture", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zymail-harness-first-run-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const policyRoot = join(dir, "policies");
  const policyPath = join(policyRoot, "recipient-policy.json");
  const profilePath = join(policyRoot, "product-profile.json");
  const origin = "https://127.0.0.1:18443";
  const installed = await installDefaultPolicyDocuments({
    policyRoot,
    policy: { kind: "zymail-recipient-policy", schema_version: 1, policy_version: "0.0.0", protected_recipients: [] },
    profile: defaultProductProfileDocument(),
  });
  await installed.commit();
  const originalPolicy = await readFile(policyPath);
  const originalVersion = loadRecipientPolicy({ policyPath, required: true }).policy_version;

  execFileSync(process.execPath, [join(REPO_ROOT, PREPARE_USER_REL), "--origin", origin, "--port", "28643"], {
    cwd: dir,
    env: isolatedEnv(dir),
  });

  assert.equal(loadRecipientPolicy({ policyPath, required: true }).policy_version, originalVersion);
  assert.deepEqual(await readFile(policyPath), originalPolicy);
  assert.equal(loadProductProfile({ profilePath, required: true }).coremailApiBase, `${origin}/coremail`);
});

test("a deployed browser setup handoff can recover its actual WebUI port without changing the fixture", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zymail-harness-deployed-port-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "data"));
  await writeFile(join(dir, "data", "mailbox-auth.json"), '{"schema_version":1,"mode":"browser"}', { mode: 0o600 });
  const configPath = join(dir, "config.toml");
  const config = "[webui]\nport = 29932\n";
  await writeFile(configPath, config);
  const argv = [join(REPO_ROOT, PREPARE_USER_REL), "--read-deployed-port"];
  const options = { env: isolatedEnv(dir), encoding: "utf8" };
  assert.equal(execFileSync(process.execPath, argv, options), "29932");
  assert.equal(await readFile(configPath, "utf8"), config);
  await writeFile(configPath, config + '[user]\nemail = "candidate@example.invalid"\n');
  const rejected = spawnSync(process.execPath, argv, options);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /still needs its first user identity/);
});

test("fixture serves scoped release metadata and exact files to the launcher client over TLS", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zymail-harness-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const devFile = join(dir, "dev");
  const verDir = join(dir, "1.19.9");
  await mkdtemp(join(dir, "pad-"));
  await mkdir(verDir, { recursive: true });
  await writeFile(devFile, "1.19.9\n");
  await writeFile(join(verDir, "zymail-1.19.9.tgz"), "tarball-bytes");
  const indexArchive = gzipSync("signed-index-bytes");
  await writeFile(join(verDir, "zymail-release-index-1.19.9.tgz"), indexArchive);
  const { certPath, keyPath } = generateEphemeralTlsCert({ commonName: "127.0.0.1", sanIp: "127.0.0.1", outDir: dir });

  const server = await startHostFixtureServer({
    host: "127.0.0.1",
    port: 0,
    certPath,
    keyPath,
    devFile,
    versionDirs: [["1.19.9", verDir]],
    inputFiles: [["staged.json", devFile]],
  });
  t.after(() => server.stop());

  const { Agent } = await import("undici");
  const { readFile } = await import("node:fs/promises");
  const dispatcher = new Agent({ connect: { ca: await readFile(certPath) } });
  t.after(() => dispatcher.close());
  const health = await fetch(`${server.origin}/health`, { dispatcher });
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: "ok", dev: "1.19.9" });

  const pkg = await fetch(`${server.origin}/npm/zymail`, { dispatcher });
  assert.equal(pkg.status, 200);
  const pkgJson = await pkg.json();
  assert.equal(pkgJson["dist-tags"].dev, "1.19.9");

  const tgz = await fetch(`${server.origin}/npm/tarballs/zymail/1.19.9`, { dispatcher });
  assert.equal(tgz.status, 200);
  assert.equal(await tgz.text(), "tarball-bytes");
  const registry = createUpdateRegistry({ config: {
    registryUrl: `${server.origin}/npm/`, channel: "development", indexTag: "dev", caFile: certPath,
  } });
  const index = join(dir, "index.tgz");
  assert.equal(await registry.downloadIndex({ destination: index, maxBytes: 1024 }), "1.19.9");
  assert.deepEqual(await readFile(index), indexArchive);
  assert.equal(await (await fetch(`${server.origin}/inputs/staged.json`, { dispatcher })).text(), "1.19.9\n");
  assert.equal((await fetch(`${server.origin}/inputs/unknown.json`, { dispatcher })).status, 404);
  assert.equal((await fetch(`${server.origin}/npm/%ZZ`, { dispatcher })).status, 400);
});

test("latest upgrades use the captured public latest even when dev and the package window differ", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zymail-harness-online-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "staged.json");
  const stage = { status: "staged", channel: "development", tag: "dev", version: "1.25.0",
    minimum_source_version: "1.24.0", before: "1.24.1", after: "1.24.1", latest_before: "1.23.1" };
  await writeFile(path, JSON.stringify(stage));
  const args = { "staged-release": path, "launcher-build": "latest.json", "old-dir": dir };
  assert.throws(() => readAcceptancePlan({ ...args, "old-version": stage.before }), /current online release/);
  assert.equal(readAcceptancePlan({ ...args, "old-version": stage.latest_before }).runUpgrade, true);
  assert.deepEqual(latestUpgradeBaseline({ ...stage, latest_before: null }), {
    version: null, skipReason: "no_current_online_release",
  });
  assert.throws(() => latestUpgradeBaseline({ ...stage, latest_before: undefined }), { code: "MEGACUBE_ACCEPTANCE_SOURCE_BASELINE" });
});

test("latest source launchers require archived bytes and an independently expected digest", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zymail-harness-launcher-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const launcher = join(dir, "latest.sh");
  const old = join(dir, "archive.sh");
  await Promise.all([writeFile(launcher, "latest candidate"), writeFile(old, "archived source")]);
  const sha256 = createHash("sha256").update("archived source").digest("hex");
  const options = { launcher, "old-launcher": old, "old-launcher-sha256": sha256 };
  assert.equal(resolveSourceLauncher({ launcher }, "latest").path, launcher);
  assert.throws(() => resolveSourceLauncher({ ...options, "old-launcher-sha256": "f".repeat(64) }, "latest"), /SHA-256 mismatch/);
  assert.deepEqual(resolveSourceLauncher(options, "latest"), { path: old, sha256, indexTag: "latest" });
  assert.equal(resolveSourceLauncher({ ...options, "old-launcher-tag": "dev" }, "latest").indexTag, "dev");
  assert.equal(resolveSourceLauncher({ launcher }, "dev").path, launcher);
});

test("archived source seeding checks its digest and live readiness and snapshots an actual SQLite row",
  { skip: process.platform === "win32" }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "zymail-harness-source-ready-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const version = "1.21.2";
    const result = { schema_version: 1, exit_code: 0, status: "ready", code: "UPDATE_INSTALL_READY",
      data: { phase: "ready", completion: "ready", target_version: version } };
    const script = `printf '%s\\n' '${JSON.stringify(result)}'\n`;
    const launcher = join(dir, "archived.sh");
    const sha256 = createHash("sha256").update(script).digest("hex");
    await writeFile(launcher, script);
    await writeFile(join(dir, "config.toml"), '[user]\nemail = "candidate@example.invalid"\n');
    await mkdir(join(dir, "data"));
    const { DatabaseSync } = await import("node:sqlite");
    const database = new DatabaseSync(join(dir, "data", "mail.db"));
    t.after(() => database.close());
    database.exec("CREATE TABLE emails (message_id TEXT UNIQUE, subject TEXT NOT NULL, text_body TEXT); PRAGMA user_version = 2");
    let healthVersion = "1.0.0";
    const server = createServer((request, response) => {
      assert.equal(request.url, "/api/health");
      response.end(JSON.stringify({ status: "ok", version: healthVersion }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const port = server.address().port;
    const seed = (digest) => run(process.execPath, ["--no-warnings", join(REPO_ROOT, SEED_SOURCE_REL),
      "--launcher", launcher, "--sha256", digest, "--version", version, "--port", String(port), "--seed-migration"],
    { env: isolatedEnv(dir) });
    await assert.rejects(seed("0".repeat(64)), /SHA-256 mismatch/);
    await assert.rejects(seed(sha256), /did not reach healthy version/);
    assert.equal(database.prepare("SELECT count(*) AS n FROM emails").get().n, 0);
    healthVersion = version;
    const evidence = JSON.parse((await seed(sha256)).stdout);
    assert.equal(evidence.launcher_sha256, sha256);
    assert.deepEqual(evidence.health, { status: "ok", version, port });
    assert.equal(evidence.migration_fixture.schema_epoch, 2);
    assert.deepEqual(await probeMigrationFixture(dir), evidence.migration_fixture);
    database.prepare("DELETE FROM emails").run();
    await assert.rejects(probeMigrationFixture(dir), /failed verification/);
  });

test("a fresh rerun uses the staged candidate without the old archives", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zymail-harness-plan-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const staged = join(dir, "staged.json");
  await writeFile(staged, JSON.stringify({
    status: "staged", channel: "development", tag: "dev", version: "1.19.9", minimum_source_version: "1.18.0",
    before: "1.19.8", after: "1.19.8",
  }));
  const input = { "staged-release": staged };
  assert.deepEqual(readAcceptancePlan({ ...input, scenario: "fresh" }), {
    newVersion: "1.19.9", runFresh: true, runUpgrade: false,
  });
  assert.throws(() => readAcceptancePlan({ ...input, scenario: "upgrade" }), /--old-dir and --old-version/);
  assert.throws(() => readAcceptancePlan({ ...input, scenario: "upgrade", "old-dir": dir, "old-version": "1.19.7" }), /1.19.8/);
  assert.deepEqual(readAcceptancePlan({ ...input, scenario: "upgrade", "old-dir": dir, "old-version": "1.19.8" }), {
    newVersion: "1.19.9", runFresh: false, runUpgrade: true,
  });
});

test("PD snapshot names resolve to one exact UUID", () => {
  const id = "{e50a6924-0569-40a9-88c6-6a6aa0d2d293}";
  const other = "{dedb8121-aa34-4034-a31c-6cedcb5b4c52}";
  const snapshots = { [id]: { name: "release-base" }, [other]: { name: "release-base-update" } };
  assert.equal(selectSnapshotId(snapshots, "release-base"), id);
  assert.throws(() => selectSnapshotId(snapshots, "release"), /snapshot/iu);
  assert.throws(() => selectSnapshotId({ ...snapshots, [other]: { name: "release-base" } }, "release-base"), /snapshot/iu);
});

test("PD cleanup retries a transient inventory outage and verifies deletion by reading the inventory", async () => {
  let vm = { status: "running" };
  let reads = 0;
  let stops = 0;
  let deletes = 0;
  await removeWindowsClone({
    name: "test-clone",
    find() {
      if (++reads === 1) throw new Error("Inventory temporarily unavailable");
      return vm;
    },
    stop() { stops++; vm = { status: "stopped" }; },
    remove() { if (++deletes === 2) vm = undefined; },
    wait: () => {},
  });
  assert.deepEqual([reads, stops, deletes], [6, 1, 2]);
  await assert.rejects(removeWindowsClone({
    name: "test-clone", find: () => ({ status: "stopped" }), stop: assert.fail, remove: () => {},
    wait: () => {}, attempts: 2,
  }), /test-clone removal could not be verified \(stopped\)/);
  await assert.rejects(removeWindowsClone({
    name: "test-clone", find: () => { throw new Error("Inventory unavailable"); }, stop: assert.fail, remove: assert.fail,
    wait: () => {}, attempts: 2,
  }), /test-clone removal could not be verified \(unconfirmed\)/);
});

test("the guest archive carries the collector and runtime sources without the full checkout", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zymail-harness-source-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archive = join(dir, "source.tgz");
  createRepoSourceArchive(archive);
  const entries = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" }).split("\n");
  assert.ok(entries.includes(`source/${COLLECTOR_REL}`));
  assert.ok(entries.includes(`source/${PREPARE_USER_REL}`));
  assert.ok(entries.includes(`source/${SEED_SOURCE_REL}`));
  assert.ok(entries.includes("source/src/update/transaction.js"));
  assert.ok(!entries.some((entry) => /^source\/(?:\.git|config|docs|test|node_modules)\//u.test(entry)));
});

test("readWebUiHealth retries transient failures, cancels non-OK bodies, and preserves error cause", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let calls = 0;
  let cancelled = false;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) throw new Error("ECONNREFUSED");
    if (calls === 2) {
      return { ok: false, status: 503, body: { cancel: async () => { cancelled = true; } } };
    }
    return { ok: true, status: 200, json: async () => ({ status: "ok", version: "1.22.1" }) };
  };
  const health = await readWebUiHealth(28644, "1.22.1", { attempts: 3, retryMs: 0, wait: async () => {} });
  assert.deepEqual(health, { status: "ok", version: "1.22.1", port: 28644 });
  assert.equal(calls, 3);
  assert.equal(cancelled, true);

  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ status: "ok", version: "1.21.0" }) });
  await assert.rejects(
    () => readWebUiHealth(28644, "1.22.1", { attempts: 2, retryMs: 0, wait: async () => {} }),
    (err) => /did not reach healthy version 1\.22\.1/.test(err.message)
      && /version=1\.21\.0/.test(err.cause?.message ?? ""),
  );
  await assert.rejects(() => readWebUiHealth(28644, "1.22.1", { attempts: 0 }), /Invalid health check attempts/);
});

test("probeMigrationFixture seeding is idempotent on duplicate message_id and rejects conflicting content", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "zymail-harness-fixture-idemp-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "config.toml"), '[user]\nemail = "candidate@example.invalid"\n');
  await mkdir(join(dir, "data"));
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(dir, "data", "mail.db"));
  t.after(() => db.close());
  db.exec("CREATE TABLE emails (message_id TEXT UNIQUE, subject TEXT NOT NULL, text_body TEXT); PRAGMA user_version = 2");

  const first = await probeMigrationFixture(dir, true);
  const second = await probeMigrationFixture(dir, true);
  assert.deepEqual(second, first);
  assert.equal(db.prepare("SELECT count(*) AS n FROM emails").get().n, 1);

  db.prepare("UPDATE emails SET subject = 'tampered' WHERE message_id = 'zymail-acceptance@example.invalid'").run();
  await assert.rejects(() => probeMigrationFixture(dir, true), /failed verification/);
});
