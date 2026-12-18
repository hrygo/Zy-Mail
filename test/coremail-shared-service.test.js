import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const suiteHome = realpathSync(mkdtempSync(join(tmpdir(), "coremail-shared-service-")));
process.env.ZYMAIL_HOME = join(suiteHome, "unused");
after(() => rmSync(suiteHome, { recursive: true, force: true }));
const { createSharedService, SHARED_SERVICE_DIRECTORY } = await import("../src/managed/shared-service.js");
const { callSharedService, CONTROL_HELLO_PATH } = await import("../src/managed/shared-channel.js");

function owner(host) {
  return { host_installation_id: host.repeat(40), profile_id: "default", session_id: "session-" + host, generation: 1 };
}

function request(host, id, options = {}) {
  return {
    owner: owner(host), request_id: id, kind: "connection", lease_ms: 15_000,
    timeout_ms: process.platform === "win32" ? 5_000 : 750, ...options,
  };
}

function fixture() {
  const dir = mkdtempSync(join(suiteHome, "test-"));
  const dataHome = join(dir, "product");
  mkdirSync(dataHome, { mode: 0o700 });
  const installation = { storeId: randomUUID(), dataHome, runtimeId: "a".repeat(64) };
  const exited = new Set();
  const launchCalls = [];
  let clock = 10_000;
  let service;
  const options = {
    installation, clock: () => clock, isProcessGone: pid => exited.has(pid),
    launch: ticket => { launchCalls.push(ticket); return 10_000 + launchCalls.length; },
  };
  service = createSharedService(options);
  return {
    installation, service, launchCalls,
    peer: () => createSharedService(options),
    tick: by => { clock += by; },
    register(mode, pid, instanceId) {
      const runtime = service.enterRuntime({ mode, pid, instanceId });
      return {
        ...runtime,
        finish(code) { runtime.exit(code); exited.add(pid); },
        leaveListenerClosed() { exited.add(pid); },
      };
    },
  };
}

async function waitForStart(launchCalls) {
  for (let tryWhile = 0; tryWhile < 40; tryWhile += 1) {
    const ticket = launchCalls[0];
    if (ticket) return ticket;
    await delay(10);
  }
  assert.fail("no Coremail startup ticket was recorded");
}

test("two distinct host installations reuse the native generation and release holds independently", async () => {
  const f = fixture();
  const native = f.register("standalone", 9000);
  try {
    native.ready();
    const alpha = request("a", "first");
    const beta = request("b", "second");
    const peer = f.peer();
    const [left, duplicate, right] = await Promise.all([
      f.service.acquireService(alpha), peer.acquireService(alpha), peer.acquireService(beta),
    ]);
    assert.equal(left.instance_id, native.instanceId);
    assert.deepEqual(duplicate, left);
    assert.equal(right.instance_id, left.instance_id);
    assert.equal(left.store_id, f.installation.storeId);
    assert.equal(left.service_mode, "standalone");
    assert.equal(f.service.readServiceStatus().holders, 2);
    assert.deepEqual(f.launchCalls, []);
    assert.deepEqual(await f.service.releaseService(alpha), { stop_state: "still_in_use", revoked: true });
    assert.deepEqual(await peer.releaseService(beta), { stop_state: "still_in_use", revoked: true });
    assert.equal(f.service.readServiceStatus().state, "running");
    assert.equal(f.service.readServiceStatus().holders, 0);
    assert.equal(native.shouldStop(), false);
  } finally { native.finish(); }
});

test("two profiles reuse the native generation after temporary SQLite write contention", async () => {
  const f = fixture();
  const native = f.register("standalone", 9000);
  native.ready();
  const database = new DatabaseSync(join(f.installation.dataHome, SHARED_SERVICE_DIRECTORY, "shared-state.sqlite3"));
  database.exec("BEGIN IMMEDIATE");
  const unlock = delay(450).then(() => database.close());
  try {
    const peer = f.peer();
    const shared = await Promise.all([
      f.service.acquireService(request("a", "first", { timeout_ms: 3000 })),
      peer.acquireService(request("b", "second", { timeout_ms: 3000 })),
    ]);
    assert.deepEqual(shared.map(result => result.instance_id), [native.instanceId, native.instanceId]);
    assert.equal(f.service.readServiceStatus().holders, 2);
    assert.deepEqual(f.launchCalls, []);
  } finally {
    await unlock;
    native.finish();
  }
});

