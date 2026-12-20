import test from "node:test";
import assert from "node:assert/strict";

import { createStatusService, parseVersion } from "../src/status.mjs";

const NOW = () => new Date("2026-11-04T16:00:00Z");
const fetchFromHost = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = fetchFromHost;
});

function launchReady() {
  return {
    ok: true,
    product: {
      root: "/Users/someone/Zy-Mail",
      version: "1.18.6",
      cliPath: "/Users/someone/Zy-Mail/bin/zy-mail.js",
      nodeRange: ">=22.16.0",
    },
    rootSource: "package",
    nodeSource: "path",
    executable: "/Users/someone/.local/node/bin/node",
  };
}

function launchMissing() {
  return { ok: false, code: "SETUP_REQUIRED", message: "Zy-Mail was not found; set zyMailRoot", hints: ["ZYMAIL_ROOT"] };
}

function fakeRunner({ cli = {}, json = {}, node = {} } = {}) {
  return {
    async runCli(args) { return cli[args.join(" ")] ?? { exitCode: 0, stdout: "", stderr: "" }; },
    async runAgentJson(args) { return json[args.join(" ")] ?? { exitCode: 0, stdout: "", stderr: "", envelope: null }; },
    async runNode() { return node.result ?? { exitCode: 0, stdout: "", stderr: "" }; },
  };
}

function healthyRunner() {
  return fakeRunner({
    cli: { "--version": { exitCode: 0, stdout: "1.18.6\n", stderr: "" } },
    node: { result: { exitCode: 0, stdout: "22.20.0", stderr: "" } },
  });
}

function nativeStub(overrides = {}) {
  const probeCalls = [];
  return {
    probeCalls,
    async probe(options) {
      probeCalls.push(options);
      return {
        state: "running", installed: true, running: true, holder: "coremail-standalone",
        platform_supported: true,
        deep_links: { open: "zy-mail://open", login: "zy-mail://auth/login" },
        download_url: "https://github.com/hrygo/Zy-Mail/releases/latest",
        install_guide_url: "http://127.0.0.1:12345/dsh-mail/install-guide",
        ...overrides,
      };
    },
  };
}

const nativeMissing = () => nativeStub({ state: "missing", installed: false, running: false, holder: null });
const nativeInstalled = () => nativeStub({ state: "installed", installed: true, running: false, holder: null });

function service({ resolve = launchReady, runner = healthyRunner(), skill, nativeApp = nativeStub(), ...options } = {}) {
  return createStatusService({
    resolve,
    runner,
    skill: skill ?? { state: async () => ({ entry_profile: "cli", effective: true, provider: "runtime" }) },
    inspectHostPath: () => "matches_runtime",
    nativeApp,
    now: NOW,
    ...options,
  });
}

test("an unconfigured host still reports a usable status with schema_version 3", async () => {
  const snapshot = await service({ resolve: launchMissing, runner: fakeRunner(), nativeApp: nativeMissing() }).snapshot();
  assert.equal(snapshot.runtime.state, "setup_required");
  assert.equal(snapshot.runtime.code, "SETUP_REQUIRED");
  assert.equal(snapshot.schema_version, 3);
  assert.ok(snapshot.next_actions.includes("RUN_ZYMAIL_SETUP"));
  assert.ok(snapshot.next_actions.includes("INSTALL_NATIVE_APP"));
});

test("a ready runtime needs a matching version and node:sqlite", async () => {
  const snapshot = await service({}).snapshot();
  assert.equal(snapshot.runtime.state, "ready");
  assert.equal(snapshot.runtime.product_version, "1.18.6");
  assert.equal(snapshot.runtime.node_sqlite, true);
});

test("a ready runtime reports where each value came from", async () => {
  const snapshot = await service({}).snapshot();
  assert.equal(snapshot.runtime.root_source, "package");
  assert.equal(snapshot.runtime.node_source, "path");
  assert.equal(snapshot.runtime.node_version, "22.20.0");
  assert.equal(snapshot.runtime.node_supported, true);
});

