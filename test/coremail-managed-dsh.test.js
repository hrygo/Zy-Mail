import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { managedHostContext } from "./helpers/coremail-managed-dsh-context.js";

const sandbox = mkdtempSync(join(tmpdir(), "coremail-dsh-test-"));
const previousHome = process.env.HOME;
const previousProduct = process.env.ZYMAIL_HOME;
const previousTmp = process.env.TMPDIR;
process.env.HOME = sandbox;
process.env.ZYMAIL_HOME = join(sandbox, "product");
process.env.TMPDIR = sandbox;
test.after(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousProduct === undefined) delete process.env.ZYMAIL_HOME;
  else process.env.ZYMAIL_HOME = previousProduct;
  if (previousTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previousTmp;
  rmSync(sandbox, { recursive: true, force: true });
});

const { apply, name, clientId, MOUNT_HEADER } = await import("../src/managed/dsh-host.js");
const run = promisify(execFile);
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const protocol = "coremail-managed-v1";
const id = "b1ffea6b-18f2-4524-9d29-31c79ffb8711";
const oldGrant = "2".repeat(64);
const newGrant = "3".repeat(64);
const owner = { profile_id: "web", session_id: "host-web", generation: 1 };
const execEnv = {
  ...process.env, USERPROFILE: sandbox, XDG_DATA_HOME: join(sandbox, "xdg"),
  TMPDIR: sandbox, TEMP: sandbox, TMP: sandbox, NODE_OPTIONS: "",
};

function send(route, mount, { url = "/api/dsh-mail/email", connected = true, method = "GET", headers: extra = {} } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { ...connected ? { "x-test-connection": "ok" } : {}, ...extra };
    if (mount !== undefined) headers[MOUNT_HEADER] = mount;
    const responseHeaders = {};
    const outgoing = {
      setHeader(key, value) { responseHeaders[key] = value; },
      end(body) {
        const value = responseHeaders["content-type"]?.startsWith("application/javascript") ? body : JSON.parse(body);
        resolve({ status: this.statusCode, value, headers: responseHeaders });
      },
    };
    Promise.resolve(route.handler({ headers, url, method }, outgoing)).catch(reject);
  });
}

function loadClient(script, route) {
  let client;
  const fetch = async (path, options) => {
    const response = await send(route(), options.headers.get(MOUNT_HEADER), { url: path });
    return new Response(JSON.stringify(response.value), { status: response.status });
  };
  const page = {
    Headers, Response, fetch,
    window: {
      __ModuleLoader__: {
        load({ id, factory }) { assert.equal(id, clientId); client = factory(() => ({ createElement() {} })); },
      },
    },
  };
  runInNewContext(script, page);
  assert.equal(page.fetch, fetch);
  return client.__test;
}

function descriptorFor(port, scope = owner) {
  return {
    protocol, install: { version, install_id: "1".repeat(64) }, owner: scope,
    instance: { id, port }, grant: oldGrant,
    zyMailRoot: realpathSync(fileURLToPath(new URL("..", import.meta.url))), nodePath: realpathSync(process.execPath),
    clientSha256: createHash("sha256").update(readFileSync(new URL("../packages/dsh-mail/client.js", import.meta.url))).digest("hex"),
  };
}

function deferAgentScope(host) {
  const gate = Promise.withResolvers();
  const register = host.agent.ctx.plugin;
  let ready, disposeHost, disposed = 0;
  host.context.effect = install => { disposeHost = install(); };
  host.agent.ctx.plugin = definition => {
    let scoped;
    ready = gate.promise.then(() => {
      scoped = register(definition);
      return scoped.await();
    });
    return { await: () => ready, get error() { return scoped?.error; }, dispose() { disposed++; return scoped?.dispose(); } };
  };
  return {
    async resume() { gate.resolve(); await ready; }, exit: () => disposeHost(), get disposed() { return disposed; },
  };
}

async function mountFailureBeforeScopeReady(mounting) {
  const timeout = new AbortController();
  try {
    const code = await Promise.race([
      mounting.then(() => "mounted", error => error.code), delay(1000, "still_waiting", { signal: timeout.signal }),
    ]);
    assert.equal(code, "MANAGED_DSH_MOUNT_FAILED");
  } finally {
    timeout.abort();
  }
}

