import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import { managedHostContext } from "./helpers/coremail-managed-dsh-context.js";
import { createFixtureWorkspace, removeFixtureWorkspace, startProbeFixture } from "./helpers/coremail-managed-fixture.js";
import { nativeDshClient, nativeDshFixture } from "./helpers/coremail-managed-native-dsh.js";

const cli = fileURLToPath(new URL("../scripts/coremail-managed.js", import.meta.url));
const protocol = "coremail-managed-v1";
const fixtureRevision = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: new URL("../", import.meta.url), encoding: "utf8",
}).trim();
const fixtureVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const supportedTarget = ["darwin-arm64", "win32-x64", "win32-arm64", "linux-x64", "linux-arm64"]
  .includes(`${process.platform}-${process.arch}`);
const skip = !supportedTarget ? "No Forge closure for this target" : false;

function control(env, action, input) {
  const child = spawn(process.execPath, [cli, action, "--stdin-json", "--agent-json"], {
    env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
  });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify({ protocol, ...input }));
  return once(child, "close").then(([exit]) => ({ exit, value: JSON.parse(output) }));
}

function hostRequest(context, url, headers = {}, method = "GET") {
  const handler = context.slots.get("route")?.handler;
  if (!handler) return Promise.resolve(new Response(null, { status: 404 }));
  return new Promise((resolve, reject) => {
    const resultHeaders = new Headers();
    const res = {
      setHeader(name, value) { resultHeaders.set(name, value); },
      end(body) { resolve(new Response(body, { status: this.statusCode, headers: resultHeaders })); },
    };
    handler({ url, method, headers: { "x-test-connection": "ok", ...headers } }, res).catch(reject);
  });
}

async function loadBoundClient(context, mount) {
  const response = await hostRequest(context, mount.client_url);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /application\/javascript/);
  let client;
  const responses = [];
  runInNewContext(await response.text(), {
    window: { __ModuleLoader__: { load({ id, factory }) {
      assert.equal(id, "dsh-coremail");
      client = factory(() => ({ createElement() {} }));
    } } },
    Headers, Response, AbortController, URL, setTimeout, clearTimeout,
    fetch: async (url, options) => {
      const answer = await hostRequest(context, url, Object.fromEntries(options.headers), options.method ?? "GET");
      responses.push(answer.status);
      return answer;
    },
  }, { timeout: 1000 });
  assert.equal(client.name, "dsh-mail");
  return { api: client.__test, responses };
}

async function waitUntil(predicate, timeout = 5000) {
  const expires = Date.now() + timeout;
  do {
    if (await predicate()) return true;
    await delay(50);
  } while (Date.now() < expires);
  return false;
}

