import assert from "node:assert/strict";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import plugin from "../src/index.mjs";

function fakeContext({ webServer = null } = {}) {
  const registrations = [];
  const provided = new Map();
  const services = new Map();
  const effects = [];
  const commandDefinitions = [];
  const pendingInjections = [];
  if (webServer) services.set("webServer", webServer);
  const ctx = {
    logger: { debug() {}, warn() {}, error() {} },
    commands: { register(definition) { commandDefinitions.push(definition); } },
    tools: { register() {}, get() { return undefined; } },
    skills: { register() { return () => {}; }, get() { return null; }, list() { return []; } },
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
    registrations, provided, effects, commandDefinitions, pendingInjections,
    deliver(name, value) {
      services.set(name, value);
      for (const pending of pendingInjections.splice(0)) {
        if (pending.keys.every((key) => services.has(key))) pending.callback(ctx);
      }
    },
  };
  return ctx;
}

const ROUTES = [
  { kind: "prefix", path: "/api/dsh-mail" },
  { kind: "exact", path: "/dsh-mail/install-guide" },
  { kind: "exact", path: "/dsh-mail/forge-probe" },
  { kind: "exact", path: "/dsh-mail/forge-integration" },
];

function registerWebServer() {
  const registrations = [];
  return { registrations, webServer: { register(definition) { registrations.push(definition); return () => {}; } } };
}

test("apply registers the API prefix, guide and forge exact routes when a web server exists", () => {
  const { registrations, webServer } = registerWebServer();
  const ctx = fakeContext({ webServer });
  plugin.apply(ctx, {});
  assert.deepEqual(registrations.map(({ kind, path }) => ({ kind, path })), ROUTES);
  assert.equal(typeof registrations[0].handler, "function");
  assert.ok(registrations[1].resource);
  assert.equal(ctx.effects.length, 4);
  const provider = ctx.provided.get("zymail");
  assert.equal(typeof provider.setupState, "function");
  assert.equal(typeof provider.ensureWebui, "function");
  assert.equal(typeof provider.performAction, "function");
  assert.equal(typeof provider.nativeApp, "function");
  assert.equal(typeof provider.forgeProbe, "function");
  assert.equal(ctx.commandDefinitions.length, 0);
});

test("apply waits for a later web server declaration before registering routes", () => {
  const { registrations, webServer } = registerWebServer();
  const ctx = fakeContext();
  plugin.apply(ctx, {});
  assert.equal(registrations.length, 0);
  assert.equal(ctx.effects.length, 0);
  ctx.deliver("webServer", webServer);
  assert.deepEqual(registrations.map(({ kind, path }) => ({ kind, path })), ROUTES);
  assert.equal(ctx.effects.length, 4);
});

test("apply keeps the API and guide unregistered without a web server", () => {
  const ctx = fakeContext();
  plugin.apply(ctx, {});
  assert.equal(ctx.effects.length, 0);
  const provider = ctx.provided.get("zymail");
  assert.equal(typeof provider.setupState, "function");
  assert.equal(typeof provider.performAction, "function");
});

test("DSH shell commands receive the selected Node and CLI without needing PATH", () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const ctx = fakeContext();
  let contributor;
  plugin.apply(ctx, { zyMailRoot: root, nodePath: process.execPath });
  ctx.deliver("shellEnv", { register(value) { contributor = value; } });
  assert.ok(contributor);
  assert.deepEqual(Object.keys(contributor.variables).sort(), ["DSH_ZYMAIL_CLI", "DSH_ZYMAIL_NODE"]);
  assert.deepEqual(contributor.resolve(), {
    DSH_ZYMAIL_NODE: process.execPath,
    DSH_ZYMAIL_CLI: resolve(root, "bin", "zy-mail.js"),
  });

  const invalid = fakeContext();
  plugin.apply(invalid, { zyMailRoot: resolve(root, "missing-runtime"), nodePath: process.execPath });
  invalid.deliver("shellEnv", { register(value) { contributor = value; } });
  assert.deepEqual(contributor.resolve(), {});
});

test("apply surfaces unsupported configuration without using it as a permission boundary", () => {
  const ctx = fakeContext();
  plugin.apply(ctx, { profile: "read-only" });
  const description = ctx.provided.get("zymail").describe();
  assert.ok(description.issues.includes("CONFIG_UNSUPPORTED_FIELDS"));
});

test("apply exposes the native app probe and the forge probe as provider functions", () => {
  const ctx = fakeContext();
  plugin.apply(ctx, {});
  const provider = ctx.provided.get("zymail");
  assert.equal(typeof provider.nativeApp, "function");
  assert.equal(typeof provider.forgeProbe, "function");
});