test("unsupported host configuration is visible in status", async () => {
  const snapshot = await createStatusService({
    resolve: launchReady,
    runner: healthyRunner(),
    inspectHostPath: () => "matches_runtime",
    configIssues: [{ code: "CONFIG_UNSUPPORTED_FIELDS", message: "only zyMailRoot and nodePath are supported" }],
    nativeApp: nativeStub(),
    now: NOW,
  }).snapshot();
  assert.deepEqual(snapshot.configuration_issues, ["CONFIG_UNSUPPORTED_FIELDS"]);
  assert.ok(snapshot.next_actions.includes("CHECK_HOST_CONFIG"));
});

test("a Node below the declared floor is a configuration that looks complete and is not", async () => {
  const runner = fakeRunner({
    cli: { "--version": { exitCode: 0, stdout: "1.18.6\n", stderr: "" } },
    node: { result: { exitCode: 0, stdout: "20.11.0", stderr: "" } },
  });
  const snapshot = await service({ runner }).snapshot();
  assert.equal(snapshot.runtime.state, "invalid");
  assert.equal(snapshot.runtime.code, "NODE_VERSION_UNSUPPORTED");
  assert.equal(snapshot.runtime.expected_node, ">=22.16.0");
  assert.ok(snapshot.next_actions.includes("SET_ZYMAIL_NODE"));
  assert.ok(!snapshot.next_actions.includes("RUN_ZYMAIL_SETUP"));
});

test("a missing Node names the Node field, not the whole setup", async () => {
  const resolve = () => ({
    ok: false, code: "SETUP_REQUIRED", message: "no Node executable was found on PATH", hints: ["ZYMAIL_NODE"],
  });
  const snapshot = await service({ resolve, runner: fakeRunner() }).snapshot();
  assert.equal(snapshot.runtime.state, "setup_required");
  assert.ok(snapshot.next_actions.includes("SET_ZYMAIL_NODE"));
  assert.ok(!snapshot.next_actions.includes("RUN_ZYMAIL_SETUP"));
});

test("a different reported version is invalid, not merely degraded", async () => {
  const runner = fakeRunner({ cli: { "--version": { exitCode: 0, stdout: "36.0.0\n", stderr: "" } } });
  const snapshot = await service({ runner }).snapshot();
  assert.equal(snapshot.runtime.state, "invalid");
  assert.equal(snapshot.runtime.code, "VERSION_MISMATCH");
  assert.equal(snapshot.runtime.product_version, "36.0.0");
});

test("a locked plugin version reports the loaded and on-disk versions", async () => {
  const resolve = () => ({
    ok: false,
    code: "VERSION_MISMATCH",
    message: "the resolved Zy-Mail version 1.20.0 does not match this bundle's locked version 1.19.10",
    hints: ["ZYMAIL_ROOT"],
    product_version: "1.20.0",
    expected_version: "1.19.10",
  });
  const snapshot = await service({ resolve, runner: fakeRunner() }).snapshot();
  assert.equal(snapshot.runtime.state, "invalid");
  assert.equal(snapshot.runtime.code, "VERSION_MISMATCH");
  assert.equal(snapshot.runtime.product_version, "1.20.0");
  assert.equal(snapshot.runtime.expected_version, "1.19.10");
});

test("a Node without node:sqlite is reported as invalid", async () => {
  const runner = fakeRunner({
    cli: { "--version": { exitCode: 0, stdout: "1.18.6\n", stderr: "" } },
    node: { result: { exitCode: 3, stdout: "", stderr: "" } },
  });
  const snapshot = await service({ runner }).snapshot();
  assert.equal(snapshot.runtime.state, "invalid");
  assert.equal(snapshot.runtime.code, "NODE_SQLITE_MISSING");
});

