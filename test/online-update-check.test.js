import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";

import { checkForUpdate, createUpdateCandidate, readUpdateStatus } from "../src/update/check.js";
import { startUpdateScheduler } from "../src/update/scheduler.js";

const day = 24 * 60 * 60 * 1000;
const start = Date.parse("2026-11-19T00:00:00Z");
const activeIdentity = { version: "1.18.1", build_id: `sha256:${"1".repeat(32)}` };
const config = { enabled: true, channel: "development", registry_url: "https://private.example/hidden" };
const index = {
  schema_version: 1,
  key_id: "test-key",
  issued_at: "2026-11-19T00:00:00Z",
  channel: config.channel,
  version: "1.19.0",
  build_id: `sha256:${"2".repeat(32)}`,
  source_revision: "0000000",
  minimum_source_version: "1.18.0",
  source_range: ">=1.18.0 <1.19.0",
  release_summary: "工作台支持检查更新。",
  artifacts: {
    application: { name: "zymail", version: "1.19.0", bytes: 1, sha256: "a".repeat(64) },
    macos_linux: { name: "@zymail-release/install-unix", version: "1.19.0", bytes: 1, sha256: "b".repeat(64),
      release_manifest_sha256: "e".repeat(64) },
    windows: { name: "@zymail-release/install-windows", version: "1.19.0", bytes: 1, sha256: "c".repeat(64),
      release_manifest_sha256: "f".repeat(64) },
  },
};
const signed = { index, indexSha256: "d".repeat(64) };

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "zymail-update-check-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = { data: join(root, "data") };
  return { root, paths, config, activeIdentity, now: () => start, discover: async () => signed, platform: "darwin" };
}

test("disabled and never checked states require no local state or registry request", async (t) => {
  const options = await fixture(t);
  const result = await checkForUpdate({ ...options, config: { ...config, enabled: false }, discover: assert.fail });
  assert.equal(result.status, "not_configured");
  assert.equal(readUpdateStatus({ ...options, channel: config.channel }).error.code, "UPDATE_CHECK_NOT_RUN");
  assert.deepEqual(await readdir(options.root), []);
});

test("any newer signed candidate is available regardless of source version", async (t) => {
  const options = await fixture(t);
  const result = await checkForUpdate(options);
  assert.equal(result.status, "available");
  assert.equal(result.current_version, "1.18.1");
  assert.equal(result.candidate.release_summary, index.release_summary);
  assert.equal(result.last_attempt_at, new Date(start).toISOString());
  assert.equal(result.last_success_at, result.last_attempt_at);
  assert.deepEqual(readUpdateStatus({ ...options, channel: config.channel }), result);

  const old = { ...activeIdentity, version: "1.17.9" };
  const older = await checkForUpdate({ ...options, activeIdentity: old });
  assert.equal(older.status, "available");
  assert.equal(older.candidate.minimum_source_version, "1.18.0");

  const current = await checkForUpdate({ ...options, activeIdentity: { version: index.version, build_id: index.build_id } });
  assert.equal(current.status, "up_to_date");
  assert.equal(current.candidate, null);
  const newer = await checkForUpdate({ ...options, activeIdentity: { version: "1.20.0", build_id: index.build_id } });
  assert.equal(newer.status, "up_to_date");

  const conflict = await checkForUpdate({ ...options, activeIdentity: { ...activeIdentity, version: index.version } });
  assert.equal(conflict.status, "check_failed");
  assert.equal(conflict.error.code, "UPDATE_BUILD_CONFLICT");
});

test("candidate IDs bind signing bytes, channel, active build and applicable artifact", () => {
  const options = { ...signed, activeIdentity, platform: "darwin" };
  const id = (overrides) => createUpdateCandidate({ ...options, ...overrides }).candidate_id;
  const original = id();
  assert.match(original, /^[a-f0-9]{64}$/);
  assert.equal(id({ platform: "linux" }), original);
  assert.notEqual(id({ platform: "win32" }), original);
  assert.notEqual(id({ indexSha256: "a".repeat(64) }), original);
  assert.notEqual(id({ index: { ...index, channel: "production" } }), original);
  assert.notEqual(id({ activeIdentity: { ...activeIdentity, build_id: index.build_id } }), original);
  const application = { ...index.artifacts.application, sha256: "f".repeat(64) };
  assert.notEqual(id({ index: { ...index, artifacts: { ...index.artifacts, application } } }), original);
  const windows = { ...index.artifacts.windows, sha256: "f".repeat(64) };
  const changedOtherPlatform = { ...index, artifacts: { ...index.artifacts, windows } };
  assert.equal(id({ index: changedOtherPlatform }), original);
  assert.notEqual(id({ index: changedOtherPlatform, platform: "win32" }), id({ platform: "win32" }));
});

