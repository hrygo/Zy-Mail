import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

const home = await mkdtemp(join(tmpdir(), "zymail-webui-update-status-home-"));
process.env.ZYMAIL_HOME = home;
after(() => rm(home, { recursive: true, force: true }));

const [
  { buildWebuiServer }, { createDatabase }, { checkForUpdate }, { resolvePlatformPaths },
  { clearStaleApplyStatus, readWebuiUpdateApplyStatus, spawnDetachedWorker, startWebuiUpdateApply, workerEnv }, { readRetainedUpdate },
  { hashSourceValue },
] = await Promise.all([
  import("../src/webui/server.js"), import("../src/db/driver.js"), import("../src/update/check.js"),
  import("../src/platform/paths.js"), import("../src/update/webui-apply.js"), import("../src/update/transaction.js"),
  import("../src/upgrade/hash.js"),
]);

const HOST = "127.0.0.1:12345";
const URL = "/api/update/status";
const activeIdentity = { version: "1.18.1", build_id: `sha256:${"a".repeat(32)}` };
const config = { enabled: true, channel: "development", registryUrl: "https://private.example/npm/" };
const currentInstallation = { activeIdentity, canCheck: true };
const now = () => Date.parse("2026-11-19T00:00:00Z");
const index = {
  schema_version: 1,
  key_id: "test-key",
  issued_at: "2026-11-19T00:00:00Z",
  channel: config.channel,
  version: "1.19.0",
  build_id: `sha256:${"b".repeat(32)}`,
  source_revision: "0000000",
  minimum_source_version: "1.18.0",
  source_range: ">=1.18.0 <1.19.0",
  release_summary: "工作台显示更新状态。",
  artifacts: {
    application: { name: "zymail", version: "1.19.0", bytes: 1, sha256: "a".repeat(64) },
    macos_linux: { name: "@zymail-release/install-unix", version: "1.19.0", bytes: 1, sha256: "b".repeat(64),
      release_manifest_sha256: "e".repeat(64) },
    windows: { name: "@zymail-release/install-windows", version: "1.19.0", bytes: 1, sha256: "c".repeat(64),
      release_manifest_sha256: "f".repeat(64) },
  },
};

async function persistMigrationHandoff(handoff, { status = handoff.status } = {}) {
  await mkdir(dirname(handoff.handoff_path), { recursive: true });
  const guideText = `# Migration ${handoff.source_version} -> ${handoff.target_version}\n`;
  await writeFile(handoff.guide_path, guideText);
  const body = {
    schema_version: 1,
    handoff_id: "mh_fixture",
    status,
    created_at: "2026-11-19T00:00:00.000Z",
    source_version: handoff.source_version,
    target_version: handoff.target_version,
    source_runtime: "/tmp/source-runtime",
    target_runtime: "/tmp/target-runtime",
    target_version_dir: "/tmp/target-runtime",
    target_cli: "/tmp/target-runtime/node_modules/zymail/bin/zy-mail.js",
    backup_path: handoff.backup_path,
    backup_manifest_path: "/tmp/backup/manifest.json",
    guide_path: handoff.guide_path,
    handoff_path: handoff.handoff_path,
    prompt: handoff.prompt,
    guide_sha256: `sha256:${createHash("sha256").update(guideText).digest("hex")}`,
  };
  const record = { ...body, handoff_hash: hashSourceValue(body) };
  await writeFile(handoff.handoff_path, JSON.stringify(record));
  return record;
}

const discover = async () => ({ index, indexSha256: "d".repeat(64) });

async function buildFixture(t, options = {}) {
  const root = await mkdtemp(join(home, "fixture-"));
  const paths = { data: join(root, "data") };
  const distDir = join(root, "dist");
  await mkdir(distDir);
  await writeFile(join(distDir, "index.html"), "<!doctype html><html><head><title>ZyMail</title></head></html>");
  const db = createDatabase(":memory:");
  const onlineUpdates = {
    paths,
    readConfig: () => config,
    readInstallation: () => currentInstallation,
    discover,
    now,
    ...options,
  };
  const app = await buildWebuiServer({ distDir, db, onlineUpdates, backgroundSync: false });
  t.after(async () => { await app.close(); db.close(); });
  return { app, paths, root };
}

async function authenticatedHeaders(app) {
  const page = await app.inject({ url: "/", headers: { host: HOST } });
  const nonce = page.body.match(/name="zymail-bootstrap-nonce" content="([A-Za-z0-9_-]+)"/)?.[1];
  assert.ok(nonce);
  const res = await app.inject({
    method: "POST",
    url: "/api/local-session/bootstrap",
    headers: { host: HOST, "content-type": "application/json", "x-zymail-ui": "1", "sec-fetch-site": "same-origin" },
    payload: { nonce },
  });
  assert.equal(res.statusCode, 200);
  return { host: HOST, cookie: res.headers["set-cookie"].split(";", 1)[0], "sec-fetch-site": "same-origin" };
}

