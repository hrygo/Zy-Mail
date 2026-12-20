import assert from "node:assert/strict";
import test from "node:test";

import { createSetupService } from "../src/setup.mjs";
import { NATIVE_APP_DOWNLOAD_URL } from "../src/native-app.mjs";

const GUIDE = "http://127.0.0.1:65275/dsh-mail/install-guide";
const checks = (overrides = {}) => [
  ["configuration.file", "healthy"], ["configuration.identity", "healthy"], ["session.file", "healthy"],
].map(([id, status]) => ({ id, status: overrides[id] ?? status }));
const doctor = (overrides = {}) => ({
  exitCode: 0, envelope: { status: "ready", code: "SETUP_STATUS_READY", data: { checks: checks(overrides) } },
});

function snap({ runtime = "ready", session = "ready", native = "installed" } = {}) {
  return {
    runtime: { state: runtime, code: null, product_version: "2.0.3" },
    remote_session: { state: session },
    native_app: {
      state: native, installed: native !== "missing", running: native === "running",
      holder: native === "running" ? "coremail-standalone" : null, platform_supported: true,
      download_url: "https://example.test/releases", install_guide_url: GUIDE,
    },
    skill: { effective: true, shadowed: false, in_sync: true },
  };
}

function makeHarness({ snapshots = [snap()], doctorResponse = doctor(), loginResponse = null, configureResponse = null } = {}) {
  const calls = [];
  let snapshotIndex = 0;
  const status = {
    async snapshot() { calls.push(["status"]); return snapshots[Math.min(snapshotIndex++, snapshots.length - 1)]; },
    invalidate() { calls.push(["invalidate"]); },
  };
  const runner = {
    async runAgentJson(args, options) {
      calls.push({ runner: "cli", args, options });
      if (args[0] === "doctor") return doctorResponse;
      if (args[0] === "configure") return configureResponse ?? { exitCode: 0, envelope: { status: "ready", code: "CONFIGURED" } };
      throw new Error("unexpected CLI args: " + args.join(" "));
    },
  };
  const loginRunner = {
    async runAgentJson(args, options) {
      calls.push({ runner: "login", args, options });
      return loginResponse ?? { exitCode: 0, envelope: { status: "ready", code: "LOGIN_READY" } };
    },
  };
  const openedLinks = [];
  let openResult = { ok: true };
  const setup = createSetupService({
    runner, loginRunner, status, resolveProduct: () => ({ ok: true }),
    guideUrl: GUIDE, wrapperPath: "/home/u/.local/bin/zy-mail", platform: "darwin", home: "/home/u",
    now: () => Date.parse("2026-12-20T00:00:00.000Z"),
    discoverStandalone: async () => ({ attached: false }),
    nativeApp: { probe: async () => snapshots[snapshots.length - 1].native_app ?? snap().native_app },
    openDeepLink: async (url) => { openedLinks.push(url); return openResult; },
  });
  return { setup, calls, openedLinks, setOpenResult(value) { openResult = value; }, loginTags: () => calls.filter((call) => call.runner === "login"), cliCalls: () => calls.filter((call) => call.runner === "cli") };
}

test("a missing native app becomes INSTALL_APP guidance with download links", async () => {
  const { setup } = makeHarness({ snapshots: [snap({ native: "missing" })] });
  const state = await setup.state({});
  assert.equal(state.schema_version, 1);
  assert.equal(state.webui.state, "not_installed");
  assert.equal(state.next_action.code, "INSTALL_APP");
  assert.equal(state.next_action.action, "install_guide");
  assert.equal(state.next_action.download_url, "https://example.test/releases");
  assert.equal(state.next_action.install_guide_url, GUIDE);
  assert.equal(state.next_action.command, null);
  assert.equal(state.native_app.state, "missing");
  assert.equal(state.download_url, "https://example.test/releases");
});

test("an installed but stopped native app projects to webui stopped and SETUP", async () => {
  const { setup } = makeHarness({ snapshots: [snap({ native: "installed" })] });
  const state = await setup.state({});
  assert.equal(state.webui.state, "stopped");
  assert.equal(state.next_action.code, "SETUP");
  assert.equal(state.native_app.state, "installed");
});

