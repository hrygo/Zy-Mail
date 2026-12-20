import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import plugin from "../src/index.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function fakeContext({ webServer = null, connection = null } = {}) {
  const registrations = [];
  const provided = new Map();
  const effects = [];
  const services = new Map();
  const tools = [];
  const commandDefinitions = [];
  const pendingInjections = [];
  const skillRegistrations = [];
  if (webServer) services.set("webServer", webServer);
  if (connection) services.set("connection", connection);
  const ctx = {
    logger: { debug() {}, warn() {}, error() {} },
    commands: { register(definition) { commandDefinitions.push(definition); } },
    tools: { register(definition) { tools.push(definition); return () => {}; }, get() { return undefined; } },
    skills: {
      register(definition) { skillRegistrations.push(definition); return () => {}; },
      get() { return null; },
      list() { return []; },
    },
    subprocess: {},
    provide(name, value) { provided.set(name, value); },
    effect(fn) { const value = fn(); effects.push(value); return value; },
    get(name) { return services.get(name); },
    inject(keys, callback) {
      if (keys.every((key) => services.has(key))) callback(ctx);
      else pendingInjections.push({ keys, callback });
      return () => {};
    },
    on() {},
    registrations,
    provided,
    effects,
    toolDefinitions: tools,
    commandDefinitions,
    skillRegistrations,
    pendingInjections,
    deliver(name, value) {
      services.set(name, value);
      for (const pending of pendingInjections.splice(0)) {
        if (pending.keys.every((key) => services.has(key))) pending.callback(ctx);
      }
    },
  };
  return ctx;
}

function webServerStub() {
  const registrations = [];
  return {
    registrations,
    register(definition) { registrations.push(definition); return () => {}; },
    getOrigin() { return "http://127.0.0.1:12345/"; },
  };
}

test("apply registers the API prefix, guide and two Forge routes; no slash command, no old ensureWebui", () => {
  const webServer = webServerStub();
  const ctx = fakeContext({ webServer, connection: { requestRejection: () => null } });
  plugin.apply(ctx, { zyMailRoot: ROOT, nodePath: process.execPath });

  assert.deepEqual(webServer.registrations.map(({ kind, path }) => ({ kind, path })), [
    { kind: "prefix", path: "/api/dsh-mail" },
    { kind: "exact", path: "/dsh-mail/install-guide" },
    { kind: "exact", path: "/dsh-mail/forge-probe" },
    { kind: "exact", path: "/dsh-mail/forge-integration" },
  ]);
  assert.equal(typeof webServer.registrations[0].handler, "function");
  for (const route of webServer.registrations.slice(1)) assert.equal(typeof route.resource, "function");
  assert.equal(ctx.effects.length, 4);
  assert.equal(ctx.commandDefinitions.length, 0);
  assert.equal(ctx.toolDefinitions.length, 1);
  assert.equal(ctx.toolDefinitions[0].name, "zymail_status");
  assert.match(ctx.toolDefinitions[0].description, /原生 App/u);
  assert.equal(ctx.provided.size, 1);
  const provider = ctx.provided.get("zymail");
  assert.equal(typeof provider.setupState, "function");
  assert.equal(typeof provider.performAction, "function");
  assert.equal(typeof provider.nativeApp, "function");
  assert.equal(typeof provider.forgeProbe, "function");
  assert.equal(typeof provider.resolveProduct, "function");
  assert.equal(typeof provider.describe, "function");
  assert.equal(provider.ensureWebui, undefined, "the browser workbench control is gone");
});

test("apply waits for a later web server declaration before registering routes", () => {
  const ctx = fakeContext();
  plugin.apply(ctx, { zyMailRoot: ROOT, nodePath: process.execPath });
  assert.equal(ctx.effects.length, 0);
  assert.equal(ctx.provided.size, 1);
  const webServer = webServerStub();
  ctx.deliver("webServer", webServer);
  assert.deepEqual(webServer.registrations.map(({ kind, path }) => ({ kind, path })), [
    { kind: "prefix", path: "/api/dsh-mail" },
    { kind: "exact", path: "/dsh-mail/install-guide" },
    { kind: "exact", path: "/dsh-mail/forge-probe" },
    { kind: "exact", path: "/dsh-mail/forge-integration" },
  ]);
  assert.equal(ctx.effects.length, 4);
});