test("Update status rejects invalid hosts, unauthenticated and cross-origin GET/HEAD before reading configuration", async (t) => {
  let reads = 0;
  const { app } = await buildFixture(t, { readConfig: () => { reads++; return config; } });
  const headers = await authenticatedHeaders(app);
  for (const [method, requestHeaders, expectedStatus, code] of [
    ["GET", { ...headers, host: "remote.example:12345" }, 403, "INVALID_HOST"],
    ["GET", { host: HOST }, 401, "LOCAL_SESSION_REQUIRED"],
    ["GET", { ...headers, origin: "null" }, 403, "SAME_ORIGIN_REQUIRED"],
    ["GET", { ...headers, origin: "http://127.0.0.1:31234" }, 403, "SAME_ORIGIN_REQUIRED"],
    ["GET", { ...headers, "sec-fetch-site": "same-site" }, 403, "SAME_ORIGIN_REQUIRED"],
    ["HEAD", { host: HOST, "sec-fetch-site": "cross-site" }, 401, "LOCAL_SESSION_REQUIRED"],
  ]) {
    const res = await app.inject({ method, url: URL, headers: requestHeaders });
    assert.equal(res.statusCode, expectedStatus);
    assert.equal(res.headers["cache-control"], "no-store");
    if (method !== "HEAD") assert.equal(res.json().code, code);
  }
  app.localSessionService.rotateGeneration();
  const expired = await app.inject({ url: URL, headers });
  assert.equal(expired.statusCode, 401);
  assert.equal(expired.json().code, "LOCAL_SESSION_REQUIRED");
  assert.equal(reads, 0);
});

test("an authenticated read returns the shared cache and masks stale actions during an installation transition", async (t) => {
  let canCheck = true;
  let failConfig = false;
  const { app, paths } = await buildFixture(t, {
    readConfig() {
      if (failConfig) throw new Error("private token and https://private.example/local-owner-path");
      return config;
    },
    readInstallation: () => ({ activeIdentity, canCheck }),
    discover: assert.fail,
  });
  const saved = await checkForUpdate({ paths, config, activeIdentity, discover, now });
  assert.equal(saved.status, "available");
  const headers = await authenticatedHeaders(app);
  const res = await app.inject({ url: URL, headers });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.deepEqual(res.json(), saved);
  assert.doesNotMatch(res.body, /registryUrl|private\.example/);

  canCheck = false;
  const paused = (await app.inject({ url: URL, headers })).json();
  assert.equal(paused.status, "check_failed");
  assert.equal(paused.error.code, "UPDATE_CHECK_PAUSED");
  assert.equal(paused.last_success_at, saved.last_success_at);
  assert.equal(paused.candidate, null);
  assert.deepEqual(paused.previous_candidate, saved.candidate);

  failConfig = true;
  const failed = await app.inject({ url: URL, headers });
  assert.equal(failed.statusCode, 200);
  assert.equal(failed.json().error.code, "UPDATE_CONFIG_INVALID");
  assert.doesNotMatch(failed.body, /private token|private\.example|local-owner-path/);
});

test("the workbench serves health requests before and during its delayed automatic update check", { timeout: 5000 }, async (t) => {
  let timer;
  let fireTimer;
  let startDiscovery;
  const timerReady = new Promise((resolve) => { fireTimer = resolve; });
  const discoveryReady = new Promise((resolve) => { startDiscovery = resolve; });
  let abortWhileListening = false;
  let gate = false;
  const { app, root } = await buildFixture(t, {
    readInstallation: () => ({ activeIdentity, canCheck: gate }),
    setTimer(callback, delay) {
      timer = { callback, delay };
      fireTimer();
      return timer;
    },
    clearTimer() { timer = undefined; },
    discover: ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => {
        abortWhileListening = app.server.listening;
        reject(signal.reason);
      }, { once: true });
      startDiscovery();
    }),
  });
  await app.ready();
  assert.equal(timer, undefined);
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  await timerReady;
  assert.equal(timer.delay, 30_000);
  assert.equal((await fetch(`${address}/api/health`)).status, 200);
  assert.deepEqual(await readdir(root), ["dist"]);

  await timer.callback();
  assert.equal(timer.delay, 30_000);
  assert.deepEqual(await readdir(root), ["dist"]);
  gate = true;
  void timer.callback();
  await discoveryReady;
  assert.equal((await fetch(`${address}/api/health`)).status, 200);
  await app.close();
  assert.equal(abortWhileListening, true);
  assert.equal(app.server.listening, false);
});

test("an unconfigured resident service performs a local configuration recheck without writing cache or calling the registry", { timeout: 5000 }, async (t) => {
  let reads = 0;
  let timer;
  let scheduled;
  const timerReady = new Promise((resolve) => { scheduled = resolve; });
  const { app, root } = await buildFixture(t, {
    readConfig: () => { reads++; return { enabled: false }; },
    discover: assert.fail,
    setTimer(callback, delay) {
      timer = { callback, delay };
      scheduled();
      return timer;
    },
    clearTimer() { timer = undefined; },
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  await timerReady;
  assert.equal(reads, 0);
  assert.equal(timer.delay, 30_000);
  await timer.callback();
  assert.equal(reads, 1);
  assert.equal(timer.delay, 24 * 60 * 60 * 1000);
  const headers = await authenticatedHeaders(app);
  const status = (await app.inject({ url: URL, headers })).json();
  assert.equal(status.status, "not_configured");
  assert.deepEqual(await readdir(root), ["dist"]);
});

function installRuntimeFixture(paths, identity) {
  const versionDir = join(paths.versionsDir, identity.version);
  const pkg = join(versionDir, "node_modules", "zymail");
  const entry = join(pkg, "bin", "zy-mail.js");
  const bytes = `// runtime ${identity.version}\n`;
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, bytes);
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "zymail", version: identity.version }));
  writeFileSync(join(versionDir, ".runtime-identity.json"), JSON.stringify({
    schema_version: 1,
    version: identity.version,
    build_id: identity.build_id,
    entry_sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    package_sha256: `sha256:${"a".repeat(64)}`,
  }));
  if (existsSync(paths.currentLink)) {
    throw new Error("currentLink already exists");
  }
  symlinkSync(versionDir, paths.currentLink, process.platform === "win32" ? "junction" : "dir");
}