test("a missing native app is reported with download guidance and no attach data", async () => {
  const snapshot = await service({ nativeApp: nativeMissing() }).snapshot();
  assert.equal(snapshot.native_app.state, "missing");
  assert.equal(snapshot.native_app.installed, false);
  assert.equal(snapshot.native_app.download_url, "https://github.com/hrygo/Zy-Mail/releases/latest");
  assert.ok(snapshot.next_actions.includes("INSTALL_NATIVE_APP"));
  assert.equal(snapshot.next_actions.includes("OPEN_NATIVE_APP"), false);
  assert.equal(JSON.stringify(snapshot.native_app).includes("attach"), false);
  assert.equal(snapshot.remote_session.state, "unknown");
  assert.equal(snapshot.remote_session.evidence, "native_app_unavailable");
});

test("an installed but stopped native app is openable", async () => {
  const snapshot = await service({ nativeApp: nativeInstalled() }).snapshot();
  assert.equal(snapshot.native_app.state, "installed");
  assert.equal(snapshot.native_app.installed, true);
  assert.equal(snapshot.native_app.running, false);
  assert.ok(snapshot.next_actions.includes("OPEN_NATIVE_APP"));
});

test("a running native app exposes its loopback session state as evidence", async () => {
  globalThis.fetch = async (url) => {
    assert.equal(url, "http://127.0.0.1:5555/api/status");
    return {
      ok: true,
      text: async () => JSON.stringify({
        components: [{ id: "coremail.session", state: "needs_action", last_attempt_at: "2026-11-04T15:00:00Z", last_success_at: null }],
      }),
    };
  };
  const nativeApp = nativeStub({ attach: { origin: "http://127.0.0.1:5555", port: 5555, holder: "coremail-standalone" } });
  const snapshot = await service({ nativeApp }).snapshot();
  assert.equal(snapshot.native_app.state, "running");
  assert.equal(snapshot.remote_session.state, "login_required");
  assert.equal(snapshot.remote_session.evidence, "native_app_api_status");
  assert.ok(snapshot.next_actions.includes("LOGIN_IN_NATIVE_APP"));
  assert.equal(nativeApp.probeCalls[0].withAttach, true);
  assert.equal(snapshot.native_app.attach, undefined);
});

test("a native-app status read that fails stays unknown but does not fail the snapshot", async () => {
  globalThis.fetch = async () => ({ ok: false, status: 503 });
  const nativeApp = nativeStub({ attach: { origin: "http://127.0.0.1:5555", port: 5555, holder: "coremail-standalone" } });
  const snapshot = await service({ nativeApp }).snapshot();
  assert.equal(snapshot.remote_session.state, "unknown");
  assert.equal(snapshot.remote_session.evidence, "native_app_api_unavailable");
  assert.equal(snapshot.remote_session.code, "HTTP_503");
});

test("a throwing native app probe becomes unknown instead of failing the snapshot", async () => {
  const snapshot = await service({ nativeApp: { probe: async () => { throw new Error("boom"); } } }).snapshot();
  assert.equal(snapshot.native_app.state, "unknown");
  assert.equal(snapshot.native_app.installed, false);
  assert.equal(snapshot.native_app.download_url.includes("github.com/hrygo/Zy-Mail"), true);
});

test("the snapshot carries no absolute path, mail address or raw log", async () => {
  const snapshot = await service({}).snapshot();
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes("/Users"), false);
  assert.equal(serialized.includes("someone"), false);
});

test("the CLI version banner is parsed, not tokenized", () => {
  assert.equal(parseVersion("zy-mail v1.18.6\n"), "1.18.6");
  assert.equal(parseVersion("1.18.6"), "1.18.6");
  assert.equal(parseVersion("zy-mail 2.0.0-beta.1"), "2.0.0-beta.1");
  assert.equal(parseVersion(""), "");
  assert.equal(parseVersion("no version here"), "");
});