test("an authentication failure hides the action and preserves a bounded result without private fields", async (t) => {
  const options = await fixture(t);
  const available = await checkForUpdate(options);
  const failed = await checkForUpdate({
    ...options,
    now: () => start + 1000,
    discover: async () => { throw Object.assign(new Error("password=private-secret /Users/private/npmrc"), {
      code: "UPDATE_REGISTRY_AUTH_REQUIRED", url: config.registry_url,
    }); },
  });
  assert.equal(failed.status, "check_failed");
  assert.equal(failed.error.code, "UPDATE_REGISTRY_AUTH_REQUIRED");
  assert.equal(failed.candidate, null);
  assert.deepEqual(failed.previous_candidate, available.candidate);
  assert.equal(failed.last_success_at, available.last_success_at);
  assert.notEqual(failed.last_attempt_at, available.last_attempt_at);
  const serialized = await readFile(join(options.paths.data, "update-status.json"), "utf8");
  assert.doesNotMatch(serialized, /private\.example|private-secret|npmrc|registry_url|artifacts/);
  assert.equal(readUpdateStatus({ ...options, channel: "production" }).last_attempt_at, null);
  assert.equal(readUpdateStatus({ ...options, activeIdentity: { ...activeIdentity, build_id: index.build_id }, channel: config.channel }).last_attempt_at, null);

  const restored = await checkForUpdate({ ...options, now: () => start + 2000 });
  assert.equal(restored.status, "available");
  assert.equal(restored.candidate.candidate_id, available.candidate.candidate_id);
  assert.equal(restored.previous_candidate, null);
});

test("a validly scoped cache cannot expose extra fields and an oversized or corrupt cache is ignored", async (t) => {
  const options = await fixture(t);
  const original = await checkForUpdate(options);
  const path = join(options.paths.data, "update-status.json");
  const raw = JSON.parse(await readFile(path, "utf8"));
  raw.registry_url = config.registry_url;
  raw.candidate.authorization = "private-token";
  await writeFile(path, JSON.stringify(raw));
  assert.deepEqual(readUpdateStatus({ ...options, channel: config.channel }), original);
  await writeFile(path, "x".repeat(128 * 1024));
  assert.equal(readUpdateStatus({ ...options, channel: config.channel }).last_attempt_at, null);
});

test("summary projection keeps bounded Unicode text and redacts credentials and registry addresses", async (t) => {
  const options = await fixture(t);
  const releaseSummary = `${"信".repeat(4070)} https://private.example/c password=p`;
  const result = await checkForUpdate({ ...options, discover: async () => ({
    ...signed, index: { ...index, release_summary: releaseSummary },
  }) });
  assert.equal(result.status, "check_failed");
  assert.equal(result.error.code, "UPDATE_INDEX_INVALID");
  const valid = await checkForUpdate({ ...options, discover: async () => ({
    ...signed, index: { ...index, release_summary: `${"信".repeat(4040)} https://private.example/c password=p` },
  }) });
  assert.equal(valid.status, "available");
  assert.match(valid.candidate.release_summary, /\[redacted URL\] password=\[redacted\]$/);
  assert.deepEqual(readUpdateStatus({ ...options, channel: config.channel }), valid);
});

test("the scheduler retries a network failure in fifteen minutes across restarts and then returns to daily checks", async (t) => {
  const options = await fixture(t);
  let time = start;
  let attempts = 0;
  const pending = new Map();
  const scheduleOptions = {
    ...options,
    now: () => time,
    async discover() {
      attempts++;
      if (attempts === 1) throw Object.assign(new Error("offline"), { code: "UPDATE_REGISTRY_NETWORK" });
      return signed;
    },
    setTimer(callback, delay) {
      const key = {};
      pending.set(key, { callback, delay });
      return key;
    },
    clearTimer: (key) => pending.delete(key),
  };
  async function tick(expectedDelay) {
    const [[key, { callback, delay }]] = pending;
    assert.equal(delay, expectedDelay);
    pending.delete(key);
    await callback();
  }

  const first = startUpdateScheduler(scheduleOptions);
  assert.equal(attempts, 0);
  time += 30_000;
  await tick(30_000);
  assert.equal(attempts, 1);
  const firstAttempt = time;
  first.stop();
  assert.equal(pending.size, 0);

  const minute = 60 * 1000;
  time += minute;
  const afterRestart = startUpdateScheduler(scheduleOptions);
  t.after(() => afterRestart.stop());
  time += 30_000;
  await tick(30_000);
  assert.equal(attempts, 1);
  time = firstAttempt + 15 * minute;
  await tick(14 * minute - 30_000);
  assert.equal(attempts, 2);
  assert.equal(readUpdateStatus({ ...options, channel: config.channel }).status, "available");
  assert.equal(pending.values().next().value.delay, day);
});

test("an automatic retry waits a day for credentials but a manual check can recover immediately", async (t) => {
  const options = await fixture(t);
  let attempts = 0;
  const discover = async () => {
    if (++attempts === 1) throw Object.assign(new Error("credentials"), { code: "UPDATE_REGISTRY_AUTH_REQUIRED" });
    return signed;
  };
  const initial = await checkForUpdate({ ...options, discover, trigger: "automatic" });
  assert.equal(initial.error.code, "UPDATE_REGISTRY_AUTH_REQUIRED");
  const later = { ...options, discover, now: () => start + day - 1 };
  assert.deepEqual(await checkForUpdate({ ...later, trigger: "automatic" }), initial);
  assert.equal(attempts, 1);
  assert.equal((await checkForUpdate(later)).status, "available");
  assert.equal(attempts, 2);
});