test("POST /api/update/check enforces UI headers and refreshes the shared update cache", async (t) => {
  let discoverCalls = 0;
  const { app, paths } = await buildFixture(t, {
    discover: async () => {
      discoverCalls += 1;
      return { index, indexSha256: "d".repeat(64) };
    },
  });
  const headers = await authenticatedHeaders(app);

  const missingHeader = await app.inject({ method: "POST", url: "/api/update/check", headers });
  assert.equal(missingHeader.statusCode, 403);
  assert.equal(missingHeader.json().code, "SAME_ORIGIN_REQUIRED");
  assert.equal(discoverCalls, 0);

  const checked = await app.inject({
    method: "POST",
    url: "/api/update/check",
    headers: { ...headers, "x-zymail-ui": "1" },
  });
  assert.equal(checked.statusCode, 200);
  assert.equal(discoverCalls, 1);
  assert.equal(checked.json().status, "available");
  assert.equal(checked.json().candidate.version, "1.19.0");

  const readBack = await app.inject({ url: URL, headers });
  assert.equal(readBack.statusCode, 200);
  assert.equal(readBack.json().candidate.candidate_id, checked.json().candidate.candidate_id);
  assert.equal(existsSync(join(paths.data, "update-status.json")), true);
});

test("POST /api/update/apply validates input and executes one-click update end-to-end", async (t) => {
  const root = await mkdtemp(join(home, "apply-fixture-"));
  const paths = {
    home: root,
    ...resolvePlatformPaths({
      home: root,
      xdgDataHome: join(root, "local"),
      localAppData: join(root, "local"),
      appData: join(root, "roaming"),
      zymailHome: join(root, "zymail"),
    }),
  };
  installRuntimeFixture(paths, activeIdentity);

  let currentIdentity = activeIdentity;
  const distDir = join(root, "dist");
  await mkdir(distDir);
  await writeFile(join(distDir, "index.html"), "<!doctype html><html><head><title>ZyMail</title></head></html>");
  const db = createDatabase(":memory:");
  const downloading = Promise.withResolvers();
  const finishDownload = Promise.withResolvers();
  const verifyRelease = Promise.withResolvers();
  t.after(() => { finishDownload.resolve(); verifyRelease.resolve(); });
  let launcherCalls = 0;
  const app = await buildWebuiServer({
    distDir,
    db,
    backgroundSync: false,
    onlineUpdates: {
      paths,
      readConfig: () => config,
      readInstallation: () => ({ activeIdentity: currentIdentity, canCheck: true }),
      discover,
      now,
      prepare: async ({ candidate, stagingDir, onProgress }) => {
        onProgress({ artifact: "application", phase: "download", receivedBytes: 400, totalBytes: 1000 });
        downloading.resolve();
        await finishDownload.promise;
        const archiveDir = await mkdtemp(join(stagingDir, "archives-"));
        return {
          releaseRoot: join(stagingDir, "signed-release"),
          packagePath: join(stagingDir, "signed-package.tgz"),
          archiveDir,
          indexSha256: "d".repeat(64),
          index: {
            ...index,
            version: candidate.version,
          },
        };
      },
      launcher: async () => {
        launcherCalls += 1;
        return {
          exitCode: 0,
          receipt: {
            status: "ready",
            phase: "verification",
            exit_code: 0,
            completion: { overall: "ready" },
            installation: { payload: { source: "registry" } },
            migration: { job_id: "up_17171717-1717-4717-8717-171717171717" },
          },
        };
      },
      verify: async ({ target }) => {
        await verifyRelease.promise;
        currentIdentity = { version: target.version, build_id: target.build_id };
        return { ok: true };
      },
    },
  });
  t.after(async () => { await app.close(); db.close(); });

  const headers = await authenticatedHeaders(app);
  const checkRes = await app.inject({
    method: "POST",
    url: "/api/update/check",
    headers: { ...headers, "x-zymail-ui": "1" },
  });
  const candidateId = checkRes.json().candidate.candidate_id;

  const badInput = await app.inject({
    method: "POST",
    url: "/api/update/apply",
    headers: { ...headers, "x-zymail-ui": "1", "content-type": "application/json" },
    payload: { candidate_id: "not-a-hex-id" },
  });
  assert.equal(badInput.statusCode, 400);
  assert.equal(badInput.json().code, "INPUT_INVALID");

  const accepted = await app.inject({
    method: "POST",
    url: "/api/update/apply",
    headers: { ...headers, "x-zymail-ui": "1", "content-type": "application/json" },
    payload: { candidate_id: candidateId },
  });
  assert.equal(accepted.statusCode, 202);
  assert.equal(accepted.json().apply.state, "running");
  assert.equal(accepted.json().apply.candidate_id, candidateId);

  const duplicate = await app.inject({
    method: "POST",
    url: "/api/update/apply",
    headers: { ...headers, "x-zymail-ui": "1", "content-type": "application/json" },
    payload: { candidate_id: candidateId },
  });
  assert.equal(duplicate.statusCode, 202);

  await downloading.promise;
  const transfer = (await app.inject({ url: URL, headers })).json().apply;
  assert.equal(transfer.phase, "preparing");
  assert.match(transfer.message, /40% · 400 B \/ 1000 B/u);
  assert.deepEqual(transfer.download, { received_bytes: 400, total_bytes: 1000 });
  finishDownload.resolve();

  verifyRelease.resolve();
  let finalStatus = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    const poll = (await app.inject({ url: URL, headers })).json();
    if (poll.apply?.state === "ready") {
      finalStatus = poll;
      break;
    }
  }
  assert.ok(finalStatus, "expected apply status to reach ready");
  assert.equal(launcherCalls, 1);
  assert.equal(finalStatus.error?.code, "UPDATE_CHECK_NOT_RUN");
  assert.equal(finalStatus.last_success_at, null);
  const rechecked = await app.inject({
    method: "POST", url: "/api/update/check", headers: { ...headers, "x-zymail-ui": "1" },
  });
  assert.equal(rechecked.json().status, "up_to_date");
  assert.equal(finalStatus.current_version, "1.19.0");
  assert.equal(finalStatus.apply.target_version, "1.19.0");
  assert.equal(finalStatus.apply.download, undefined);
  assert.equal(readRetainedUpdate(paths), null);
});

