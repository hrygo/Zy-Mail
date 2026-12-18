import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

import plugin from "../src/index.mjs";

function fakeContext({ webServer = null, connection = null, registry = null } = {}) {
  const registrations = [];
  const provided = new Map();
  const effects = [];
  const services = new Map();
  const commandDefinitions = [];
  const pendingInjections = [];
  if (webServer) services.set("webServer", webServer);
  if (connection) services.set("connection", connection);
  if (registry) services.set("pluginManager", { registries: () => ({ registry }) });
  const ctx = {
    logger: { debug() {}, warn() {}, error() {} },
    commands: { register(definition) { commandDefinitions.push(definition); } },
    tools: { register() {}, get() { return undefined; } },
    skills: {
      register() { return () => {}; },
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
    commandDefinitions,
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

test("apply registers the API prefix and the exact guide route when a web server exists", () => {
  const registrations = [];
  const webServer = { register(definition) { registrations.push(definition); return () => {}; } };
  const ctx = fakeContext({ webServer, connection: { requestRejection: () => null }, registry: "https://registry.example.com" });
  plugin.apply(ctx, {});

  assert.deepEqual(registrations.map(({ kind, path }) => ({ kind, path })), [
    { kind: "prefix", path: "/api/dsh-mail" },
    { kind: "exact", path: "/dsh-mail/install-guide" },
  ]);
  assert.equal(typeof registrations[0].handler, "function");
  assert.ok(registrations[1].resource);
  assert.equal(ctx.effects.length, 2);
  assert.equal(ctx.provided.size, 1);
  const provider = ctx.provided.get("zymail");
  assert.equal(typeof provider.setupState, "function");
  assert.equal(typeof provider.ensureWebui, "function");
  // No slash command: the human surface is the capsule and its setup panel.
  assert.equal(ctx.commandDefinitions.length, 0);
});

test("apply waits for a later web server declaration before registering routes", () => {
  const registrations = [];
  const webServer = { register(definition) { registrations.push(definition); return () => {}; } };
  const ctx = fakeContext();
  plugin.apply(ctx, {});
  assert.equal(registrations.length, 0);
  assert.equal(ctx.effects.length, 0);
  ctx.deliver("webServer", webServer);
  assert.deepEqual(registrations.map(({ kind, path }) => ({ kind, path })), [
    { kind: "prefix", path: "/api/dsh-mail" },
    { kind: "exact", path: "/dsh-mail/install-guide" },
  ]);
  assert.equal(ctx.effects.length, 2);
});

test("apply keeps the API and guide unregistered without a web server", () => {
  const ctx = fakeContext();
  plugin.apply(ctx, {});
  assert.equal(ctx.effects.length, 0);
  assert.equal(ctx.provided.size, 1);
  assert.equal(typeof ctx.provided.get("zymail").setupState, "function");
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

test("apply surfaces unsupported configuration without using it as a permission boundary", async () => {
  const ctx = fakeContext();
  plugin.apply(ctx, { profile: "read-only" });
  const state = await ctx.provided.get("zymail").setupState();
  assert.ok(state.agent.config_issues.includes("CONFIG_UNSUPPORTED_FIELDS"));
});

test("apply wires the selected runtime into a terminal login handoff", async () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const version = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).version;
  const ctx = fakeContext();
  ctx.subprocess.spawn = ({ argv }) => {
    const args = argv.slice(2);
    let stdout;
    if (argv[1] === "-e") stdout = process.versions.node;
    else if (args.includes("--version")) stdout = `zy-mail v${version}`;
    else if (args[0] === "webui") stdout = JSON.stringify({ data: { state: "stopped" } });
    else if (args[0] === "doctor") stdout = JSON.stringify({ status: "ready", code: "SETUP_STATUS_READY", data: { checks: [
      { id: "configuration.file", status: "healthy" },
      { id: "configuration.identity", status: "healthy" },
      { id: "session.file", status: "needs_action" },
    ] } });
    else throw new Error("unexpected subprocess");
    const output = (text) => ({ readFrom: () => ({ text }) });
    return { done: Promise.resolve({ exitCode: 0 }), collected: { stdout: output(stdout), stderr: output("") } };
  };
  plugin.apply(ctx, { zyMailRoot: root, nodePath: process.execPath });
  const state = await ctx.provided.get("zymail").setupState();
  assert.equal(state.next_action.code, "LOGIN");
  assert.ok(state.next_action.absolute_command.includes("zy-mail.js"));
  assert.ok(state.next_action.absolute_command.endsWith(" login --browser-only"));
  assert.ok(state.next_action.absolute_command.includes(process.execPath));
  assert.ok(state.next_action.absolute_command.includes(root));
});

test("marketplace confirmation passes the effective DSH registry to the coordinator", async (t) => {
  const source = fileURLToPath(new URL("../", import.meta.url));
  const stage = realpathSync(mkdtempSync(join(tmpdir(), "dsh-mail-market-registry-")));
  t.after(() => rmSync(stage, { recursive: true, force: true }));
  const bundle = join(stage, "node_modules", "dsh-coremail");
  const product = join(stage, "node_modules", "zymail");
  const entry = join(product, "src", "update", "marketplace.js");
  const manifest = readFileSync(join(source, "package.json"), "utf8");
  const { version } = JSON.parse(manifest);
  mkdirSync(bundle, { recursive: true });
  cpSync(join(source, "src"), join(bundle, "src"), { recursive: true });
  cpSync(join(source, "assets"), join(bundle, "assets"), { recursive: true });
  writeFileSync(join(bundle, "package.json"), manifest);
  for (const directory of [join(product, "bin"), join(product, "skill"), dirname(entry)]) {
    mkdirSync(directory, { recursive: true });
  }
  writeFileSync(join(product, "package.json"), JSON.stringify({ name: "zymail", version }));
  writeFileSync(join(product, "bin", "zy-mail.js"), "");
  writeFileSync(entry, "");
  const { default: marketPlugin } = await import(pathToFileURL(join(bundle, "src", "index.mjs")).href);
  const registry = "https://market.example/zymail/";
  const registryWithUserInfo = new URL(registry);
  registryWithUserInfo.username = "fixture-user";
  const workbench = "http://127.0.0.1:12345/";
  const cases = [
    {
      name: "async profile registry",
      registries: async () => ({ registry: null, resolved: registry, fallbackRegistries: [] }),
    },
    {
      name: "plugin manager becomes available after the mail plugin loads",
      registries: async () => ({ registry: null, resolved: registry, fallbackRegistries: [] }),
      latePluginManager: true,
    },
    {
      name: "async configured registry",
      registries: async () => ({ registry, resolved: "https://registry.example/", fallbackRegistries: [] }),
    },
    { name: "legacy synchronous registry", registries: () => ({ registry }) },
    {
      name: "profile registry with user info",
      registries: async () => ({ registry: null, resolved: registryWithUserInfo.href, fallbackRegistries: [] }),
      expectedRegistry: "",
    },
  ];
  for (const { name, registries, expectedRegistry = registry, latePluginManager = false } of cases) {
    await t.test(name, async () => {
      const ctx = fakeContext();
      if (!latePluginManager) ctx.deliver("pluginManager", { registries });
      const calls = [];
      ctx.subprocess.spawn = ({ argv: [, command, ...args] }) => {
        let stdout;
        let exitCode = 0;
        if (command === entry) {
          calls.push(args);
          if (args.at(-1) === "--pending") {
            stdout = JSON.stringify({ status: "ready", code: "MARKETPLACE_NO_PENDING_INSTALL", data: { target_version: version } });
          } else if (args[1] === registry) {
            stdout = JSON.stringify({ status: "ready", data: { target_version: version, webui_url: workbench } });
          } else {
            exitCode = 1;
            stdout = JSON.stringify({ status: "failed", code: "UPDATE_POLICY_CHANGED" });
          }
        } else if (command === "-e") {
          stdout = process.versions.node;
        } else if (args[0] === "--version") {
          stdout = `zy-mail v${version}`;
        } else if (args[0] === "webui") {
          stdout = JSON.stringify({ data: { state: "stopped" } });
        } else if (args[0] === "doctor") {
          const checks = ["configuration.file", "configuration.identity", "session.file"]
            .map((id) => ({ id, status: "healthy" }));
          stdout = JSON.stringify({ status: "ready", code: "SETUP_STATUS_READY", data: { checks } });
        } else {
          throw new Error("unexpected subprocess");
        }
        return {
          done: Promise.resolve({ exitCode }),
          collected: { stdout: { readFrom: () => ({ text: stdout }) } },
        };
      };
      marketPlugin.apply(ctx, { nodePath: process.execPath });
      if (latePluginManager) ctx.deliver("pluginManager", { registries });
      const result = await ctx.provided.get("zymail").ensureWebui({ confirmed: true });
      assert.deepEqual(calls, [
        ["--registry", expectedRegistry, "--pending"],
        ["--registry", expectedRegistry],
      ]);
      if (expectedRegistry === "") {
        assert.equal(result.code, "EMAIL_UPGRADE_REQUIRED");
        assert.equal(result.upstream_code, "UPDATE_POLICY_CHANGED");
      } else {
        assert.equal(result.code, "EMAIL_READY");
        assert.equal(result.url, workbench);
      }
    });
  }
});