test("a different installed build or managed channel invalidates earlier attempt times", async (t) => {
  const options = await fixture(t);
  await checkForUpdate({ ...options, trigger: "automatic" });

  const reinstall = { ...activeIdentity, build_id: `sha256:${"3".repeat(32)}` };
  const afterReinstall = await checkForUpdate({ ...options, activeIdentity: reinstall, trigger: "automatic", now: () => start + 1000 });
  assert.equal(afterReinstall.status, "available");
  assert.equal(afterReinstall.last_attempt_at, new Date(start + 1000).toISOString());

  const afterChannelSwitch = await checkForUpdate({
    ...options, activeIdentity: reinstall, config: { ...config, channel: "production" }, trigger: "automatic", now: () => start + 2000,
    discover: async () => ({ ...signed, index: { ...index, channel: "production" } }),
  });
  assert.equal(afterChannelSwitch.channel, "production");
  assert.equal(afterChannelSwitch.last_attempt_at, new Date(start + 2000).toISOString());
});

test("closed gates pause before I/O and a gate closing mid-request prevents publication", async (t) => {
  const options = await fixture(t);
  let allowed = false;
  const canCheck = () => allowed;
  const paused = await checkForUpdate({ ...options, canCheck, discover: assert.fail });
  assert.equal(paused.error.code, "UPDATE_CHECK_PAUSED");
  assert.deepEqual(await readdir(options.root), []);

  allowed = true;
  const interrupted = await checkForUpdate({ ...options, canCheck, discover: async () => {
    allowed = false;
    return signed;
  } });
  assert.equal(interrupted.error.code, "UPDATE_CHECK_PAUSED");
  const cached = readUpdateStatus({ ...options, channel: config.channel });
  assert.equal(cached.last_attempt_at, new Date(start).toISOString());
  assert.equal(cached.last_success_at, null);
  assert.equal(cached.candidate, null);
});

test("stopping the scheduler aborts a pending discovery", { timeout: 5000 }, async (t) => {
  const options = await fixture(t);
  let begin;
  const started = new Promise((resolve) => { begin = resolve; });
  let aborted = false;
  let scheduled;
  const scheduler = startUpdateScheduler({
    ...options,
    setTimer(callback) { scheduled = callback; return 1; },
    clearTimer: () => {},
    discover: ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => { aborted = true; reject(signal.reason); }, { once: true });
      begin();
    }),
  });
  t.after(() => scheduler.stop());
  void scheduled();
  await started;
  await scheduler.stop();
  assert.equal(aborted, true);
  assert.equal(readUpdateStatus({ ...options, channel: config.channel }).candidate, null);
});

function startCheckWorker(t, options, trigger = "automatic") {
  const url = new URL("../src/update/check.js", import.meta.url);
  const workerCode = `
    import { once } from 'node:events';
    const { checkForUpdate } = await import(process.argv[1]);
    const [options, signed, start, trigger] = JSON.parse(process.argv[2]);
    const result = await checkForUpdate({ ...options, now: () => start, trigger, async discover() {
      process.send('checking');
      await once(process, 'message');
      return signed;
    } });
    process.send(result, () => process.disconnect());`;
  const worker = spawn(process.execPath, ["--input-type=module", "--no-warnings", "-e", workerCode, url.href,
    JSON.stringify([options, signed, start, trigger])], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => worker.kill());
  return { worker, exited: once(worker, "exit"), started: once(worker, "message") };
}

for (const [ownerTrigger, joiningTrigger] of [["automatic", "manual"], ["manual", "automatic"]]) {
  test(`a cross-process ${joiningTrigger} check joins a running ${ownerTrigger} check`, { timeout: 5000 }, async (t) => {
    const options = await fixture(t);
    const { worker, exited, started } = startCheckWorker(t, options, ownerTrigger);
    const [message] = await started;
    assert.equal(message, "checking");
    const pending = checkForUpdate({ ...options, trigger: joiningTrigger, now: () => start + 1000, discover: assert.fail });
    const owner = once(worker, "message");
    worker.send("finish");
    const [first] = await owner;
    assert.deepEqual(await pending, first);
    assert.deepEqual(await exited, [0, null]);
    assert.equal(first.status, "available");
  });
}

test("a killed checker releases its mutex and retains its automatic attempt time", { timeout: 5000 }, async (t) => {
  const options = await fixture(t);
  const { worker, exited, started } = startCheckWorker(t, options);
  await started;
  worker.kill();
  await exited;

  const afterCrash = await checkForUpdate({ ...options, trigger: "automatic", now: () => start + 1000 });
  assert.equal(afterCrash.error.code, "UPDATE_CHECK_INTERRUPTED");
  assert.equal(afterCrash.last_attempt_at, new Date(start).toISOString());
  assert.equal(afterCrash.last_success_at, null);
  const manual = await checkForUpdate({ ...options, now: () => start + 2000 });
  assert.equal(manual.status, "available");
  assert.equal(manual.last_success_at, new Date(start + 2000).toISOString());
});