test("crashed running apply status automatically reconciles to resumable failure and can resume", async (t) => {
  const root = await mkdtemp(join(home, "resume-fixture-"));
  const paths = {
    home: root,
    ...resolvePlatformPaths({
      home: root,
      xdgDataHome: join(root, "local"),
      localAppData: join(root, "local"),
      appData: join(root, "roaming"),
      zymailHome: join(root, "zymail"),
    }),
  };
  installRuntimeFixture(paths, activeIdentity);

  let currentIdentity = activeIdentity;
  let attemptCount = 0;
  const distDir = join(root, "dist");
  await mkdir(distDir);
  await writeFile(join(distDir, "index.html"), "<!doctype html><html><head><title>ZyMail</title></head></html>");
  const db = createDatabase(":memory:");
  const app = await buildWebuiServer({
    distDir,
    db,
    backgroundSync: false,
    onlineUpdates: {
      paths,
      readConfig: () => config,
      readInstallation: () => ({ activeIdentity: currentIdentity, canCheck: true }),
      discover,
      now,
      prepare: async ({ candidate, stagingDir }) => {
        const archiveDir = await mkdtemp(join(stagingDir, "archives-"));
        return {
          releaseRoot: join(stagingDir, "signed-release"),
          packagePath: join(stagingDir, "signed-package.tgz"),
          archiveDir,
          indexSha256: "d".repeat(64),
          index: { ...index, version: candidate.version },
        };
      },
      restore: async ({ target, stagingDir, archiveDir }) => ({
        releaseRoot: join(stagingDir, "signed-release"),
        packagePath: join(stagingDir, "signed-package.tgz"),
        archiveDir,
        indexSha256: "d".repeat(64),
        index: { ...index, version: target.version },
      }),
      launcher: async () => {
        attemptCount += 1;
        if (attemptCount === 1) {
          return {
            exitCode: 1,
            receipt: {
              status: "failed",
              phase: "service",
              exit_code: 1,
              completion: { overall: "needs_action" },
              error: { code: "SERVICE_HEALTH_FAILED" },
              migration: { job_id: "up_17171717-1717-4717-8717-171717171717" },
            },
          };
        }
        return {
          exitCode: 0,
          receipt: {
            status: "ready",
            phase: "verification",
            exit_code: 0,
            completion: { overall: "ready" },
            installation: { payload: { source: "registry" } },
            migration: { job_id: "up_17171717-1717-4717-8717-171717171717" },
          },
        };
      },
      verify: async ({ target }) => {
        currentIdentity = { version: target.version, build_id: target.build_id };
        return { ok: true };
      },
    },
  });
  t.after(async () => { await app.close(); db.close(); });

  const headers = await authenticatedHeaders(app);
  const candidateId = (await app.inject({
    method: "POST", url: "/api/update/check", headers: { ...headers, "x-zymail-ui": "1" },
  })).json().candidate.candidate_id;

  await app.inject({
    method: "POST",
    url: "/api/update/apply",
    headers: { ...headers, "x-zymail-ui": "1", "content-type": "application/json" },
    payload: { candidate_id: candidateId },
  });

  let failedStatus = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    const poll = (await app.inject({ url: URL, headers })).json();
    if (poll.apply?.state === "failed") {
      failedStatus = poll;
      break;
    }
  }
  assert.ok(failedStatus, "expected failed apply status to be recorded");
  assert.equal(failedStatus.apply.resume_available, true);

  // Simulate a stale running record whose worker exited unexpectedly without releasing cleanly.
  const applyFile = join(paths.data, "online-update", "apply-status.json");
  const stored = JSON.parse(await readFile(applyFile, "utf8"));
  await writeFile(applyFile, JSON.stringify({
    ...stored,
    state: "running",
    phase: "installing",
    pid: 999999,
    updated_at: "2020-01-01T00:00:00.000Z",
  }));
  const reconciled = readWebuiUpdateApplyStatus({
    paths,
    activeIdentity: currentIdentity,
    channel: config.channel,
    now,
    isProcessAlive: () => false,
  });
  assert.equal(reconciled.state, "failed");
  assert.equal(reconciled.error_code, "UPDATE_INSTALLER_INTERRUPTED");
  assert.equal(reconciled.resume_available, true);

  const resumed = await app.inject({
    method: "POST",
    url: "/api/update/apply",
    headers: { ...headers, "x-zymail-ui": "1", "content-type": "application/json" },
    payload: { candidate_id: candidateId },
  });
  assert.equal(resumed.statusCode, 202);

  let readyStatus = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    const poll = (await app.inject({ url: URL, headers })).json();
    if (poll.apply?.state === "ready") {
      readyStatus = poll;
      break;
    }
  }
  assert.ok(readyStatus, "expected resumed update to reach ready");
  assert.equal(attemptCount, 2);
  assert.equal(readyStatus.error?.code, "UPDATE_CHECK_NOT_RUN");
  assert.equal(readyStatus.last_success_at, null);
});