test("the last on-demand release distinguishes listener closure from actual process exit", async () => {
  const f = fixture();
  const alpha = request("a", "first");
  const beta = request("b", "second");
  const peer = f.peer();
  const active = [f.service.acquireService(alpha), peer.acquireService(beta)];
  const ticket = await waitForStart(f.launchCalls);
  assert.equal(f.launchCalls.length, 1);
  const worker = f.register("on_demand", 10001, ticket.instance_id);
  try {
    worker.ready();
    assert.deepEqual((await Promise.all(active)).map(result => result.instance_id), [ticket.instance_id, ticket.instance_id]);
    assert.deepEqual(await f.service.releaseService(alpha), { stop_state: "still_in_use", revoked: true });
    assert.equal(worker.shouldStop(), false);
    assert.deepEqual(await peer.releaseService({ ...beta, timeout_ms: 35 }), { stop_state: "stopping", revoked: true });
    assert.equal(worker.shouldStop(), true);
    worker.exit();
    assert.deepEqual(await peer.releaseService({ ...beta, timeout_ms: 35 }), { stop_state: "stopping", revoked: true });
    worker.leaveListenerClosed();
    assert.deepEqual(await peer.releaseService(beta), { stop_state: "stopped", revoked: true });
  } finally { worker.finish(); }
});

test("a timed out request and an explicitly canceled request cannot receive a late activation", async () => {
  const f = fixture();
  const alpha = request("a", "survives");
  const beta = request("b", "times-out", { timeout_ms: 35 });
  const canceled = request("c", "canceled");
  const attempt = new AbortController();
  const surviving = f.service.acquireService(alpha);
  const timed = assert.rejects(f.service.acquireService(beta), { code: "MANAGED_TIMEOUT" });
  const aborted = assert.rejects(f.service.acquireService(canceled, attempt.signal), { code: "MANAGED_CANCELED" });
  const ticket = await waitForStart(f.launchCalls);
  attempt.abort();
  await Promise.all([timed, aborted]);
  const worker = f.register("on_demand", 10001, ticket.instance_id);
  try {
    worker.ready();
    assert.equal((await surviving).instance_id, ticket.instance_id);
    await assert.rejects(f.service.acquireService(beta), { code: "MANAGED_REQUEST_REVOKED" });
    await assert.rejects(f.service.acquireService(canceled), { code: "MANAGED_REQUEST_REVOKED" });
    assert.equal(f.service.readServiceStatus().holders, 1);
  } finally { worker.finish(); }
});

test("setup expires without claiming the native mode; a tainted runtime keeps its failure reason", async () => {
  const f = fixture();
  const setup = request("a", "setup", { kind: "setup" });
  const result = f.service.acquireService(setup);
  const ticket = await waitForStart(f.launchCalls);
  const worker = f.register("on_demand", 10001, ticket.instance_id);
  try {
    worker.ready();
    const started = await result;
    assert.equal(started.expires_at, 10_000 + 5 * 60_000);
    assert.equal(f.service.readServiceStatus().connection_holders, 0);
    f.tick(5 * 60_000);
    assert.equal(worker.shouldStop(), true);
  } finally { worker.finish(); }

  const bad = fixture();
  const attempt = assert.rejects(bad.service.acquireService(request("b", "bad-release")),
    { code: "MANAGED_INSTALLED_RUNTIME_CHANGED" });
  const launch = await waitForStart(bad.launchCalls);
  const tainted = bad.register("on_demand", 10001, launch.instance_id);
  tainted.finish("MANAGED_INSTALLED_RUNTIME_CHANGED");
  await attempt;
});