test("signed current runtime and dsh-mail share a worker while each entry enforces the current grant", { skip, timeout: 140_000 }, async t => {
  const workspace = createFixtureWorkspace();
  const { root, dshHome, trustDir, productHome } = workspace;
  const env = { ...process.env, ...workspace.env, TMPDIR: root, TEMP: root, TMP: root, COREMAIL_MANAGED_FIXTURE: "release" };
  Object.assign(process.env, { HOME: workspace.home, ZYMAIL_HOME: productHome, TMPDIR: root, TEMP: root, TMP: root });
  const { processGone, useLeaseState } = await import("../src/managed/local-store.js");
  const { buildManagedReleaseFixture } = await import("./helpers/coremail-managed-release-fixture.js");
  const managed = join(dshHome, "coremail-managed-v1");
  const mounted = [];
  const nativeHosts = [];
  const pids = new Set();
  const mailbox = { sid: "synthetic-sid", cookieString: "fixture_cookie=synthetic", savedAt: new Date().toISOString() };
  let probe, browser, nextMailboxReply;
  t.after(async () => {
    try {
      const cleanup = await Promise.allSettled([
        ...mounted.map(item => item.dispose()),
        ...nativeHosts.map(host => host.stop()),
        browser?.close(),
      ]);
      const running = useLeaseState(managed, {}, state => state.instance?.pid);
      if (running) pids.add(running);
      rmSync(join(trustDir, "release.pem"), { force: true });
      const stopped = await waitUntil(() => [...pids].every(processGone));
      await probe?.close();
      assert.equal(stopped, true, "isolated Coremail worker must exit");
      assert.ok(cleanup.every(result => result.status === "fulfilled"), "isolated DSH mounts must close");
    } finally {
      removeFixtureWorkspace(root);
    }
  });
  probe = await startProbeFixture(workspace, {
    mailbox,
    beforeMailboxReply() {
      if (!nextMailboxReply) return;
      const gate = nextMailboxReply;
      nextMailboxReply = undefined;
      gate.entered.resolve();
      return gate.release.promise;
    },
  });
  const { materials, envelope } = await buildManagedReleaseFixture({
    root, trustDir, releaseKeys: probe.signer, sourceRevision: fixtureRevision, version: fixtureVersion,
  });
  assert.equal(envelope.payload.release.version, fixtureVersion);
  assert.equal(envelope.payload.release.source_revision, fixtureRevision);
  assert.equal(envelope.payload.spec.evidence, "synthetic");
  const signedProfile = probe.material("signed-profile", fixtureVersion);
  for (const file of ["enterprise-profile.json", "recipient-policy.json"]) copyFileSync(join(signedProfile, file), join(materials, file));
  const unsupported = await control({ ...env, COREMAIL_MANAGED_FIXTURE: "" }, "prepare", { materials_dir: materials });
  assert.equal(unsupported.value.code, "MANAGED_RELEASE_CLOSURE_REQUIRED");
  assert.equal(existsSync(managed), false);

  async function call(action, input, expected = "OK") {
    const { exit, value } = await control(env, action, input);
    assert.equal(value.code, expected, `${action}: ${value.message}`);
    assert.equal(exit, expected === "OK" ? 0 : value.retryable ? 1 : 2);
    return value.data;
  }
  const prepared = await call("prepare", { materials_dir: materials });
  const install = { version: prepared.installation.version, install_id: prepared.installation.install_id };
  assert.equal(prepared.installation.evidence, "synthetic");
  assert.equal(probe.requestCount + probe.mailboxCount, 0);
  assert.equal(existsSync(join(managed, "data")), false);
  assert.equal((await call("status", { install })).state, "stopped");

  const web = { profile_id: "web", session_id: randomUUID(), generation: 1 };
  const desktop = { profile_id: "desktop", session_id: randomUUID(), generation: 1 };
  const request = async (owner, request_id) => ({ install, owner, request_id, lease_ms: 120_000,
    timeout_ms: 10_000, proof: (await call("probe", { install, owner })).proof });
  const revoke = ({ owner, request_id }) => call("deactivate", { install, owner, activation_request_id: request_id });
  const file = join(managed, "versions", install.version, "node_modules", "zymail", "src", "managed", "product-worker.js");
  const correct = readFileSync(file);
  writeFileSync(file, "throw new Error('unsigned fixture bytes must never load');");
  await call("activate", await request(web, "altered-worker"), "MANAGED_INSTALLED_RUNTIME_CHANGED");
  writeFileSync(file, correct);
  assert.equal(existsSync(join(managed, "data")), false);

  const [startWeb, startDesktop] = await Promise.all([request(web, "web-first"), request(desktop, "desktop-first")]);
  const [first, second, retried] = await Promise.all([
    call("activate", startWeb), call("activate", startDesktop), call("activate", startWeb),
  ]);
  pids.add(first.instance.pid);
  assert.equal(first.instance.id, second.instance.id);
  assert.equal(first.instance.pid, second.instance.pid);
  assert.equal(retried.grant === first.grant, true);
  assert.equal(retried.expires_at, first.expires_at);
  const leasePath = join(managed, "leases.sqlite3");
  const leaseBytes = readFileSync(leasePath);
  for (const secret of [first.grant, second.grant, startWeb.proof, startDesktop.proof]) {
    assert.equal(leaseBytes.includes(secret), false, "lease database must not contain raw grants or probes");
  }
  assert.equal(first.mailbox, "login_required");
  assert.equal((await call("status", { install })).holders, 2);
  assert.equal(probe.mailboxCount, 0);
  if (process.env.COREMAIL_DSH_EXECUTABLE) {
    const start = nativeDshFixture(process.env.COREMAIL_DSH_EXECUTABLE, workspace);
    nativeHosts.push(start(web.profile_id));
    nativeHosts.push(start(desktop.profile_id));
  }
  const [nativeWeb, nativeDesktop] = nativeHosts;
  assert.deepEqual([first.dsh_mail.plugin_id, first.dsh_mail.module_id, first.dsh_mail.version], ["dsh-mail", "dsh-coremail", fixtureVersion]);
  const { apply } = await import(pathToFileURL(first.dsh_mail.entry).href);
  const config = (active, owner) => ({
    protocol, install, owner, instance: { id: active.instance.id, port: active.instance.port },
    grant: active.grant, zyMailRoot: active.dsh_mail.zyMailRoot, nodePath: active.dsh_mail.nodePath,
    clientSha256: active.dsh_mail.client_sha256,
  });
  const mount = async (active, owner) => {
    const ctx = managedHostContext(owner);
    const handle = await apply(ctx.context, config(active, owner));
    mounted.push(handle);
    return { ctx, handle, tool: ctx.slots.get("zymail_status"), cli: ctx.slots.get("zymail_cli"), execution: ctx.execution };
  };
  const invoke = (mount, action, { query, mountId = mount.handle.mount_id } = {}) =>
    mount.cli.execute({ action, mount_id: mountId, ...(query === undefined ? {} : { query }) }, mount.execution);
  const nativeMount = (host, active, owner) => host?.exchange("mount", { entry: active.dsh_mail.entry, config: config(active, owner) });
  const a = await mount(first, web);
  const b = await mount(second, desktop);
  const [nativeA, nativeB] = await Promise.all([nativeMount(nativeWeb, first, web), nativeMount(nativeDesktop, second, desktop)]);
  let webPage, desktopPage, firstClient, desktopClient;
  if (nativeWeb) {
    const states = await Promise.all(nativeHosts.map(host => host.exchange("check", { mailbox: "login_required" })));
    assert.deepEqual(states.map(state => state.instance_id), [first.instance.id, first.instance.id]);
    assert.equal((await nativeWeb.request(nativeA.client_url, null)).status, 401);
    assert.equal((await nativeWeb.request(nativeA.client_url)).status, 200);
    assert.equal((await nativeDesktop.request(nativeB.client_url)).status, 200);
    assert.equal((await nativeDesktop.request(nativeA.client_url)).status, 403);
    const { chromium } = await import("playwright-core");
    browser = await chromium.launch({ env: { PATH: process.env.PATH, ...workspace.env, TMPDIR: root } });
    [webPage, desktopPage] = await Promise.all(nativeHosts.map(host => nativeDshClient(browser, host)));
    [firstClient, desktopClient] = await Promise.all([webPage.load(nativeA.client_url), desktopPage.load(nativeB.client_url)]);
    assert.equal((await webPage.use(firstClient)).body.session.state, "login_required");
  }
  const firstBrowser = await loadBoundClient(a.ctx, a.handle);
  await firstBrowser.api.fetchState({ fresh: true });
  assert.equal(firstBrowser.responses.at(-1), 200);
  assert.equal((await a.tool.execute({}, a.execution)).mailbox, "login_required");
  assert.equal((await invoke(a, "status")).status, "ready");
  await assert.rejects(invoke(a, "search", { query: "受管夹具联调" }), { code: "MANAGED_LOGIN_REQUIRED" });
  const endpoint = `http://127.0.0.1:${first.instance.port}/managed/v1/operations`;
  const direct = (grant, owner) => fetch(endpoint, { method: "POST",
    headers: { authorization: `Bearer ${grant}`, "content-type": "application/json" },
    body: JSON.stringify({ protocol, install, owner, instance_id: first.instance.id, action: "status" }) });
  assert.equal((await direct(first.grant, desktop)).status, 403);
  assert.equal((await hostRequest(a.ctx, "/api/dsh-mail/email")).status, 403);

  const extension = { ...await request(web, "web-renewal"), renew_grant: first.grant };
  const renewed = await call("activate", extension);
  assert.equal(renewed.grant === first.grant, true);
  assert.equal(renewed.instance.pid, first.instance.pid);
  assert.ok(renewed.expires_at > first.expires_at);
  assert.equal(readFileSync(leasePath).includes(first.grant), false);
  assert.equal((await call("status", { install, owner: web, activation_request_id: startWeb.request_id })).request, "revoked");
  assert.equal((await revoke(startWeb)).revoked, false);
  assert.equal((await call("status", { install })).holders, 2);
  assert.equal((await invoke(a, "status")).status, "ready");

  const data = join(managed, "data", install.install_id, "data");
  const { createDatabase } = await import("../src/db/driver.js");
  const db = createDatabase(join(data, "mail.db"));
  try {
    db.prepare("INSERT INTO emails(message_id,subject,from_name,from_addr,date,text_body) VALUES(?,?,?,?,?,?)")
      .run("synthetic-fixture-message", "受管夹具联调", "合成发件人", "fixture@example.invalid", "2026-12-02T03:00:00Z", "fixture body stays private");
  } finally { db.close(); }
  writeFileSync(join(data, "api-session.json"), JSON.stringify(mailbox), { mode: 0o600 });
  const bBrowser = await loadBoundClient(b.ctx, b.handle);
  await bBrowser.api.searchMails("受管夹具联调");
  assert.equal(bBrowser.responses.at(-1), 200);
  assert.ok(probe.mailboxCount > 0);
  const searched = await invoke(b, "search", { query: "受管夹具联调" });
  assert.equal(searched.status, "ready");
  assert.equal(searched.data.matches[0].subject, "受管夹具联调");
  assert.equal(JSON.stringify(searched).includes("fixture body stays private"), false);
  assert.equal(JSON.stringify(searched).includes("fixture@example.invalid"), false);
  if (nativeWeb) {
    await Promise.all(nativeHosts.map(host => host.exchange("check", { mailbox: "authenticated", query: "受管夹具联调" })));
    for (const [page, client] of [[webPage, firstClient], [desktopPage, desktopClient]]) {
      const result = await page.use(client, "受管夹具联调");
      assert.equal(result.status, 200);
      assert.equal(result.body.recent_mails[0]?.subject, "受管夹具联调");
    }
  }

  const oldSkill = a.ctx.slots.get("skill").content;
  const oldSkillMount = /mount_id: "([a-f0-9]{48})"/.exec(oldSkill)?.[1];
  assert.equal(oldSkillMount, a.handle.mount_id);
  // Change only the synthetic session timestamp so the next request waits during revalidation.
  const refreshedSession = { ...mailbox, savedAt: new Date().toISOString() };
  assert.notEqual(refreshedSession.savedAt, mailbox.savedAt);
  writeFileSync(join(data, "api-session.json"), JSON.stringify(refreshedSession), { mode: 0o600 });
  const gate = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  nextMailboxReply = gate;
  const inFlight = direct(first.grant, web).then(response => response.status);
  try {
    const admitted = await Promise.race([
      gate.entered.promise.then(() => true), inFlight.then(() => false), delay(3000, false, { ref: false }),
    ]);
    assert.equal(admitted, true, "synthetic mailbox validation must be in progress before revocation");
    assert.equal((await revoke(extension)).stopped, false);
  } finally {
    gate.release.resolve();
  }
  assert.equal(await inFlight, 403, "a withdrawn grant must not deliver an in-flight response");
  assert.equal((await call("status", { install })).holders, 1);
  assert.equal((await direct(first.grant, web)).status, 403);
  assert.equal((await direct(second.grant, desktop)).status, 200);
  await assert.rejects(a.tool.execute({}, a.execution), { code: "MANAGED_GRANT_REQUIRED" });
  await assert.rejects(invoke(a, "status"), { code: "MANAGED_GRANT_REQUIRED" });
  if (nativeWeb) {
    await nativeWeb.exchange("revoked");
    assert.equal((await nativeWeb.request(nativeA.client_url)).status, 403);
    await nativeDesktop.exchange("check", { mailbox: "authenticated" });
    assert.equal((await webPage.use(firstClient)).status, 403);
    assert.equal((await desktopPage.use(desktopClient)).status, 200);
  }
  const webNext = { ...web, generation: 2 };
  const replacement = await request(webNext, "web-second");
  const again = await call("activate", replacement);
  assert.equal(again.instance.id, second.instance.id);
  const next = await mount(again, webNext);
  const nativeNext = await nativeMount(nativeWeb, again, webNext);
  if (nativeWeb) {
    await nativeWeb.exchange("stale", { foreignMount: nativeB.mount_id });
    await nativeWeb.exchange("check", { mailbox: "authenticated", query: "受管夹具联调" });
    assert.equal((await nativeWeb.request(nativeA.client_url)).status, 403);
    const latest = await webPage.load(nativeNext.client_url);
    assert.equal((await webPage.use(latest)).status, 200);
    assert.equal((await webPage.use(firstClient)).status, 403);
  }
  assert.notEqual(next.handle.mount_id, a.handle.mount_id);
  assert.equal((await hostRequest(next.ctx, a.handle.client_url)).status, 403);
  assert.equal((await hostRequest(next.ctx, "/api/dsh-mail/email", { [next.handle.header]: a.handle.mount_id })).status, 403);
  assert.equal((await direct(first.grant, web)).status, 403);
  await assert.rejects(a.tool.execute({}, a.execution), { code: "MANAGED_GRANT_REQUIRED" });
  await assert.rejects(invoke(a, "status"), { code: "MANAGED_GRANT_REQUIRED" });
  await assert.rejects(invoke(next, "status", { mountId: oldSkillMount }), { code: "MANAGED_GRANT_REQUIRED" });
  assert.equal((await invoke(next, "status")).status, "ready");
  assert.equal((await next.tool.execute({}, next.execution)).version, fixtureVersion);
  const latestBrowser = await loadBoundClient(next.ctx, next.handle);
  await latestBrowser.api.fetchState({ fresh: true });
  assert.equal(latestBrowser.responses.at(-1), 200);
  await firstBrowser.api.fetchState({ fresh: true });
  assert.equal(firstBrowser.responses.at(-1), 403);

  await a.handle.dispose();
  assert.equal(a.ctx.slots.size, 0);
  assert.equal((await revoke(replacement)).stopped, false);
  await next.handle.dispose();
  assert.equal(next.ctx.slots.size, 0);
  const final = await revoke(startDesktop);
  assert.equal(final.stopped, true);
  assert.equal(final.last_exit.instance_id, first.instance.id);
  assert.equal(processGone(first.instance.pid), true);
  await assert.rejects(direct(second.grant, desktop));
  await b.handle.dispose();
  assert.equal(b.ctx.slots.size, 0);
  assert.equal(probe.anonymous, true);
  if (nativeWeb) {
    await Promise.all(nativeHosts.map(host => host.exchange("unmount")));
    t.diagnostic("DSH 0.2.2-rc.5 native web/desktop, Chromium " + browser.version()
      + ": caller scope, CLI, Skill, browser Client, revocation and worker exit verified");
  }
});
