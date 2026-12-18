import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { createFixtureWorkspace, removeFixtureWorkspace, startProbeFixture } from "./helpers/coremail-managed-fixture.js";

const workspace = createFixtureWorkspace();
const { root, home, productHome, dshHome, trustDir } = workspace;
const managed = join(dshHome, "coremail-managed-v1");
process.env.HOME = home;
process.env.ZYMAIL_HOME = productHome;
const env = { ...process.env, ...workspace.env };
const cli = fileURLToPath(new URL("../scripts/coremail-managed.js", import.meta.url));
const protocol = "coremail-managed-v1";
const web = { profile_id: "web", session_id: "host-web", generation: 1 };
const desktop = { profile_id: "desktop", session_id: "host-desktop", generation: 1 };
const { acquireWorkerLock, processGone } = await import("../src/managed/local-store.js");

function run(action, request, options = {}) {
  const args = options.args ?? [action, "--stdin-json", "--agent-json"];
  const child = spawn(process.execPath, [cli, ...args], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
  child.stderr.resume();
  child.stdin.on("error", () => {});
  if (!options.holdStdin) child.stdin.end(JSON.stringify({ protocol, ...request }));
  return { child, result: once(child, "close").then(([exitCode, signal]) => ({ exitCode, signal, value: output ? JSON.parse(output) : null })) };
}

async function call(action, request, code = "OK") {
  const { exitCode, value } = await run(action, request).result;
  assert.equal(value?.code, code, value?.message);
  assert.equal(exitCode, code === "OK" ? 0 : value.retryable ? 1 : 2);
  assert.equal(value.schema_version, 1);
  assert.equal(value.data.protocol, protocol);
  return value;
}

async function until(predicate, timeoutMs = 3500) {
  const end = Date.now() + timeoutMs;
  while (!await predicate()) {
    if (Date.now() >= end) return false;
    await delay(50);
  }
  return true;
}

test("offline Coremail fixture through the versioned CLI and an actual shared worker", { timeout: 60_000 }, async t => {
  let probe;
  const pids = new Set();
  t.after(async () => {
    await probe?.close();
    removeFixtureWorkspace(root);
    assert.equal(await until(() => [...pids].every(processGone)), true);
  });
  probe = await startProbeFixture(workspace);
  const { signer, enterprise, tls, origin, profile, material, writeEnvelope } = probe;

  const wrongProtocol = await run("status", { protocol: "unknown" }).result;
  assert.equal(wrongProtocol.value.code, "MANAGED_PROTOCOL_UNSUPPORTED");
  const extra = await run("status", {}, { args: ["status", "--stdin-json", "--agent-json", "--agent-json"] }).result;
  assert.equal(extra.value.code, "INPUT_INVALID");
  for (const [name, options, expected] of [
    ["invalid-bundle", { corrupt: true }, "MANAGED_PACKAGE_INVALID"],
    ["wrong-target", { target: "other-target" }, "MANAGED_TARGET_MISMATCH"],
    ["wrong-profile-signer", { profileSigner: signer.privateKey }, "MANAGED_PROFILE_UNTRUSTED"],
    ["wrong-probe-origin", { profile: { ...profile, probe_url: "https://different.example.invalid/probe" } }, "MANAGED_PROFILE_INVALID"],
  ]) await call("prepare", { materials_dir: material(name, "1.2.3", options) }, expected);
  assert.equal(existsSync(managed), false);
  assert.equal(probe.requestCount, 0);

  const firstDir = material("first-ready", "1.2.3");
  const generated = join(firstDir, "enterprise-profile.json");
  rmSync(generated);
  writeFileSync(join(firstDir, "fixture-product.json"), JSON.stringify(profile.product_profile));
  const profileTool = fileURLToPath(new URL("../scripts/coremail-managed-profile.js", import.meta.url));
  const receipt = execFileSync(process.execPath, [profileTool, join(firstDir, "fixture-product.json"), join(firstDir, "recipient-policy.json"),
    join(trustDir, "enterprise.pem"), generated], {
    env: { ...env, COREMAIL_FORGE_PROBE_URL: profile.probe_url }, input: enterprise.privateKey.export({ type: "pkcs8", format: "pem" }),
  }).toString("utf8");
  assert.equal(JSON.parse(receipt).status, "signed");
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(generated, "utf8")).payload, "expected_json"), false);
  assert.equal(receipt.includes(origin), false);
  const [first, duplicate] = await Promise.all([call("prepare", { materials_dir: firstDir }), call("prepare", { materials_dir: firstDir })]);
  assert.equal(first.data.installation.install_id, duplicate.data.installation.install_id);
  assert.deepEqual([first.data.reused, duplicate.data.reused].sort(), [false, true]);
  const install = { version: first.data.installation.version, install_id: first.data.installation.install_id };
  const preparedPath = join(managed, "versions", install.version);
  const stagedCli = join(preparedPath, "node_modules", "zymail", "bin", "zy-mail.js");
  const stagedBytes = readFileSync(stagedCli);
  writeFileSync(stagedCli, "altered synthetic contents");
  await call("prepare", { materials_dir: firstDir }, "MANAGED_INSTALL_CHANGED");
  writeFileSync(stagedCli, stagedBytes);
  await call("prepare", { materials_dir: material("same-version-different-digest", "1.2.3", { content: "other" }) }, "MANAGED_INSTALL_CONFLICT");
  const initial = await call("status", { install });
  assert.equal(initial.data.state, "stopped");
  assert.equal(initial.side_effects.local_write, false);
  assert.equal(probe.requestCount, 0);
  assert.deepEqual(readdirSync(dshHome), ["coremail-managed-v1"]);
  assert.deepEqual(readdirSync(managed), ["versions"]);
  assert.deepEqual(readdirSync(productHome), []);
  assert.equal(existsSync(env.PLAYWRIGHT_BROWSERS_PATH), false);

  probe.setMode("ready");
  await call("probe", { install, owner: web }, "MANAGED_PROBE_RESPONSE");
  probe.setMode("empty-page");
  await call("probe", { install, owner: web }, "MANAGED_PROBE_RESPONSE");
  probe.setMode("redirect");
  await call("probe", { install, owner: web }, "MANAGED_PROBE_REDIRECT");
  probe.setMode("offline");
  await call("probe", { install, owner: web }, "MANAGED_PROBE_UNREACHABLE");
  probe.setMode("portal");
  rmSync(tls.certPath);
  await call("probe", { install, owner: web }, "MANAGED_PROBE_TLS");
  writeFileSync(tls.certPath, tls.cert);
  probe.setMode("hold");
  await call("probe", { install, owner: web, timeout_ms: 200 }, "MANAGED_TIMEOUT");
  if (process.platform !== "win32") {
    const before = probe.requestCount;
    const canceled = run("probe", { install, owner: web });
    assert.equal(await until(() => probe.requestCount > before), true);
    canceled.child.kill("SIGTERM");
    assert.equal((await canceled.result).value.code, "MANAGED_CANCELED");
  }
  assert.equal(existsSync(join(managed, "leases.sqlite3")), false);
  probe.setMode("portal");
  const makeRequest = async (owner, request_id, reference = install, lease_ms = 8000) => ({
    install: reference, owner, request_id, lease_ms, proof: (await call("probe", { install: reference, owner })).data.proof,
  });
  const revoke = ({ install: reference, owner, request_id }) => call("deactivate", {
    install: reference, owner, activation_request_id: request_id,
  });
  const canceled = await makeRequest(web, "before-start");
  await revoke(canceled);
  await call("activate", canceled, "MANAGED_REQUEST_REVOKED");
  const other = (await call("prepare", { materials_dir: material("second-version", "1.2.4") })).data.installation;
  const webStart = await makeRequest(web, "start-web");
  const desktopStart = await makeRequest(desktop, "start-desktop");
  const [webOne, webRepeat, desktopOne] = (await Promise.all([
    call("activate", webStart), call("activate", webStart), call("activate", desktopStart),
  ])).map(value => value.data);
  pids.add(webOne.instance.pid);
  assert.equal(webOne.grant, webRepeat.grant);
  assert.equal(webOne.instance.id, desktopOne.instance.id);
  assert.equal(webOne.instance.pid, desktopOne.instance.pid);
  assert.equal(webOne.health, "healthy");
  assert.equal(webOne.mailbox, "login_required");
  assert.equal((await call("status", { install, owner: web, activation_request_id: webStart.request_id })).data.request, "held");
  const endpoint = `http://127.0.0.1:${webOne.instance.port}/managed/resource`;
  const access = async grant => (await fetch(endpoint, { headers: { Authorization: `Bearer ${grant}` } })).status;
  assert.equal(await access(webOne.grant), 200);
  assert.equal(await access(desktopOne.grant), 200);
  const otherRef = { install_id: other.install_id, version: other.version };
  probe.setMode("portal");
  await call("probe", { install: otherRef, owner: web }, "MANAGED_PROBE_RESPONSE");
  probe.setMode("ready");
  await call("activate", await makeRequest(web, "wrong-version", otherRef), "MANAGED_INSTANCE_CONFLICT");
  probe.setMode("portal");
  assert.equal((await revoke(webStart)).data.stopped, false);
  assert.equal(await access(webOne.grant), 403);
  assert.equal(await access(desktopOne.grant), 200);
  const webAgainRequest = await makeRequest(web, "start-web-again");
  const webAgain = (await call("activate", webAgainRequest)).data;
  assert.notEqual(webAgain.grant, webOne.grant);
  await revoke(webStart);
  assert.equal(await access(webOne.grant), 403);
  assert.equal(await access(webAgain.grant), 200);
  const partial = await makeRequest({ ...web, generation: 2 }, "partial-mount");
  const partialGrant = (await call("activate", partial)).data.grant;
  assert.equal(await access(partialGrant), 200);
  // The synthetic host aborts after registering its first resource.
  await revoke(partial);
  assert.equal(await access(partialGrant), 403);
  assert.equal(await access(webAgain.grant), 200);
  assert.equal((await revoke(desktopStart)).data.stopped, false);
  const stopped = (await revoke(webAgainRequest)).data;
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.last_exit.instance_id, webOne.instance.id);
  assert.equal(processGone(webOne.instance.pid), true);
  assert.deepEqual((await revoke(webAgainRequest)).data.last_exit, stopped.last_exit);
  await assert.rejects(fetch(endpoint));

  const expires = await makeRequest(web, "host-without-release", install, 2300);
  const host = spawn(process.execPath, ["--input-type=module", "-e", `
    import {spawnSync} from 'node:child_process';
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const result = spawnSync(process.execPath, [process.argv[1], 'activate','--stdin-json','--agent-json'], {input:Buffer.concat(chunks)});
    process.stdout.write(result.stdout);
    if (result.status === 0) setInterval(() => {}, 1000);
  `, cli], { env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const hostClosed = once(host, "close");
  const hostOutput = once(host.stdout, "data");
  host.stdin.end(JSON.stringify({ protocol, ...expires }));
  const [raw] = await hostOutput;
  const crash = JSON.parse(raw).data;
  pids.add(crash.instance.pid);
  host.kill("SIGKILL");
  await hostClosed;
  assert.equal(await until(async () => (await call("status", { install })).data.last_exit?.instance_id === crash.instance.id), true);
  assert.equal(await until(() => processGone(crash.instance.pid)), true);
  assert.equal((await call("status", { install, owner: web, activation_request_id: expires.request_id })).data.request, "revoked");

  const original = readFileSync(join(preparedPath, "enterprise-profile.json"));
  writeEnvelope(join(preparedPath, "enterprise-profile.json"), { ...profile, probe_url: `${origin}/different` }, enterprise.privateKey);
  await call("activate", expires, "MANAGED_INSTALL_CHANGED");
  writeFileSync(join(preparedPath, "enterprise-profile.json"), original);
  if (process.platform !== "win32") {
    const delayed = await makeRequest(web, "timed-out-start");
    const blockWorker = acquireWorkerLock(managed);
    try {
      const late = await call("activate", { ...delayed, timeout_ms: 150 }, "MANAGED_TIMEOUT");
      assert.equal(late.next_action.code, "MANAGED_RECONCILE_REQUEST");
      assert.equal((await call("status", { install, owner: web, activation_request_id: delayed.request_id })).data.request, "pending");
    } finally { blockWorker(); }
    await call("deactivate", { install, owner: web, activation_request_id: delayed.request_id }, "MANAGED_STOP_UNCONFIRMED");
    await call("activate", delayed, "MANAGED_REQUEST_REVOKED");
  }
  assert.equal(probe.anonymous, true);
  assert.deepEqual(readdirSync(productHome), []);
});