test("stale failed/ready apply status clears when a newer candidate is discovered or target version is reached", async (t) => {
  let publishedVersion = "1.19.0";
  const { app, paths } = await buildFixture(t, {
    discover: async () => ({
      index: {
        ...index,
        version: publishedVersion,
        source_range: `>=1.18.0 <${publishedVersion}`,
        artifacts: {
          application: { ...index.artifacts.application, version: publishedVersion },
          macos_linux: { ...index.artifacts.macos_linux, version: publishedVersion },
          windows: { ...index.artifacts.windows, version: publishedVersion },
        },
      },
      indexSha256: publishedVersion === "1.19.0" ? "d".repeat(64) : "e".repeat(64),
    }),
  });
  const headers = await authenticatedHeaders(app);

  const onlineDir = join(paths.data, "online-update");
  await mkdir(onlineDir, { recursive: true });
  const applyFile = join(onlineDir, "apply-status.json");
  await writeFile(applyFile, JSON.stringify({
    schema_version: 1,
    candidate_id: "0".repeat(64),
    target_version: "1.19.0",
    state: "failed",
    phase: "failed",
    message: "上次更新失败",
    started_at: "2026-11-19T00:00:00.000Z",
    updated_at: "2026-11-19T00:00:00.000Z",
    pid: null,
    error_code: "UPDATE_INSTALL_FAILED",
    job_id: null,
    resume_available: false,
    next_actions: [],
  }));

  publishedVersion = "1.19.1";
  const checked = await app.inject({
    method: "POST",
    url: "/api/update/check",
    headers: { ...headers, "x-zymail-ui": "1" },
  });
  assert.equal(checked.statusCode, 200);
  assert.equal(checked.json().status, "available");
  assert.equal(checked.json().apply, undefined);
  assert.equal(existsSync(applyFile), false);

  await writeFile(applyFile, JSON.stringify({
    schema_version: 1,
    candidate_id: checked.json().candidate.candidate_id,
    target_version: "1.19.0",
    state: "ready",
    phase: "ready",
    message: "已完成更新",
    started_at: "2026-11-19T00:00:00.000Z",
    updated_at: "2026-11-19T00:00:00.000Z",
    pid: null,
    error_code: null,
    job_id: null,
    resume_available: false,
    next_actions: [],
  }));
  const statusWithNewerCandidate = (await app.inject({ url: URL, headers })).json();
  assert.equal(statusWithNewerCandidate.status, "available");
  assert.equal(statusWithNewerCandidate.apply, undefined);

  const reachedIdentity = { version: "1.19.0", build_id: activeIdentity.build_id };
  assert.equal(readWebuiUpdateApplyStatus({
    paths,
    activeIdentity: reachedIdentity,
    channel: config.channel,
    status: { status: "up_to_date", candidate: null },
  }).state, "ready");
});

test("a pending assisted migration handoff survives candidate availability and stale cleanup", async (t) => {
  const zymailHome = await mkdtemp(join(home, "migration-pending-"));
  const paths = { zymailHome, data: join(zymailHome, "data") };
  const directory = join(paths.data, "online-update");
  await mkdir(directory, { recursive: true });
  const candidateId = "8".repeat(64);
  const jobId = "up_123";
  const handoff = {
    status: "pending",
    source_version: activeIdentity.version,
    target_version: index.version,
    handoff_path: join(zymailHome, "data", "migration", "handoffs", "mh_fixture", "handoff.json"),
    guide_path: join(zymailHome, "data", "migration", "handoffs", "mh_fixture", "MIGRATION_GUIDE.md"),
    backup_path: join(zymailHome, "data", "upgrade", "jobs", "up_fixture", "backups", "mail.db"),
    prompt: "Read the handoff and prepare the migration",
  };
  await persistMigrationHandoff(handoff);
  await writeFile(join(directory, "apply-status.json"), JSON.stringify({
    schema_version: 1, candidate_id: candidateId, target_version: index.version,
    state: "ready", phase: "handoff", message: "目标版本已安装，旧数据待迁移",
    started_at: "2026-11-19T00:00:00.000Z", updated_at: "2026-11-19T00:01:00.000Z",
    pid: null, error_code: null, job_id: jobId, resume_available: false, next_actions: [],
  }));
  await writeFile(join(directory, "last-receipt.json"), JSON.stringify({
    candidate_id: candidateId, target_version: index.version, build_id: index.build_id,
    application_sha256: index.artifacts.application.sha256, channel: config.channel, job_id: jobId,
    error_code: null, next_actions: [], migration_handoff: handoff,
  }));
  const checked = {
    status: "available",
    current_version: activeIdentity.version,
    candidate: { candidate_id: candidateId, version: index.version },
    last_success_at: "2026-11-19T00:02:00.000Z",
  };
  const apply = readWebuiUpdateApplyStatus({
    paths, activeIdentity, channel: config.channel, status: checked, now, isProcessAlive: () => false,
  });
  assert.equal(apply?.state, "needs_user_action");
  assert.equal(apply?.phase, "migration_handoff");
  assert.equal(apply?.resume_available, false);
  assert.deepEqual(apply?.migration_handoff, handoff);
  assert.equal(clearStaleApplyStatus({ paths, activeIdentity, channel: config.channel, status: checked }), false);
  assert.equal(existsSync(join(directory, "apply-status.json")), true);
});