test("managed DSH grant cancellation settles a waiting mount and leaves the next session usable", async t => {
  const host = managedHostContext(owner);
  const deferred = deferAgentScope(host);
  t.after(deferred.resume);
  const nextOwner = { ...owner, session_id: "host-web-next", generation: 2 };
  const next = managedHostContext(nextOwner);
  const get = host.context.get;
  host.context.get = key => key === "agents" ? {
    get: session => session === nextOwner.session_id ? next.agent : get(key).get(session),
  } : get(key);
  const grant = new AbortController();
  let current = owner;
  const mounting = apply(host.context, descriptorFor(4123), { signal: grant.signal, isActive: () => current === owner });
  current = nextOwner;
  grant.abort();
  await mountFailureBeforeScopeReady(mounting);
  assert.equal(deferred.disposed, 1);
  assert.equal(host.context.get("agents").get(owner.session_id), host.agent);

  const handle = await apply(host.context, { ...descriptorFor(4123, nextOwner), grant: newGrant }, {
    isActive: () => current === nextOwner,
  });
  t.after(handle.dispose);
  await deferred.resume();
  assert.ok(next.slots.get("zymail_status"));
  assert.ok(next.slots.get("zymail_cli"));
  assert.ok(next.slots.get("skill"));
  assert.deepEqual([...host.slots.keys()].sort(), ["route", "zymail"]);
  assert.equal(host.slots.get("zymail").managedMount().mount_id, handle.mount_id);
});

test("managed DSH releases a tool registered in the same turn as grant withdrawal", async () => {
  const host = managedHostContext(owner);
  const descriptor = descriptorFor(4123);
  const grant = new AbortController();
  await assert.rejects(apply(host.context, descriptor, { signal: AbortSignal.abort() }), { code: "MANAGED_GRANT_REQUIRED" });
  const plugin = host.agent.ctx.plugin;
  const registered = [];
  host.agent.ctx.plugin = definition => plugin({ ...definition, apply(scoped) {
    definition.apply({ ...scoped, tools: { register(tool) {
      const release = scoped.tools.register(tool);
      registered.push(tool.name);
      grant.abort();
      return release;
    } } });
  } });
  await assert.rejects(apply(host.context, descriptor, { signal: grant.signal }), { code: "MANAGED_DSH_MOUNT_FAILED" });
  assert.deepEqual(registered, ["zymail_status"]);
  assert.equal(host.slots.size, 0);
});

test("managed DSH checks proof validity when the scope becomes ready and cancels on host exit", async t => {
  const descriptor = descriptorFor(4123);
  const expired = managedHostContext(owner);
  const waiting = deferAgentScope(expired);
  t.after(waiting.resume);
  let proofValid = true;
  const mounting = assert.rejects(apply(expired.context, descriptor, { isActive: () => proofValid }), {
    code: "MANAGED_DSH_MOUNT_FAILED",
  });
  proofValid = false;
  await waiting.resume();
  await mounting;
  assert.equal(expired.slots.size, 0);
  const stopping = managedHostContext(owner);
  const deferred = deferAgentScope(stopping);
  t.after(deferred.resume);
  const pending = apply(stopping.context, descriptor, { isActive: () => true });
  await deferred.exit();
  await mountFailureBeforeScopeReady(pending);
  await deferred.resume();
  assert.equal(stopping.slots.size, 0);
  assert.equal(deferred.disposed, 1);
});