test("the actual loopback service authenticates the instance and shuts down after the final host release", async () => {
  const user = mkdtempSync(join(suiteHome, "actual-"));
  const dataHome = join(user, "product");
  const dist = join(user, "dist");
  mkdirSync(dataHome, { mode: 0o700 });
  mkdirSync(dist);
  writeFileSync(join(dist, "index.html"), "<!doctype html><html><head></head></html>");
  const installation = { storeId: randomUUID(), dataHome, runtimeId: "b".repeat(64) };
  const entry = fileURLToPath(new URL("./helpers/coremail-shared-service-child.js", import.meta.url));
  let child;
  let workerExited;
  let received;
  let childFailure;
  const service = createSharedService({ installation, launch({ instance_id }) {
    child = fork(entry, [dist, instance_id, JSON.stringify(installation), "allow-synthetic-mail"], {
      // Run the service entry without the parent's Node test runner flags.
      execArgv: [],
      env: { ...process.env, HOME: user, USERPROFILE: user, LOCALAPPDATA: join(user, "local"),
        ZYMAIL_HOME: dataHome, ZYMAIL_NO_CONFIG_WARNING: "1" },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-1200); });
    workerExited = once(child, "close").then(result => {
      if (result[0] !== 0) childFailure = stderr;
      return result;
    });
    received = once(child, "message");
    return child.pid;
  } });
  const message = request("a", "actual", { timeout_ms: 10_000, lease_ms: 30_000 });
  const peer = createSharedService({ installation });
  const other = request("b", "other", { timeout_ms: 10_000, lease_ms: 30_000 });
  let unrelated;
  try {
    let first;
    try { first = await service.acquireService(message); }
    catch (error) { throw new Error("shared fixture failed to start: " + (childFailure ?? error.code), { cause: error }); }
    const [{ port }] = await received;
    assert.equal((await peer.acquireService(other)).instance_id, first.instance_id);
    const schedulerLog = join(dataHome, "fixture-scheduler.log");
    assert.equal(existsSync(schedulerLog), false);
    const sample = { installation, instanceId: first.instance_id, method: "health" };
    assert.deepEqual(await callSharedService(sample), {
      state: "running", store_id: installation.storeId, instance_id: first.instance_id, service_mode: "on_demand",
    });

    const requests = [];
    unrelated = createServer((incoming, response) => {
      requests.push(incoming.url);
      incoming.resume();
      response.setHeader("Content-Type", "application/json");
      response.end("{}");
    });
    unrelated.listen(0, "127.0.0.1");
    await once(unrelated, "listening");
    const listener = join(dataHome, ".coremail-service", "listener.json");
    const saved = readFileSync(listener, "utf8");
    try {
      writeFileSync(listener, JSON.stringify({ ...JSON.parse(saved), port: unrelated.address().port }));
      await assert.rejects(callSharedService({ ...sample, value: { sample: "operation input" } }),
        { code: "MANAGED_SERVICE_UNVERIFIED" });
      assert.deepEqual(requests, [CONTROL_HELLO_PATH]);
    } finally { writeFileSync(listener, saved); }

    const useChannel = (method, value) => callSharedService({ ...sample, method, value });
    const setupRequest = { ...message, request_id: "local-consent", kind: "setup" };
    await service.acquireService(setupRequest);
    await assert.rejects(useChannel("issue_grant", { owner: message.owner, request_id: message.request_id }),
      { code: "MANAGED_CONSENT_REQUIRED" });
    const setup = await useChannel("issue_setup", { owner: setupRequest.owner, request_id: setupRequest.request_id });
    const origin = "http://127.0.0.1:" + port;
    const page = await fetch(origin + "/coremail/connect");
    const token = (await page.text()).match(/<script nonce="([^"]+)">/u)?.[1];
    assert.ok(token);
    function submit(path, body, cookie, fromOrigin = origin) {
      return fetch(origin + path, { method: "POST",
        headers: { origin: fromOrigin, "sec-fetch-site": "same-origin", "x-zymail-ui": "1", "content-type": "application/json",
          ...(cookie && { cookie }) },
        body: JSON.stringify(body),
      });
    }
    const approvePath = "/api/coremail-connections/approve";
    const approvalBody = { token: setup.token };
    assert.equal((await submit(approvePath, approvalBody)).status, 401);
    const bootstrap = await submit("/api/local-session/bootstrap", { nonce: token });
    assert.equal(bootstrap.status, 200);
    const cookie = bootstrap.headers.get("set-cookie").split(";")[0];
    assert.equal((await submit(approvePath, approvalBody, cookie, "https://example.invalid")).status, 403);
    assert.equal((await submit(approvePath, approvalBody, cookie)).status, 200);
    assert.equal((await submit(approvePath, approvalBody, cookie)).status, 409);
    const { grant } = await useChannel("issue_grant", { owner: message.owner, request_id: message.request_id });
    const previousInstance = { ...sample, instanceId: randomUUID() };
    await assert.rejects(callSharedService({ ...previousInstance, method: "operate",
      value: { owner: message.owner, grant, operation: "status" } }), { code: "MANAGED_GRANT_REQUIRED" });
    await assert.rejects(callSharedService(previousInstance), { code: "MANAGED_SERVICE_UNVERIFIED" });
    const summary = await useChannel("operate", { owner: message.owner, grant, operation: "search", query: "fixture approval" });
    assert.deepEqual(summary.matches.map(item => item.subject), ["Shared fixture approval"]);
    for (let tick = 0; tick < 100
      && (!existsSync(schedulerLog) || readFileSync(schedulerLog, "utf8") !== "start\n"); tick += 1) await delay(30);
    assert.equal(readFileSync(schedulerLog, "utf8"), "start\n");
    assert.equal((await service.releaseService(setupRequest)).stop_state, "still_in_use");
    assert.equal((await service.releaseService(message)).stop_state, "still_in_use");
    await assert.rejects(useChannel("operate", { owner: message.owner, grant, operation: "status" }), { code: "MANAGED_GRANT_REQUIRED" });
    assert.equal((await callSharedService(sample)).state, "running");
    assert.deepEqual(await peer.releaseService(other), { stop_state: "stopped", revoked: true });
    const exit = await workerExited;
    assert.deepEqual(exit, [0, null], childFailure);
    assert.equal(readFileSync(schedulerLog, "utf8"), "start\nstop\n");
    await assert.rejects(fetch("http://127.0.0.1:" + port + "/api/health", { signal: AbortSignal.timeout(1000) }));
  } finally {
    if (unrelated) await new Promise(resolve => unrelated.close(resolve));
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await workerExited;
    }
  }
});