test("closed or version-inactive migration handoffs never stay pending in WebUI status", async (t) => {
  const zymailHome = await mkdtemp(join(home, "migration-closed-"));
  const paths = { zymailHome, data: join(zymailHome, "data") };
  const directory = join(paths.data, "online-update");
  await mkdir(directory, { recursive: true });
  const candidateId = "9".repeat(64);
  const jobId = "up_closed";
  const handoff = {
    status: "pending",
    source_version: activeIdentity.version,
    target_version: index.version,
    handoff_path: join(paths.data, "migration", "handoffs", "mh_fixture", "handoff.json"),
    guide_path: join(paths.data, "migration", "handoffs", "mh_fixture", "MIGRATION_GUIDE.md"),
    backup_path: join(paths.data, "upgrade", "jobs", "up_fixture", "backups", "mail.db"),
    prompt: "Read the handoff and prepare the migration",
  };
  const writePendingApply = async () => writeFile(join(directory, "apply-status.json"), JSON.stringify({
    schema_version: 1, candidate_id: candidateId, target_version: index.version,
    state: "needs_user_action", phase: "migration_handoff", message: "目标版本已安装，旧数据待迁移",
    started_at: "2026-11-19T00:00:00.000Z", updated_at: "2026-11-19T00:01:00.000Z",
    pid: null, error_code: null, job_id: jobId, resume_available: false, next_actions: [],
  }));
  await writeFile(join(directory, "last-receipt.json"), JSON.stringify({
    candidate_id: candidateId, target_version: index.version, build_id: index.build_id,
    application_sha256: index.artifacts.application.sha256, channel: config.channel, job_id: jobId,
    error_code: null, next_actions: [], migration_handoff: handoff,
  }));
  const checked = {
    status: "available",
    current_version: activeIdentity.version,
    candidate: { candidate_id: candidateId, version: index.version },
    last_success_at: "2026-11-19T00:02:00.000Z",
  };

  await persistMigrationHandoff(handoff, { status: "completed" });
  await writePendingApply();
  const completed = readWebuiUpdateApplyStatus({
    paths,
    activeIdentity: { version: index.version, build_id: index.build_id },
    channel: config.channel,
    status: { status: "up_to_date", candidate: null },
  });
  assert.equal(completed?.state, "ready");
  assert.equal(completed?.migration_handoff, undefined);

  await persistMigrationHandoff(handoff, { status: "superseded" });
  await writePendingApply();
  assert.equal(readWebuiUpdateApplyStatus({
    paths, activeIdentity, channel: config.channel, status: checked,
  }), null);
  assert.equal(clearStaleApplyStatus({ paths, activeIdentity, channel: config.channel, status: checked }), true);
  assert.equal(existsSync(join(directory, "apply-status.json")), false);

  await persistMigrationHandoff(handoff);
  await writePendingApply();
  const reachedTarget = readWebuiUpdateApplyStatus({
    paths,
    activeIdentity: { version: index.version, build_id: index.build_id },
    channel: config.channel,
    status: { status: "up_to_date", candidate: null },
  });
  assert.equal(reachedTarget?.migration_handoff, undefined);
});

test("retained handoff restores login actions only from a matching installer receipt", async (t) => {
  const zymailHome = await mkdtemp(join(home, "retained-"));
  const paths = { zymailHome, data: join(zymailHome, "data") };
  const directory = join(paths.data, "online-update");
  await mkdir(directory, { recursive: true });
  const record = {
    schema_version: 1, operation: "apply", state: "handoff", channel: config.channel,
    source: { ...activeIdentity, entry_sha256: `sha256:${"1".repeat(64)}` },
    target: { version: index.version, build_id: index.build_id, application_sha256: index.artifacts.application.sha256 },
    index_sha256: "d".repeat(64), candidate_id: "e".repeat(64),
    staging_name: "attempt-a1b2c3", archive_name: "archives-a1b2c3", job_id: "up_123",
  };
  const receipt = {
    candidate_id: record.candidate_id, target_version: record.target.version, build_id: record.target.build_id,
    application_sha256: record.target.application_sha256, channel: record.channel, job_id: record.job_id,
    phase: "authentication", error_code: "COMPLETE_2FA", next_actions: [{ code: "COMPLETE_2FA", interactive: true }],
  };
  const write = (name, fact) => writeFile(join(directory, name), JSON.stringify(fact));
  const read = () => readWebuiUpdateApplyStatus({ paths, channel: config.channel, now, isProcessAlive: () => false });
  await write("transaction.json", record);
  await write("last-receipt.json", receipt);
  assert.equal(read().error_code, "COMPLETE_2FA");
  assert.deepEqual(read().next_actions, receipt.next_actions);

  await write("apply-status.json", {
    schema_version: 1, candidate_id: record.candidate_id, target_version: record.target.version,
    state: "running", phase: "installing", pid: 999999, updated_at: "2020-01-01T00:00:00.000Z",
  });
  assert.equal(read().state, "needs_user_action");
  assert.equal(read().job_id, record.job_id);

  await write("last-receipt.json", { ...receipt, job_id: "up_456" });
  assert.equal(read().resume_available, false);
  assert.deepEqual(read().next_actions, []);

  await write("transaction.json", { ...record, state: "recovery_required" });
  await write("last-receipt.json", { ...receipt, phase: "recovery_required", error_code: "UPGRADE_RECOVERY_REQUIRED", next_actions: [] });
  await write("apply-status.json", {
    schema_version: 1, candidate_id: record.candidate_id, target_version: record.target.version,
    state: "failed", phase: "failed", error_code: "UPDATE_INSTALLER_INTERRUPTED",
  });
  assert.equal(read().phase, "recovery_required");
  assert.equal(read().error_code, "UPGRADE_RECOVERY_REQUIRED");
  const blocked = startWebuiUpdateApply({ candidateId: record.candidate_id, paths, config,
    readInstallation: () => currentInstallation, spawnWorker: () => assert.fail("recovery must not spawn a worker") });
  assert.equal(blocked.code, "UPGRADE_RECOVERY_REQUIRED");
});