test("the skill view is asked with the calling agent's own registry view", async () => {
  const asked = [];
  const agent = { id: "agent-1" };
  const status = createStatusService({
    resolve: launchReady,
    runner: healthyRunner(),
    skill: {
      async state(lookup) {
        asked.push(lookup?.scope);
        return { entry_profile: "cli", registered: true, effective: false, provider: "external", shadowed: true };
      },
    },
    skillLookup: async (which) => ({ scope: which, cwd: "/workspace" }),
    inspectHostPath: () => "matches_runtime",
    nativeApp: nativeStub(),
    now: NOW,
  });
  const snapshot = await status.snapshot({ agent });
  assert.deepEqual(asked, [agent]);
  assert.equal(snapshot.skill.shadowed, true);
  assert.equal(snapshot.skill.provider, "external");
  assert.ok(snapshot.next_actions.includes("CHECK_SKILL_CONFLICT"));
});

test("an unreadable catalog is unknown, not a conflict", async () => {
  const status = createStatusService({
    resolve: launchReady,
    runner: healthyRunner(),
    skill: { async state() { return { entry_profile: "cli", registered: true, effective: null, provider: null, shadowed: false }; } },
    inspectHostPath: () => "matches_runtime",
    nativeApp: nativeStub(),
    now: NOW,
  });
  const snapshot = await status.snapshot({});
  assert.equal(snapshot.skill.effective, null);
  assert.equal(snapshot.next_actions.includes("CHECK_SKILL_CONFLICT"), false);
});

test("a winning but older copy asks for a refresh, not a conflict", async () => {
  const status = createStatusService({
    resolve: launchReady,
    runner: healthyRunner(),
    skill: {
      async state() {
        return { entry_profile: "cli", registered: true, effective: true, in_sync: false, served_profile: "cli", provider: "dsh-skills-manager-external", shadowed: false };
      },
    },
    inspectHostPath: () => "matches_runtime",
    nativeApp: nativeStub(),
    now: NOW,
  });
  const snapshot = await status.snapshot({});
  assert.ok(snapshot.next_actions.includes("UPDATE_SKILL_COPY"));
  assert.equal(snapshot.next_actions.includes("CHECK_SKILL_CONFLICT"), false);
});

test("a serving MCP profile is a conflict even when a runtime CLI copy exists", async () => {
  const status = createStatusService({
    resolve: launchReady,
    runner: healthyRunner(),
    skill: {
      async state() {
        return { entry_profile: "cli", registered: true, effective: false, in_sync: false, served_profile: "mcp", provider: "dsh-skills-manager-external", shadowed: true };
      },
    },
    inspectHostPath: () => "matches_runtime",
    nativeApp: nativeStub(),
    now: NOW,
  });
  const snapshot = await status.snapshot({});
  assert.equal(snapshot.skill.served_profile, "mcp");
  assert.ok(snapshot.next_actions.includes("CHECK_SKILL_CONFLICT"));
  assert.equal(snapshot.next_actions.includes("UPDATE_SKILL_COPY"), false);
});

test("invalidate drops the runtime TTL cache", async () => {
  let versionCalls = 0;
  const runner = {
    async runCli() { versionCalls += 1; return { exitCode: 0, stdout: "1.18.6\n", stderr: "" }; },
    async runNode() { return { exitCode: 0, stdout: "22.20.0", stderr: "" }; },
    async runAgentJson() { return { exitCode: 0, stdout: "", stderr: "", envelope: null }; },
  };
  const svc = service({ runner });
  await svc.snapshot();
  await svc.snapshot();
  assert.equal(versionCalls, 1);
  svc.invalidate();
  await svc.snapshot();
  assert.equal(versionCalls, 2);
});

test("a packed install without a host-injected Node reports NODE_UNAVAILABLE", async () => {
  const resolve = () => ({ ...launchReady(), rootSource: "dependency", nodeSource: "path" });
  const snapshot = await service({ resolve }).snapshot();
  assert.equal(snapshot.runtime.state, "invalid");
  assert.equal(snapshot.runtime.code, "NODE_UNAVAILABLE");
  assert.equal(snapshot.runtime.root_source, "dependency");
  assert.equal(snapshot.runtime.node_source, "path");
  assert.ok(snapshot.next_actions.includes("UPGRADE_DSH_HOST"));
  assert.ok(!snapshot.next_actions.includes("RUN_ZYMAIL_SETUP"));
});