test("an attached native sidecar projects to webui running and OPEN, without any browser url validation", async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers ?? {} });
    const href = String(url);
    if (href.includes("/api/dashboard")) return { ok: true, json: async () => ({ unreadTotal: 3, priorityMail: 1, awaitingDraftsCount: 2, approvedDraftsCount: 0 }) };
    if (href.includes("/api/today/work-summary")) return { ok: true, json: async () => ({ pending_actions_total: 4 }) };
    if (href.includes("/api/emails")) return { ok: true, json: async () => ({ results: [{ id: 1001, subject: "Hello", from_name: "Alice", is_read: 0 }] }) };
    return { ok: false, json: async () => ({}) };
  };
  try {
    const { setup } = makeHarness({ snapshots: [snap({ native: "running" })] });
    let setupWithAttach;
    // build a second service with attached discovery and token
    setupWithAttach = createSetupService({
      runner: { runAgentJson: async () => doctor() },
      status: { snapshot: async () => snap({ native: "running" }), invalidate() {} },
      loginRunner: { runAgentJson: async () => ({ exitCode: 0, envelope: { status: "ready", code: "LOGIN_READY" } }) },
      resolveProduct: () => ({ ok: true }), guideUrl: GUIDE, wrapperPath: "/home/u/.local/bin/zy-mail",
      platform: "darwin", home: "/home/u", now: () => 0,
      nativeApp: { probe: async () => snap().native_app },
      discoverStandalone: async () => ({ attached: true, origin: "http://127.0.0.1:54321", localApiToken: "local-token" }),
      openDeepLink: async () => ({ ok: true }),
    });
    const state = await setupWithAttach.state({ fresh: true });
    assert.equal(state.webui.state, "running");
    assert.equal(state.webui.url, "http://127.0.0.1:54321/");
    assert.equal(state.webui.attached_standalone, true);
    assert.equal(state.next_action.code, "OPEN");
    assert.equal(state.notifications.mail, 3);
    assert.equal(state.notifications.draft, 2);
    assert.equal(state.recent_mails.length, 1);
    assert.ok(calls.some((call) => call.headers["x-coremail-local-token"] === "local-token"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("runtime failure maps to RETRY before any native app guidance", async () => {
  const { setup, cliCalls } = makeHarness({ snapshots: [snap({ runtime: "invalid", native: "missing" })] });
  const state = await setup.state({});
  assert.equal(state.next_action.code, "RETRY");
  assert.equal(cliCalls().some((call) => call.args[0] === "doctor"), false);
});

test("missing configuration maps to ONBOARD identity_form and keeps the 1.x command fields", async () => {
  const { setup } = makeHarness({ snapshots: [snap()], doctorResponse: doctor({ ["configuration.file"]: "needs_action" }) });
  const state = await setup.state({});
  assert.equal(state.configuration.state, "required");
  assert.equal(state.next_action.code, "ONBOARD");
  assert.equal(state.next_action.action, "identity_form");
  assert.deepEqual(state.next_action.fields, ["name", "email"]);
  assert.equal(state.next_action.command, "zy-mail onboard");
});

test("a missing session maps to native-app LOGIN without a browser command", async () => {
  const { setup } = makeHarness({ snapshots: [snap({ session: "login_required" })] });
  const state = await setup.state({});
  assert.equal(state.session.state, "login_required");
  assert.equal(state.next_action.code, "LOGIN");
  assert.equal(state.next_action.action, "native_login");
  assert.equal(state.next_action.command, null);
  assert.equal(JSON.stringify(state).includes("--browser-only"), false);
});

test("applyIdentity writes the identity through configure --stdin-json and never puts a password in the payload", async () => {
  const { setup, cliCalls } = makeHarness({ snapshots: [snap()], doctorResponse: doctor({ ["configuration.identity"]: "needs_action" }) });
  const result = await setup.applyIdentity({ name: "张三", email: "zhang@example.com" });
  assert.equal(result.state, "ready");
  assert.equal(result.code, "EMAIL_IDENTITY_SAVED");
  const call = cliCalls().find((entry) => entry.args[0] === "configure");
  assert.deepEqual(call.args, ["configure", "--stdin-json"]);
  assert.equal(JSON.parse(call.options.stdinText).name, "张三");
  assert.equal(JSON.parse(call.options.stdinText).email, "zhang@example.com");
  assert.deepEqual(Object.keys(JSON.parse(call.options.stdinText)).sort(), ["email", "name"]);
});

test("startLogin asks the CLI for the native-app handoff and opens zy-mail://auth/login", async () => {
  const loginResponse = {
    exitCode: 10,
    envelope: { status: "needs_user_action", code: "LOGIN_IN_NATIVE_APP", data: { deep_link: "zy-mail://auth/login" } },
  };
  const { setup, loginTags, openedLinks } = makeHarness({ snapshots: [snap({ session: "login_required" })], loginResponse });
  const result = await setup.startLogin({});
  assert.equal(result.state, "ready");
  assert.equal(result.code, "EMAIL_LOGIN_HANDOFF");
  assert.equal(result.deep_link, "zy-mail://auth/login");
  assert.deepEqual(loginTags()[0].args, ["login"]);
  assert.deepEqual(openedLinks, ["zy-mail://auth/login"]);
  assert.equal(JSON.stringify(openedLinks).includes("--browser-only"), false);
});

test("startLogin reports failure off a rejected deep-link open", async () => {
  const loginResponse = {
    exitCode: 10,
    envelope: { status: "needs_user_action", code: "LOGIN_IN_NATIVE_APP", data: { deep_link: "zy-mail://auth/login" } },
  };
  const { setup, setOpenResult } = makeHarness({ snapshots: [snap({ session: "login_required" })], loginResponse });
  setOpenResult({ ok: false });
  const result = await setup.startLogin({});
  assert.equal(result.state, "error");
  assert.equal(result.code, "EMAIL_DEEP_LINK_OPEN_FAILED");
});

test("startLogin reports a ready session after LOGIN_READY without a deep link", async () => {
  const { setup, openedLinks } = makeHarness({ snapshots: [snap()] });
  const result = await setup.startLogin({});
  assert.equal(result.state, "ready");
  assert.equal(result.code, "EMAIL_LOGIN_READY");
  assert.deepEqual(openedLinks, []);
});

test("a login handoff that arrived over desktop-ipc does not also open a deep link", async () => {
  const loginResponse = {
    exitCode: 10,
    envelope: { status: "needs_user_action", code: "LOGIN_IN_NATIVE_APP", data: { deep_link: "zy-mail://auth/login", via: "desktop-ipc" } },
  };
  const { setup, openedLinks } = makeHarness({ snapshots: [snap()], loginResponse });
  const result = await setup.startLogin({});
  assert.equal(result.state, "ready");
  assert.equal(result.via, "desktop-ipc");
  assert.deepEqual(openedLinks, []);
});

test("ensureWebui does not install anything and returns app download guidance when the app is missing", async () => {
  const { setup, cliCalls, openedLinks } = makeHarness({ snapshots: [snap({ native: "missing" })] });
  const result = await setup.ensureWebui({ confirmed: true });
  assert.equal(result.state, "app_required");
  assert.equal(result.code, "EMAIL_APP_NOT_INSTALLED");
  assert.equal(result.download_url, "https://example.test/releases");
  assert.equal(result.install_guide_url, GUIDE);
  assert.deepEqual(openedLinks, []);
  assert.equal(cliCalls().some((call) => call.args[0] === "install" || call.args[0] === "webui"), false);
});

test("startLogin returns app_required when the native app is missing and rejects unexpected deep links", async () => {
  const missing = makeHarness({ snapshots: [snap({ native: "missing" })] });
  const missingResult = await missing.setup.startLogin({});
  assert.equal(missingResult.state, "app_required");
  assert.equal(missingResult.code, "EMAIL_APP_NOT_INSTALLED");

  const tampered = makeHarness({
    snapshots: [snap({ session: "login_required" })],
    loginResponse: {
      exitCode: 10,
      envelope: { status: "needs_user_action", code: "LOGIN_IN_NATIVE_APP", data: { deep_link: "https://evil.example/phish" } },
    },
  });
  const tamperedResult = await tampered.setup.startLogin({});
  assert.equal(tamperedResult.state, "error");
  assert.equal(tamperedResult.code, "EMAIL_LOGIN_FAILED");
  assert.deepEqual(tampered.openedLinks, []);
});

test("ensureWebui asks the installed native app to open via zy-mail://open", async () => {
  const { setup, openedLinks } = makeHarness({ snapshots: [snap({ native: "installed" })] });
  const result = await setup.ensureWebui({ confirmed: true });
  assert.equal(result.state, "ready");
  assert.equal(result.code, "EMAIL_READY");
  assert.equal(result.via, "deep-link");
  assert.deepEqual(openedLinks, ["zy-mail://open"]);
});

test("ensureWebui requires confirmation and does not start when login is missing", async () => {
  const unconfirmed = makeHarness();
  assert.equal((await unconfirmed.setup.ensureWebui({})).code, "EMAIL_CONFIRM_REQUIRED");
  const { setup, openedLinks } = makeHarness({ snapshots: [snap({ session: "login_required" })] });
  const result = await setup.ensureWebui({ confirmed: true });
  assert.equal(result.state, "login_required");
  assert.equal(result.code, "EMAIL_LOGIN_REQUIRED");
  assert.deepEqual(openedLinks, []);
});

test("performAction opens the app, a view, a mail, and a draft review through navigation-only deep links", async () => {
  const { setup, openedLinks } = makeHarness();
  assert.equal((await setup.performAction("open")).deep_link, "zy-mail://open");
  assert.equal((await setup.performAction("open_view", { view: "today" })).deep_link, "zy-mail://view/today");
  assert.equal((await setup.performAction("open_mail", { message_id: "42" })).deep_link, "zy-mail://mail/42");
  assert.equal((await setup.performAction("review_draft", { draft_id: "dr_abc" })).deep_link, "zy-mail://draft/dr_abc/approve");
  assert.equal((await setup.performAction("open_view", { view: "bogus" })).code, "EMAIL_VIEW_INVALID");
  assert.equal((await setup.performAction("open_mail", { message_id: "0" })).code, "EMAIL_MESSAGE_ID_INVALID");
  assert.equal((await setup.performAction("review_draft", { draft_id: "nope" })).code, "EMAIL_DRAFT_ID_INVALID");
  assert.deepEqual(openedLinks, ["zy-mail://open", "zy-mail://view/today", "zy-mail://mail/42", "zy-mail://draft/dr_abc/approve"]);
});

test("performAction reports app guidance when the native app is missing", async () => {
  const { setup, openedLinks } = makeHarness({ snapshots: [snap({ native: "missing" })] });
  const result = await setup.performAction("open");
  assert.equal(result.state, "app_required");
  assert.equal(result.code, "EMAIL_APP_NOT_INSTALLED");
  assert.deepEqual(openedLinks, []);
});

test("performAction returns a fixed invalid-action error for anything outside the whitelist", async () => {
  const { setup } = makeHarness();
  const result = await setup.performAction("send", {});
  assert.equal(result.state, "error");
  assert.equal(result.code, "EMAIL_ACTION_INVALID");
});

test("NODE_UNAVAILABLE stays a distinct host action before app guidance", async () => {
  const failing = snap({ runtime: "invalid", native: "missing" });
  failing.runtime.code = "NODE_UNAVAILABLE";
  const { setup } = makeHarness({ snapshots: [failing] });
  const state = await setup.state({});
  assert.equal(state.next_action.code, "NODE_UNAVAILABLE");
});

test("the default download URL falls back to the public release page", async () => {
  const { setup } = makeHarness({ snapshots: [snap({ native: "missing" })] });
  const state = await setup.state({});
  assert.ok(state.next_action.download_url);
  assert.equal(state.next_action.download_url, "https://example.test/releases");
  assert.ok(NATIVE_APP_DOWNLOAD_URL.startsWith("https://"));
});