test("a verification failure is not shown after a newer runtime supersedes its target", async (t) => {
  const zymailHome = await mkdtemp(join(home, "superseded-verification-"));
  const paths = { zymailHome, data: join(zymailHome, "data") };
  const directory = join(paths.data, "online-update");
  await mkdir(directory, { recursive: true });
  const candidateId = "7".repeat(64);
  const jobId = "up_17171717-1717-4717-8717-171717171717";
  const record = {
    schema_version: 1,
    operation: "apply",
    state: "verification",
    channel: config.channel,
    source: { ...activeIdentity, entry_sha256: `sha256:${"1".repeat(64)}` },
    target: {
      version: index.version,
      build_id: index.build_id,
      application_sha256: index.artifacts.application.sha256,
    },
    index_sha256: "d".repeat(64),
    candidate_id: candidateId,
    staging_name: "attempt-a1b2c3",
    archive_name: "archives-a1b2c3",
    job_id: jobId,
  };
  await writeFile(join(directory, "transaction.json"), JSON.stringify(record));
  const newerIdentity = { version: "1.19.1", build_id: `sha256:${"f".repeat(32)}` };
  const status = { status: "up_to_date", candidate: null };

  assert.equal(readWebuiUpdateApplyStatus({
    paths, activeIdentity: newerIdentity, channel: config.channel, status,
  }), null);

  await writeFile(join(directory, "apply-status.json"), JSON.stringify({
    schema_version: 1,
    candidate_id: candidateId,
    target_version: index.version,
    state: "failed",
    phase: "verification",
    message: "安装回执已返回，实际运行的目标版本尚未通过校验。",
    started_at: "2026-11-19T00:00:00.000Z",
    updated_at: "2026-11-19T00:01:00.000Z",
    pid: null,
    error_code: "UPDATE_INSTALL_WEBUI_MISMATCH",
    job_id: jobId,
    resume_available: true,
    next_actions: [],
  }));
  assert.equal(clearStaleApplyStatus({
    paths, activeIdentity: newerIdentity, channel: config.channel, status,
  }), true);
  assert.equal(existsSync(join(directory, "apply-status.json")), false);
});

test("a browser handoff is replaced when the next candidate changes", async (t) => {
  const zymailHome = await mkdtemp(join(home, "handoff-replace-"));
  const paths = { zymailHome, data: join(zymailHome, "data") };
  const directory = join(paths.data, "online-update");
  await mkdir(directory, { recursive: true });
  const staleCandidate = "c".repeat(64);
  const nextCandidate = "d".repeat(64);
  const identity = { ...activeIdentity, entry_sha256: `sha256:${"1".repeat(64)}` };
  await writeFile(join(directory, "transaction.json"), JSON.stringify({
    schema_version: 1, operation: "apply", state: "handoff", channel: config.channel,
    source: identity,
    target: { version: index.version, build_id: index.build_id, application_sha256: index.artifacts.application.sha256 },
    index_sha256: "e".repeat(64), candidate_id: staleCandidate,
    staging_name: "attempt-a1b2c3", archive_name: "archives-a1b2c3", job_id: null,
  }));

  const result = startWebuiUpdateApply({
    candidateId: nextCandidate,
    paths,
    config,
    readSource: () => ({ status: "installed", identity }),
    readInstallation: () => currentInstallation,
    readStatus: () => ({ status: "available", candidate: { candidate_id: nextCandidate, version: "1.20.0" } }),
    spawnWorker: () => ({ pid: 4321 }),
  });
  assert.equal(result.accepted, true);
  assert.equal(result.apply.candidate_id, nextCandidate);
  assert.equal(result.apply.target_version, "1.20.0");
});