test("apply keeps the API and guide unregistered without a web server", () => {
  const ctx = fakeContext();
  plugin.apply(ctx, { zyMailRoot: ROOT, nodePath: process.execPath });
  assert.equal(ctx.effects.length, 0);
  assert.equal(ctx.provided.size, 1);
  assert.equal(typeof ctx.provided.get("zymail").setupState, "function");
});

test("DSH shell commands receive the selected Node and CLI without needing PATH", () => {
  const ctx = fakeContext();
  let contributor;
  plugin.apply(ctx, { zyMailRoot: ROOT, nodePath: process.execPath });
  ctx.deliver("shellEnv", { register(value) { contributor = value; } });
  assert.ok(contributor);
  assert.deepEqual(Object.keys(contributor.variables).sort(), ["DSH_ZYMAIL_CLI", "DSH_ZYMAIL_NODE"]);
  assert.deepEqual(contributor.resolve(), {
    DSH_ZYMAIL_NODE: process.execPath,
    DSH_ZYMAIL_CLI: resolve(ROOT, "bin", "zy-mail.js"),
  });

  const invalid = fakeContext();
  plugin.apply(invalid, { zyMailRoot: resolve(ROOT, "missing-runtime"), nodePath: process.execPath });
  invalid.deliver("shellEnv", { register(value) { contributor = value; } });
  assert.deepEqual(contributor.resolve(), {});
});

test("apply surfaces unsupported configuration without using it as a permission boundary", async () => {
  const ctx = fakeContext();
  plugin.apply(ctx, { zyMailRoot: ROOT, nodePath: process.execPath, profile: "read-only" });
  const state = await ctx.provided.get("zymail").setupState();
  assert.ok(state.agent.config_issues.includes("CONFIG_UNSUPPORTED_FIELDS"));
});

test("the zymail provider exposes the native-app probe and read-only Forge probe", async () => {
  const ctx = fakeContext();
  plugin.apply(ctx, { zyMailRoot: ROOT, nodePath: process.execPath });
  const provider = ctx.provided.get("zymail");
  const app = await provider.nativeApp();
  assert.ok(["running", "installed", "missing"].includes(app.state));
  assert.equal(typeof app.installed, "boolean");
  assert.equal(app.download_url, "https://github.com/hrygo/Zy-Mail/releases/latest");
  assert.deepEqual(app.deep_links, { open: "zy-mail://open", login: "zy-mail://auth/login" });
  assert.equal(app.attach, undefined, "probe never leaks the attach socket");

  const probe = await provider.forgeProbe();
  assert.equal(probe.schema_version, 1);
  assert.equal(probe.readonly, true);
  assert.equal(probe.integration.mode, "external-native-and-plugin");
  assert.equal(probe.integration.restrictions.approvalGrantAllowed, false);
  assert.equal(probe.plugin.id, "dsh-mail");
  assert.equal(probe.native_app.attach, undefined);
  assert.equal(probe.deep_links.draft_review_template, "zy-mail://draft/{draftId}/approve");
});

test("the Forge routes are read-only: GET 200, HEAD without a body, POST 405", async () => {
  const webServer = webServerStub();
  const ctx = fakeContext({ webServer, connection: { requestRejection: () => null } });
  plugin.apply(ctx, { zyMailRoot: ROOT, nodePath: process.execPath });
  const probeRoute = webServer.registrations.find((route) => route.path === "/dsh-mail/forge-probe");
  const integrationRoute = webServer.registrations.find((route) => route.path === "/dsh-mail/forge-integration");

  const get = await probeRoute.resource(new Request("http://127.0.0.1:12345/dsh-mail/forge-probe"));
  assert.equal(get.status, 200);
  assert.equal(get.headers.get("cache-control"), "no-store");
  const body = await get.json();
  assert.equal(body.readonly, true);
  assert.equal(body.schema_version, 1);
  assert.equal(JSON.stringify(body).includes("token"), false);

  const head = await probeRoute.resource(new Request("http://127.0.0.1:12345/dsh-mail/forge-probe", { method: "HEAD" }));
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");

  const post = await probeRoute.resource(new Request("http://127.0.0.1:12345/dsh-mail/forge-probe", { method: "POST" }));
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET, HEAD");

  const integration = await integrationRoute.resource(new Request("http://127.0.0.1:12345/dsh-mail/forge-integration"));
  assert.equal(integration.status, 200);
  const doc = await integration.json();
  assert.equal(doc.probe_path, "/dsh-mail/forge-probe");
  assert.equal(doc.integration.capabilities.deepLinkNavigation, true);
});