test("managed DSH effects and CLI are bound to one worker grant and mount", { timeout: 15_000 }, async t => {
  const live = new Set([oldGrant]);
  const requests = [];
  let hold;
  const holdRequests = (count = 1) => {
    hold = { count, entered: Promise.withResolvers(), reply: Promise.withResolvers(), responses: [] };
    return hold;
  };
  let requireLogin = false;
  const worker = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ request, method: req.method, url: req.url });
    res.setHeader("content-type", "application/json");
    if (!live.has(req.headers.authorization?.slice(7))) {
      res.writeHead(403).end(JSON.stringify({ code: "MANAGED_GRANT_REQUIRED" }));
      return;
    }
    if (requireLogin && request.action === "search") {
      res.writeHead(409).end(JSON.stringify({ code: "MANAGED_LOGIN_REQUIRED" }));
      return;
    }
    if (hold) {
      hold.responses.push(res);
      if (hold.responses.length === hold.count) hold.entered.resolve();
      await hold.reply.promise;
    }
    const data = request.action === "status"
      ? { version, instance_id: id, health: "healthy", mailbox: "login_required", local_path: "never-export" }
      : { matches: [{
        id: 7, subject: "Fixture", sender: "Synthetic <example@example.invalid>", unread: true, api_mid: "never-export", body: "never-export",
      }], total: 1 };
    res.end(JSON.stringify({ protocol, action: request.action, data }));
  });
  worker.listen(0, "127.0.0.1");
  await once(worker, "listening");
  t.after(() => {
    hold?.reply.resolve();
    return new Promise(resolve => worker.close(resolve));
  });

  const descriptor = descriptorFor(worker.address().port);
  assert.equal(name, "dsh-mail");
  assert.equal(clientId, "dsh-coremail");
  const invalid = managedHostContext(descriptor.owner);
  await assert.rejects(apply(invalid.context, { ...descriptor, owner: { ...descriptor.owner, generation: 0 } }), {
    code: "MANAGED_DSH_CONFIG_INVALID",
  });
  const differentVersion = version.replace(/\d+$/u, patch => String(Number(patch) + 1));
  await assert.rejects(apply(invalid.context, { ...descriptor, install: { ...descriptor.install, version: differentVersion } }), {
    code: "MANAGED_DSH_CONFIG_INVALID",
  });
  const beforePartial = readdirSync(sandbox).sort();
  const partial = managedHostContext(descriptor.owner, { failSkill: true });
  await assert.rejects(apply(partial.context, descriptor), { code: "MANAGED_DSH_MOUNT_FAILED" });
  assert.equal(partial.slots.size, 0);
  assert.deepEqual(readdirSync(sandbox).sort(), beforePartial);
  const wrongProfile = managedHostContext({ ...descriptor.owner, profile_id: "desktop" });
  await assert.rejects(apply(wrongProfile.context, descriptor), { code: "MANAGED_GRANT_REQUIRED" });
  const wrongSession = managedHostContext({ ...descriptor.owner, session_id: "other-session" });
  await assert.rejects(apply(wrongSession.context, descriptor), { code: "MANAGED_GRANT_REQUIRED" });

  const first = managedHostContext(descriptor.owner);
  const one = await apply(first.context, descriptor);
  t.after(one.dispose);
  const route = first.slots.get("route");
  let clientRoute = route;
  const tool = first.slots.get("zymail_status");
  const cliTool = first.slots.get("zymail_cli");
  const command = (action, extra = {}) => ({ action, mount_id: one.mount_id, ...extra });
  const peer = { agent: { ...first.agent } };
  const unauthorized = { code: "MANAGED_GRANT_REQUIRED" };
  assert.equal(tool.name, "zymail_status");
  await assert.rejects(tool.execute({}), unauthorized);
  await assert.rejects(tool.execute({}, peer), unauthorized);
  await assert.rejects(cliTool.execute(command("status"), peer), unauthorized);
  await assert.rejects(cliTool.execute(command("status")), unauthorized);
  assert.equal(first.slots.get("skill").name, "zy-mail");
  assert.match(first.slots.get("skill").content, new RegExp('mount_id: "' + one.mount_id + '"'));
  assert.equal(first.slots.get("zymail").managedMount().mount_id, one.mount_id);
  const cliPath = fileURLToPath(new URL("../src/managed/dsh-granted-cli.js", import.meta.url));
  await assert.rejects(run(descriptor.nodePath, [cliPath, "status", "--mount", one.mount_id], {
    env: { ...execEnv, DSH_PROFILE: descriptor.owner.profile_id, DSH_SESSION_ID: descriptor.owner.session_id },
  }), error => JSON.parse(error.stdout).code === "MANAGED_GRANT_REQUIRED");
  assert.equal((await send(route, one.mount_id, { connected: false })).status, 401);
  assert.equal((await send(route, undefined)).status, 403);
  assert.equal((await send(route, undefined, { url: one.client_url, headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal(requests.length, 0);
  const firstScript = await send(route, undefined, { url: one.client_url });
  assert.equal(firstScript.status, 200);
  assert.equal(firstScript.headers["cache-control"], "no-store");
  assert.equal(firstScript.headers["cross-origin-resource-policy"], "same-origin");
  assert.doesNotMatch(firstScript.value, new RegExp(oldGrant));
  const oldClient = loadClient(firstScript.value, () => clientRoute);
  assert.equal((await oldClient.fetchState()).session.state, "login_required");
  const result = await send(route, one.mount_id);
  assert.equal(result.status, 200);
  assert.deepEqual(result.value.session, { state: "login_required" });
  assert.equal(JSON.stringify(result.value).includes("never-export"), false);
  const query = await send(route, one.mount_id, { url: "/api/dsh-mail/email?q=Fixture" });
  const matches = [{ id: 7, subject: "Fixture", sender: "Synthetic <[address]>", unread: true }];
  assert.deepEqual(query.value.recent_mails, matches);
  assert.equal((await send(route, one.mount_id, { url: "/api/dsh-mail/email?q=" + "a".repeat(81) })).status, 400);
  assert.equal((await send(route, one.mount_id, { method: "POST" })).status, 405);
  const cli = await cliTool.execute(command("status"), first.execution);
  assert.equal(cli.data.health, "healthy");
  assert.equal(JSON.stringify(cli).includes(oldGrant), false);
  const searchCli = await cliTool.execute(command("search", { query: "Fixture" }), first.execution);
  assert.deepEqual(searchCli.data, { matches, total: 1 });
  requireLogin = true;
  const blockedSearch = await send(route, one.mount_id, { url: "/api/dsh-mail/email?q=Fixture" });
  assert.equal(blockedSearch.status, 409);
  assert.equal(blockedSearch.value.error.code, "MANAGED_LOGIN_REQUIRED");
  await assert.rejects(cliTool.execute(command("search", { query: "Fixture" }), first.execution), {
    code: "MANAGED_LOGIN_REQUIRED",
  });
  requireLogin = false;
  assert.deepEqual(await tool.execute({}, first.execution), { version, instance_id: id, health: "healthy", mailbox: "login_required" });
  const beforeUnknown = requests.length;
  await assert.rejects(cliTool.execute(command("send"), first.execution), { code: "INPUT_INVALID" });
  assert.equal(requests.length, beforeUnknown);

  live.delete(oldGrant);
  live.add(newGrant);
  await assert.rejects(tool.execute({}, first.execution), unauthorized);
  assert.equal((await send(route, one.mount_id)).status, 403);
  await assert.rejects(cliTool.execute(command("status"), first.execution), unauthorized);

  const second = managedHostContext(descriptor.owner);
  const two = await apply(second.context, { ...descriptor, grant: newGrant });
  t.after(two.dispose);
  assert.notEqual(two.mount_id, one.mount_id);
  const newRoute = second.slots.get("route");
  const newCli = second.slots.get("zymail_cli");
  const newCommand = (action, extra = {}) => ({ action, mount_id: two.mount_id, ...extra });
  clientRoute = newRoute;
  assert.equal((await send(newRoute, one.mount_id)).status, 403);
  assert.equal((await send(route, two.mount_id)).status, 403);
  assert.equal((await send(newRoute, undefined, { url: one.client_url })).status, 403);
  assert.equal(await oldClient.fetchState({ fresh: true }), null);
  assert.equal(oldClient.store.lastError, "MANAGED_GRANT_REQUIRED");
  const secondScript = await send(newRoute, undefined, { url: two.client_url });
  assert.equal(secondScript.status, 200);
  const newClient = loadClient(secondScript.value, () => clientRoute);
  assert.equal((await newClient.fetchState()).session.state, "login_required");
  assert.equal((await send(newRoute, two.mount_id)).status, 200);
  assert.match(second.slots.get("skill").content, new RegExp('mount_id: "' + two.mount_id + '"'));
  const beforeStaleSkill = requests.length;
  await assert.rejects(newCli.execute(command("status"), second.execution), unauthorized);
  await assert.rejects(newCli.execute(newCommand("status"), first.execution), unauthorized);
  assert.equal(requests.length, beforeStaleSkill);
  const scoped = await newCli.execute(newCommand("search", { query: "Fixture" }), second.execution);
  assert.deepEqual(scoped.data, { matches, total: 1 });
  await one.dispose();
  assert.equal(first.slots.size, 0);
  assert.equal((await send(route, one.mount_id)).status, 403);
  assert.equal((await send(newRoute, two.mount_id)).status, 200);

  holdRequests();
  const cancel = new AbortController();
  const canceled = assert.rejects(newCli.execute(newCommand("status"), { ...second.execution, signal: cancel.signal }), {
    code: "MANAGED_CANCELED",
  });
  await hold.entered.promise;
  cancel.abort();
  hold.reply.resolve();
  await canceled;

  holdRequests();
  const pending = assert.rejects(newCli.execute(newCommand("status"), second.execution), unauthorized);
  await hold.entered.promise;
  second.replace();
  hold.reply.resolve();
  await pending;
  assert.equal((await send(newRoute, two.mount_id)).status, 403);
  assert.equal(second.slots.get("zymail").managedMount(), null);
  await two.dispose();
  assert.equal(second.slots.size, 0);

  const current = managedHostContext(descriptor.owner);
  const otherOwner = { ...descriptor.owner, profile_id: "desktop", session_id: "desktop-session" };
  const other = managedHostContext(otherOwner);
  const lifecycle = new AbortController();
  let proofValid = true;
  const third = await apply(current.context, { ...descriptor, grant: newGrant }, {
    signal: lifecycle.signal, isActive: () => proofValid,
  });
  const desktop = await apply(other.context, { ...descriptor, owner: otherOwner, grant: newGrant });
  t.after(third.dispose);
  t.after(desktop.dispose);
  const currentRoute = current.slots.get("route");
  const currentStatus = current.slots.get("zymail_status");
  const currentCli = current.slots.get("zymail_cli");
  const rendered = await currentStatus.execute({}, current.execution);
  const blocked = holdRequests(3);
  const work = Promise.allSettled([
    send(currentRoute, third.mount_id, { url: "/api/dsh-mail/email?q=Fixture" }),
    currentStatus.execute({}, current.execution),
    currentCli.execute({ action: "search", query: "Fixture", mount_id: third.mount_id }, current.execution),
  ]);
  await blocked.entered.promise;
  const socketsClosed = Promise.all(blocked.responses.map(response => once(response, "close", { signal: AbortSignal.timeout(2000) })));
  lifecycle.abort();
  await socketsClosed;
  assert.equal(current.slots.size, 0);
  const [http, ...tools] = await work;
  assert.deepEqual(http.value.value, { error: unauthorized });
  assert.equal(http.value.status, 403);
  assert.deepEqual(tools.map(tool => [tool.status, tool.reason?.code]), [
    ["rejected", unauthorized.code], ["rejected", unauthorized.code],
  ]);
  assert.throws(() => currentStatus.output.render({}, rendered), unauthorized);
  blocked.reply.resolve();
  hold = undefined;
  assert.equal((await send(other.slots.get("route"), desktop.mount_id)).status, 200);

  const fourth = await apply(current.context, { ...descriptor, grant: newGrant }, { isActive: () => proofValid });
  t.after(fourth.dispose);
  const expiredStatus = current.slots.get("zymail_status");
  const waiting = holdRequests();
  const late = send(current.slots.get("route"), fourth.mount_id);
  await waiting.entered.promise;
  proofValid = false;
  waiting.reply.resolve();
  assert.equal((await late).status, 403);
  assert.equal(current.slots.size, 0);
  proofValid = true;
  await assert.rejects(expiredStatus.execute({}, current.execution), unauthorized);

  assert.equal(requests.every(row => row.method === "POST" && row.url === "/managed/v1/operations"
    && row.request.instance_id === id && row.request.install.install_id === descriptor.install.install_id), true);
});