test("an equal candidate can be retried after a newer successful check", async () => {
  const zymailHome = await mkdtemp(join(home, "rechecked-"));
  const paths = { zymailHome, data: join(zymailHome, "data") };
  const directory = join(paths.data, "online-update");
  await mkdir(directory, { recursive: true });
  const candidateId = "e".repeat(64);
  const failedAt = "2026-11-19T00:00:20.000Z";
  await writeFile(join(directory, "apply-status.json"), JSON.stringify({
    schema_version: 1, candidate_id: candidateId, target_version: index.version,
    state: "failed", phase: "failed", error_code: "UPDATE_TARGET_CHANGED", updated_at: failedAt,
  }));
  const status = { status: "available", candidate: { candidate_id: candidateId }, last_success_at: failedAt };
  assert.equal(clearStaleApplyStatus({ paths, activeIdentity, status }), false);
  status.last_success_at = "2026-11-19T00:00:30.000Z";
  assert.equal(readWebuiUpdateApplyStatus({ paths, activeIdentity, status }), null);
  assert.equal(clearStaleApplyStatus({ paths, activeIdentity, status }), true);
});

test("workerEnv strips NODE_OPTIONS/NODE_PATH and Linux worker uses transient systemd-run with fallback", async (t) => {
  const root = await mkdtemp(join(home, "worker-env-"));
  const paths = {
    home: root,
    ...resolvePlatformPaths({
      home: root,
      xdgDataHome: join(root, "local"),
      localAppData: join(root, "local"),
      appData: join(root, "roaming"),
      zymailHome: join(root, "zymail"),
    }),
  };
  const env = workerEnv(paths, {
    PATH: "/usr/bin",
    NODE_OPTIONS: "--require=/tmp/malicious.js",
    NODE_PATH: "/tmp/untrusted",
  });
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.NODE_PATH, undefined);
  assert.equal(env.HOME, root);
  assert.equal(env.ZYMAIL_HOME, paths.zymailHome);

  const calls = [];
  const systemdLaunch = spawnDetachedWorker({
    nodeExecutable: process.execPath,
    candidateId: "a".repeat(64),
    paths,
    platform: "linux",
    spawnSyncImpl: (command, args, options) => {
      calls.push({ command, args, options });
      return { status: 0 };
    },
    spawn: assert.fail,
  });
  assert.equal(systemdLaunch.managedBySystemd, true);
  assert.equal(systemdLaunch.pid, null);
  assert.equal(calls[0].command, "systemd-run");
  assert.ok(calls[0].args.includes("--user"));
  assert.ok(calls[0].args.includes("--no-block"));

  let unrefCalled = false;
  const fallback = spawnDetachedWorker({
    nodeExecutable: process.execPath,
    candidateId: "a".repeat(64),
    paths,
    platform: "linux",
    spawnSyncImpl: () => ({ status: 1 }),
    spawn: (_cmd, _args, options) => {
      assert.equal(options.detached, true);
      assert.equal(options.env.NODE_OPTIONS, undefined);
      return { pid: 43210, unref: () => { unrefCalled = true; } };
    },
  });
  assert.equal(fallback.managedBySystemd, false);
  assert.equal(fallback.pid, 43210);
  assert.equal(unrefCalled, true);

  const onlineDir = join(paths.data, "online-update");
  await mkdir(onlineDir, { recursive: true });
  await writeFile(join(onlineDir, "apply-status.json"), JSON.stringify({
    schema_version: 1,
    candidate_id: "a".repeat(64),
    target_version: "1.19.0",
    state: "running",
    phase: "preparing",
    message: "正在启动后台更新…",
    started_at: new Date(now()).toISOString(),
    updated_at: new Date(now()).toISOString(),
    pid: null,
    error_code: null,
    job_id: null,
    resume_available: false,
    next_actions: [],
  }));
  assert.equal(readWebuiUpdateApplyStatus({ paths, now }).state, "running");
  assert.equal(readWebuiUpdateApplyStatus({ paths, now: () => now() + 30_000 }).state, "failed");

  const { spawnSync: realSpawnSync } = await import("node:child_process");
  const badWorker = realSpawnSync(process.execPath, ["src/update/worker.js", "--candidate", "bad"], {
    encoding: "utf8",
  });
  assert.equal(badWorker.status, 2);
});

test("the local setup page bootstraps its session without exposing setup writes cross-origin", async (t) => {
  const { app } = await buildFixture(t);
  const page = await app.inject({ url: "/setup", headers: { host: HOST, "sec-fetch-site": "none" } });
  assert.equal(page.statusCode, 200);
  assert.match(page.headers["content-security-policy"], /frame-ancestors 'none'/);
  const nonce = page.body.match(/<script nonce="([A-Za-z0-9_-]+)">/)?.[1];
  assert.ok(nonce);
  const origin = `http://${HOST}`;
  const common = { host: HOST, origin, "content-type": "application/json", "x-zymail-ui": "1", "sec-fetch-site": "same-origin" };
  const unauthorized = await app.inject({ url: "/api/install/setup", headers: common });
  assert.equal(unauthorized.statusCode, 401);
  const session = await app.inject({ method: "POST", url: "/api/local-session/bootstrap", headers: common, payload: { nonce } });
  assert.equal(session.statusCode, 200);
  const headers = { ...common, cookie: session.headers["set-cookie"].split(";", 1)[0] };
  const local = await app.inject({ url: "/api/install/setup", headers });
  assert.deepEqual(local.json(), { candidate_id: null, identity_ready: false, session_ready: false });
  const crossSite = await app.inject({
    method: "POST", url: "/api/install/setup/identity", headers: { ...headers, origin: "https://example.test" },
    payload: { name: "Fixture", email: "fixture@example.test" },
  });
  assert.equal(crossSite.statusCode, 403);
});