test("native startup stops a setup workbench that holds the writer lock without an instance", async () => {
  const f = fixture();
  const { acquireWorkerLock } = await import("../src/managed/local-store.js");
  const controlRoot = join(f.installation.dataHome, SHARED_SERVICE_DIRECTORY);
  mkdirSync(controlRoot, { mode: 0o700 });
  let release = acquireWorkerLock(controlRoot);
  assert.equal(typeof release, "function");
  const events = [];
  try {
    await f.service.withNativeStart(() => events.push("start"), {
      stopUntrackedNative: () => {
        assert.equal(f.service.readServiceStatus().state, "maintenance");
        events.push("stop");
        release();
        release = null;
      },
    });
    assert.deepEqual(events, ["stop", "start"]);
  } finally {
    release?.();
  }
});

test("native startup drains the on-demand generation before the service manager starts", async () => {
  const f = fixture();
  const first = request("a", "original");
  const acquired = f.service.acquireService(first);
  const ticket = await waitForStart(f.launchCalls);
  const worker = f.register("on_demand", 10001, ticket.instance_id);
  let native;
  let managerCalled = false;
  try {
    worker.ready();
    await acquired;
    const switching = f.service.withNativeStart(() => {
      managerCalled = true;
      native = f.register("standalone", 9000);
      native.ready();
    });
    assert.equal(f.service.readServiceStatus().state, "maintenance");
    assert.equal(worker.shouldStop(), true);
    await assert.rejects(f.peer().acquireService(request("b", "during-handoff")), { code: "MANAGED_MAINTENANCE" });
    worker.exit();
    const release = f.service.releaseService(first);
    await delay(30);
    assert.equal(managerCalled, false);
    worker.leaveListenerClosed();
    assert.deepEqual(await release, { stop_state: "stopped", revoked: true });
    await switching;
    const next = request("a", "after-handoff");
    const renewed = await f.peer().acquireService(next);
    assert.equal(renewed.store_id, f.installation.storeId);
    assert.notEqual(renewed.instance_id, ticket.instance_id);
    assert.equal(renewed.service_mode, "standalone");
    assert.equal((await f.service.releaseService(next)).stop_state, "still_in_use");
    assert.equal(native.shouldStop(), false);
  } finally {
    worker.finish();
    native?.finish();
  }
});