test("a packed install does not probe a runtime whose Node is not host-selected", async () => {
  let cliCalls = 0;
  const runner = {
    async runCli() { cliCalls += 1; return { exitCode: 0, stdout: "1.18.6\n", stderr: "" }; },
    async runAgentJson() { return { envelope: null }; },
    async runNode() { return { exitCode: 0, stdout: "22.20.0", stderr: "" }; },
  };
  const snapshot = await service({
    resolve: () => ({ ...launchReady(), rootSource: "dependency", nodeSource: "standard_path" }),
    runner,
  }).snapshot();
  assert.equal(snapshot.runtime.code, "NODE_UNAVAILABLE");
  assert.equal(cliCalls, 0);
});

test("a packed install with a host-injected Node is verified normally", async () => {
  const snapshot = await service({
    resolve: () => ({ ...launchReady(), rootSource: "dependency", nodeSource: "config" }),
  }).snapshot();
  assert.equal(snapshot.runtime.state, "ready");
  assert.equal(snapshot.runtime.node_source, "config");
  assert.equal(snapshot.next_actions.includes("UPGRADE_DSH_HOST"), false);
});

test("concurrent snapshot calls coalesce in-flight runtime probes", async () => {
  let versionCalls = 0;
  const runner = {
    async runCli() {
      versionCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { exitCode: 0, stdout: "1.18.6\n", stderr: "" };
    },
    async runNode() { return { exitCode: 0, stdout: "22.20.0", stderr: "" }; },
  };
  const svc = service({ runner });
  const [a, b] = await Promise.all([svc.snapshot(), svc.snapshot()]);
  assert.equal(a.runtime.state, "ready");
  assert.equal(b.runtime.state, "ready");
  assert.equal(versionCalls, 1);
});

test("one caller's abort does not cancel another caller's runtime probe", async () => {
  let release;
  let started;
  const gate = new Promise((resolve) => { release = resolve; });
  const begun = new Promise((resolve) => { started = resolve; });
  let versionCalls = 0;
  const runner = {
    async runCli() {
      versionCalls += 1;
      started();
      await gate;
      return { exitCode: 0, stdout: "1.18.6\n", stderr: "" };
    },
    async runNode() { return { exitCode: 0, stdout: "22.20.0", stderr: "" }; },
  };
  const svc = service({ runner });
  const controller = new AbortController();
  const first = svc.snapshot({ signal: controller.signal });
  const second = svc.snapshot();
  await begun;
  controller.abort();
  await assert.rejects(first, (error) => error?.name === "AbortError");
  release();

  const snapshot = await second;
  assert.equal(snapshot.runtime.state, "ready");
  assert.equal(versionCalls, 1);
});

test("invalidate prevents an in-flight runtime probe from repopulating the cache", async () => {
  let release;
  let started;
  const gate = new Promise((resolve) => { release = resolve; });
  const begun = new Promise((resolve) => { started = resolve; });
  let versionCalls = 0;
  const runner = {
    async runCli() {
      versionCalls += 1;
      if (versionCalls === 1) {
        started();
        await gate;
      }
      return { exitCode: 0, stdout: "1.18.6\n", stderr: "" };
    },
    async runNode() { return { exitCode: 0, stdout: "22.20.0", stderr: "" }; },
    async runAgentJson() { return { envelope: null }; },
  };
  const svc = service({ runner });
  const stale = svc.snapshot();
  await begun;
  svc.invalidate();
  release();
  await stale;

  await svc.snapshot();
  assert.equal(versionCalls, 2);
});

test("requireHostNode=false preserves the pre-DEC-3 behaviour for rollback", async () => {
  const snapshot = await createStatusService({
    resolve: () => ({ ...launchReady(), rootSource: "dependency", nodeSource: "path" }),
    runner: healthyRunner(),
    skill: { state: async () => ({ entry_profile: "cli", effective: true }) },
    inspectHostPath: () => "matches_runtime",
    nativeApp: nativeStub(),
    requireHostNode: false,
    now: NOW,
  }).snapshot();
  assert.equal(snapshot.runtime.state, "ready");
});
