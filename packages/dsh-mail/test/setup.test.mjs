import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createSetupService } from "../src/setup.mjs";

function snapshot({ runtime = "ready", session = "ready", webui = "stopped", url = null, skill = {} } = {}) {
  return {
    runtime: { state: runtime, product_version: "1.19.0", code: null },
    remote_session: { state: session },
    webui: { state: webui, url },
    skill: {
      effective: true,
      shadowed: false,
      in_sync: true,
      ...skill,
    },
  };
}

function doctorWith(overrides = {}) {
  const checks = [
    { id: "configuration.file", status: "healthy" },
    { id: "configuration.identity", status: "healthy" },
    { id: "session.file", status: "healthy" },
  ].map((check) => ({ ...check, status: overrides[check.id] ?? check.status }));
  return { exitCode: 0, envelope: { status: "ready", code: "SETUP_STATUS_READY", data: { checks } } };
}

function makeHarness({
  snapshots = [snapshot()],
  doctor = doctorWith(),
  install = { exitCode: 0, envelope: { status: "ready", code: "PAYLOAD_READY", data: {} } },
  start = { exitCode: 0, envelope: { status: "ready", data: { state: "running", url: "http://127.0.0.1:12345/" } } },
  resolveProduct = () => ({ ok: true, executable: "/usr/bin/node", product: { cliPath: "/opt/zy-mail/bin/zy-mail.js", version: "1.19.0" } }),
  registry = null,
  offline = null,
  wrapperPath = "/home/u/.local/bin/zy-mail",
  guideUrl = "http://127.0.0.1:65275/dsh-mail/install-guide",
  agentResponses = {},
  runLogin,
} = {}) {
  const calls = [];
  const counters = { registry: 0, offline: 0 };
  let index = 0;
  const status = {
    async snapshot() {
      calls.push(["status"]);
      return snapshots[Math.min(index++, snapshots.length - 1)];
    },
    invalidate() { calls.push(["invalidate"]); },
  };
  const runner = {
    async runAgentJson(args, options) {
      calls.push({ args, options });
      if (Object.hasOwn(agentResponses, args[0])) {
        const response = agentResponses[args[0]];
        return typeof response === "function" ? response(args, options) : response;
      }
      if (args[0] === "doctor") return doctor;
      if (args[0] === "install") return install;
      if (args[0] === "webui") return start;
      throw new Error(`unexpected args: ${args.join(" ")}`);
    },
  };
  const setup = createSetupService({
    runner,
    ...(runLogin ? { loginRunner: { runAgentJson: runLogin } } : {}),
    status,
    resolveProduct,
    getRegistry: async () => { counters.registry += 1; return registry; },
    getOfflinePackage: async () => {
      counters.offline += 1;
      return typeof offline === "function" ? offline() : offline;
    },
    guideUrl,
    wrapperPath,
    platform: "darwin",
    home: "/home/u",
    now: () => Date.parse("2026-11-08T00:00:00.000Z"),
  });
  return { setup, status, calls, counters };
}

test("state maps runtime failure to RETRY before reading doctor", async () => {
  const { setup, calls } = makeHarness({ snapshots: [snapshot({ runtime: "invalid", session: "unknown" })] });
  const state = await setup.state({});
  assert.equal(state.runtime.state, "invalid");
  assert.equal(state.configuration.state, "unknown");
  assert.equal(state.next_action.code, "RETRY");
  assert.equal(calls.some((call) => call?.args?.[0] === "doctor"), false);
});

test("state reports both versions for a locked-version failure", async () => {
  const snap = snapshot({ runtime: "invalid", session: "unknown" });
  snap.runtime = {
    state: "invalid",
    code: "VERSION_MISMATCH",
    product_version: "1.20.0",
    expected_version: "1.19.10",
  };
  const { setup } = makeHarness({ snapshots: [snap] });
  const state = await setup.state({});
  assert.equal(state.runtime.code, "VERSION_MISMATCH");
  assert.equal(state.runtime.running_version, "1.19.10");
  assert.equal(state.runtime.disk_version, "1.20.0");
});

test("state maps missing configuration to ONBOARD with a terminal command", async () => {
  const { setup, calls } = makeHarness({
    snapshots: [snapshot({ session: "unknown" })],
    doctor: doctorWith({ "configuration.file": "needs_action" }),
  });
  const state = await setup.state({});
  assert.equal(state.configuration.state, "required");
  assert.deepEqual(calls.find((call) => call?.args?.[0] === "doctor")?.args, ["doctor", "--setup-status"]);
  assert.equal(state.next_action.code, "ONBOARD");
  assert.equal(state.next_action.command, "zy-mail onboard");
  assert.match(state.next_action.absolute_command, /onboard$/u);
  assert.equal(calls.some((call) => call?.args?.[0] === "install"), false);
});

test("state uses the lightweight doctor for identity and the running WebUI for session state", async () => {
  const { setup, calls } = makeHarness({ snapshots: [snapshot({ session: "login_required" })] });
  const state = await setup.state({});
  assert.equal(state.session.state, "login_required");
  assert.equal(state.next_action.code, "LOGIN");
  assert.equal(state.next_action.command, "zy-mail login --browser-only");
  assert.deepEqual(calls.find((call) => call?.args?.[0] === "doctor")?.args, ["doctor", "--setup-status"]);
});

test("a running WebUI cannot establish a missing identity or override a failed doctor receipt", async () => {
  const snapshots = [snapshot({ webui: "running", url: "http://127.0.0.1:12345/" })];
  const missing = makeHarness({ snapshots, doctor: doctorWith({ "configuration.identity": "needs_action" }) });
  assert.equal((await missing.setup.state()).next_action.code, "ONBOARD");
  const failed = makeHarness({ snapshots, doctor: { ...doctorWith(), exitCode: 1 } });
  assert.equal((await failed.setup.state()).next_action.code, "RETRY");
});

test("login handoff uses the resolved product even when another wrapper exists", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "dsh-mail-wrapper-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const wrapperPath = join(directory, "other-wrapper");
  writeFileSync(wrapperPath, "other runtime");
  const setup = createSetupService({
    runner: { runAgentJson: async () => doctorWith() },
    status: { snapshot: async () => snapshot({ session: "login_required" }) },
    resolveProduct: () => ({ ok: true, executable: "/custom/node", product: { cliPath: "/custom/zymail/bin/zy-mail.js" } }),
    wrapperPath,
    platform: "darwin",
  });
  const state = await setup.state();
  assert.equal(state.next_action.absolute_command, "'/custom/node' '/custom/zymail/bin/zy-mail.js' login --browser-only");
});

test("onboarding handoff uses the resolved product without an installed wrapper", async () => {
  const setup = createSetupService({
    runner: { runAgentJson: async () => doctorWith({ "configuration.file": "needs_action" }) },
    status: { snapshot: async () => snapshot({ session: "unknown" }) },
    resolveProduct: () => ({ ok: true, executable: "/custom/node", product: { cliPath: "/custom/zymail/bin/zy-mail.js" } }),
    wrapperPath: null,
    platform: "darwin",
  });
  const state = await setup.state();
  assert.equal(state.next_action.absolute_command, "'/custom/node' '/custom/zymail/bin/zy-mail.js' onboard");
});

test("state fails closed when doctor reports only one configuration check", async () => {
  const { setup } = makeHarness({
    snapshots: [snapshot({ session: "unknown" })],
    doctor: { exitCode: 0, envelope: { status: "ready", code: "SETUP_STATUS_READY", data: { checks: [{ id: "configuration.file", status: "healthy" }, { id: "session.file", status: "healthy" }] } } },
  });
  assert.equal((await setup.state({})).configuration.state, "unknown");
  assert.equal((await setup.state({})).next_action.code, "RETRY");
});

test("state fails closed for unknown configuration and session", async () => {
  const config = makeHarness({
    snapshots: [snapshot({ session: "unknown" })],
    doctor: doctorWith({ "configuration.file": "unknown" }),
  });
  assert.equal((await config.setup.state({})).next_action.code, "RETRY");

  const session = makeHarness({
    snapshots: [snapshot({ session: "unknown" })],
    doctor: doctorWith({ "session.file": "unknown" }),
  });
  assert.equal((await session.setup.state({})).next_action.code, "LOGIN");
});

test("state exposes SETUP, OPEN and RETRY for the WebUI boundary", async () => {
  const stopped = await makeHarness({ snapshots: [snapshot({ webui: "stopped" })] }).setup.state({});
  assert.equal(stopped.next_action.code, "SETUP");

  const running = await makeHarness({
    snapshots: [snapshot({ webui: "running", url: "http://127.0.0.1:12345/" })],
  }).setup.state({});
  assert.equal(running.webui.state, "running");
  assert.equal(running.next_action.code, "OPEN");

  const invalid = await makeHarness({
    snapshots: [snapshot({ webui: "running", url: "https://example.com/" })],
  }).setup.state({});
  assert.equal(invalid.webui.state, "invalid");
  assert.equal(invalid.next_action.code, "RETRY");
});

test("state keeps guide_url null when the Host has no web server", async () => {
  const { setup } = makeHarness({ guideUrl: null });
  assert.equal((await setup.state({})).guide_url, null);
});

test("state reads notifications from the loopback WebUI when running", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      const href = String(url);
      if (href.endsWith("/api/dashboard")) {
        return { ok: true, json: async () => ({ unreadTotal: 5 }) };
      }
      if (href.endsWith("/api/today/work-summary")) {
        return { ok: true, json: async () => ({ pending_actions_total: 3 }) };
      }
      return { ok: false, status: 404 };
    };
    const running = await makeHarness({
      snapshots: [snapshot({ webui: "running", url: "http://127.0.0.1:12345/" })],
    }).setup.state({});
    assert.deepEqual(running.notifications, {
      mail: 5,
      priority_mail: null,
      action: 3,
      draft: null,
      approved_draft: null,
    });
    assert.deepEqual(running.agent, {
      cli: { state: "unverified", host_path: "unknown" },
      config_issues: [],
      skill_effective: true,
      skill_shadowed: false,
      skill_in_sync: true,
    });

    // With awaiting drafts count and priority mail
    globalThis.fetch = async (url) => {
      const href = String(url);
      if (href.endsWith("/api/dashboard")) {
        return { ok: true, json: async () => ({ unreadTotal: 5, priorityMail: 2, awaitingDraftsCount: 2, approvedDraftsCount: 1 }) };
      }
      if (href.endsWith("/api/today/work-summary")) {
        return { ok: true, json: async () => ({ pending_actions_total: 3 }) };
      }
      if (href.includes("/api/emails?")) {
        return {
          ok: true,
          json: async () => ({
            results: [
              { id: 1042, level: "P0", subject: "Q2 架构评审纪要", from_name: "张敏", from_addr: "zhangmin@example.com", is_read: 0, api_mid: "2:1tbiAgEDBGqdZssOnwAAmP", text_body: "secret body" },
            ],
          }),
        };
      }
      return { ok: false, status: 404 };
    };
    const runningWithDrafts = await makeHarness({
      snapshots: [snapshot({ webui: "running", url: "http://127.0.0.1:12345/" })],
    }).setup.state({});
    assert.deepEqual(runningWithDrafts.notifications, {
      mail: 5,
      priority_mail: 2,
      action: 3,
      draft: 2,
      approved_draft: 1,
    });
    assert.deepEqual(runningWithDrafts.recent_mails, [
      { id: 1042, level: "P0", subject: "Q2 架构评审纪要", sender: "张敏", unread: true, api_mid: "2:1tbiAgEDBGqdZssOnwAAmP" },
    ]);

    // Fallback when requests fail
    globalThis.fetch = async () => ({ ok: false, status: 500 });
    const failing = await makeHarness({
      snapshots: [snapshot({ webui: "running", url: "http://127.0.0.1:12345/" })],
    }).setup.state({});
    assert.equal(failing.notifications, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("recent mail exposes only valid API identifiers", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes("/api/emails?")) {
        return { ok: true, json: async () => ({ results: [
          { id: 1, api_mid: "2:valid-mid" },
          { id: 2, api_mid: "2:bad\ninstruction" },
          { id: 3 },
          { id: 4, api_mid: 123 },
          { id: 5, api_mid: "x".repeat(129) },
        ] }) };
      }
      return { ok: false, status: 404 };
    };
    const state = await makeHarness({
      snapshots: [snapshot({ webui: "running", url: "http://127.0.0.1:12345/" })],
    }).setup.state({});
    assert.deepEqual(state.recent_mails.map((mail) => mail.id), [1, 2, 3, 4, 5]);
    assert.equal(state.recent_mails[0].api_mid, "2:valid-mid");
    for (const mail of state.recent_mails.slice(1)) {
      assert.equal(Object.hasOwn(mail, "api_mid"), false);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ensureWebui requires explicit confirmation", async () => {
  const { setup, calls } = makeHarness();
  const result = await setup.ensureWebui({ confirmed: false });
  assert.equal(result.code, "EMAIL_CONFIRM_REQUIRED");
  assert.equal(calls.some((call) => call?.args?.[0] === "install"), false);
});

test("ensureWebui does not install when configuration or login is missing", async () => {
  const config = makeHarness({
    snapshots: [snapshot({ session: "unknown" })],
    doctor: doctorWith({ "configuration.file": "needs_action" }),
  });
  const configResult = await config.setup.ensureWebui({ confirmed: true });
  assert.equal(configResult.code, "EMAIL_ONBOARD_REQUIRED");
  assert.equal(config.calls.some((call) => call?.args?.[0] === "install"), false);

  const login = makeHarness({ snapshots: [snapshot({ session: "login_required" })] });
  const loginResult = await login.setup.ensureWebui({ confirmed: true });
  assert.equal(loginResult.code, "EMAIL_LOGIN_REQUIRED");
  assert.equal(login.calls.some((call) => call?.args?.[0] === "install"), false);
});

test("ensureWebui installs payload and starts the service only after preflight", async () => {
  const { setup, calls } = makeHarness({
    snapshots: [snapshot({ webui: "stopped" })],
    registry: "https://registry.example.com",
  });
  const result = await setup.ensureWebui({ confirmed: true });
  assert.equal(result.state, "ready");
  assert.equal(result.url, "http://127.0.0.1:12345/");
  const install = calls.find((call) => call?.args?.[0] === "install");
  assert.ok(install.args.includes("--payload-only"));
  assert.ok(install.args.includes("--registry"));
  assert.ok(calls.some((call) => call?.args?.[0] === "webui" && call.args.includes("--no-open")));
  assert.ok(calls.some((call) => call[0] === "invalidate"));
});

test("ensureWebui refuses to install while the WebUI state is unknown", async () => {
  const { setup, calls } = makeHarness({ snapshots: [snapshot({ webui: "unknown" })] });
  const result = await setup.ensureWebui({ confirmed: true });
  assert.equal(result.code, "EMAIL_STATE_UNKNOWN");
  assert.equal(calls.some((call) => call?.args?.[0] === "install"), false);
  assert.equal(calls.some((call) => call?.args?.[0] === "webui"), false);
});

test("ensureWebui treats a payload failure as terminal and does not start", async () => {
  const { setup, calls } = makeHarness({
    snapshots: [snapshot()],
    install: { envelope: { status: "failed", code: "NPM_NOT_FOUND", data: {} } },
  });
  const result = await setup.ensureWebui({ confirmed: true });
  assert.equal(result.code, "EMAIL_PAYLOAD_FAILED");
  assert.equal(calls.some((call) => call?.args?.[0] === "webui"), false);
});

test("offline install failures map to actionable codes instead of a generic failure", async () => {
  const cases = [
    ["OFFLINE_PACKAGE_MISSING", "EMAIL_OFFLINE_BUNDLE_MISSING"],
    ["OFFLINE_PACKAGE_INVALID", "EMAIL_OFFLINE_BUNDLE_INVALID"],
    ["OFFLINE_PACKAGE_TOO_LARGE", "EMAIL_OFFLINE_BUNDLE_INVALID"],
    ["OFFLINE_VERSION_MISMATCH", "EMAIL_OFFLINE_VERSION_MISMATCH"],
    ["NODE_UNAVAILABLE", "EMAIL_RUNTIME_INVALID"],
    ["INSTALL_IN_PROGRESS", "EMAIL_SETUP_BUSY"],
  ];
  for (const [upstream, expected] of cases) {
    const { setup, calls } = makeHarness({
      snapshots: [snapshot()],
      install: { envelope: { status: "failed", code: upstream, data: {} } },
    });
    const result = await setup.ensureWebui({ confirmed: true });
    assert.equal(result.code, expected, upstream);
    assert.equal(result.upstream_code, upstream);
    assert.notEqual(result.message, "runtime payload installation failed", upstream);
    assert.equal(calls.some((call) => call?.args?.[0] === "webui"), false);
  }
});

test("ensureWebui rejects a start envelope without running state", async () => {
  const { setup } = makeHarness({
    snapshots: [snapshot()],
    start: { exitCode: 0, envelope: { status: "ready", data: { state: "degraded", url: "http://127.0.0.1:12345/" } } },
  });
  const result = await setup.ensureWebui({ confirmed: true });
  assert.equal(result.code, "EMAIL_SERVICE_FAILED");
});

test("ensureWebui rejects an invalid loopback URL", async () => {
  const { setup } = makeHarness({
    snapshots: [snapshot()],
    start: { exitCode: 0, envelope: { status: "ready", data: { state: "running", url: "http://localhost:12345/" } } },
  });
  const result = await setup.ensureWebui({ confirmed: true });
  assert.equal(result.code, "EMAIL_INVALID_URL");
});

test("two concurrent ensureWebui calls share one install/start", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const snapshots = [snapshot()];
  const { setup, calls } = makeHarness({
    snapshots,
    install: { envelope: { status: "ready", code: "PAYLOAD_READY", data: {} } },
  });
  const original = setup.ensureWebui;
  // The service itself must single-flight; a slow fake runner exposes the second call.
  const runner = { runAgentJson: async (args, options) => {
    if (args[0] === "install") await gate;
    return args[0] === "doctor" ? doctorWith() : args[0] === "install"
      ? { envelope: { status: "ready", code: "PAYLOAD_READY", data: {} } }
      : { envelope: { status: "ready", data: { state: "running", url: "http://127.0.0.1:12345/" } } };
  } };
  const status = { snapshot: async () => snapshots[0], invalidate() {} };
  const service = (await import("../src/setup.mjs")).createSetupService({
    runner, status,
    resolveProduct: () => ({ ok: true, executable: "/usr/bin/node", product: { cliPath: "/opt/zy-mail/bin/zy-mail.js", version: "1.19.0" } }),
    getRegistry: async () => null,
    wrapperPath: "/home/u/.local/bin/zy-mail", platform: "darwin", home: "/home/u",
  });
  const first = service.ensureWebui({ confirmed: true });
  const second = service.ensureWebui({ confirmed: true });
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a, b);
  assert.equal(original === setup.ensureWebui, true);
});

test("recent_mails merges open P0 and unread P1/P2 mails, excludes handled/spam, and extracts attachment/date/pending_actions metadata", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      const href = String(url);
      if (href.includes("triage_state=open")) {
        return {
          ok: true,
          json: async () => ({
            results: [
              { id: 101, level: "P0", subject: "P0 紧急故障", from_name: "运维", is_read: 0, has_attachment: 1, pending_action_count: 2, date: "2026-11-10T10:00:00+08:00" },
            ],
          }),
        };
      }
      if (href.includes("read_status=unread")) {
        return {
          ok: true,
          json: async () => ({
            results: [
              { id: 101, level: "P0", subject: "P0 紧急故障", from_name: "运维", is_read: 0, has_attachment: 1, pending_action_count: 2, date: "2026-11-10T10:00:00+08:00", triage_state: "open" },
              { id: 102, level: "P1", subject: "P1 待处理评审", from_name: "架构组", is_read: 0, has_attachment: 0, pending_action_count: 1, date: "2026-11-10T11:30:00+08:00", triage_state: null },
              { id: 103, level: "P1", subject: "已归档旧邮件", from_name: "测试", is_read: 0, triage_state: "handled" },
            ],
          }),
        };
      }
      return { ok: false, status: 404 };
    };
    const state = await makeHarness({
      snapshots: [snapshot({ webui: "running", url: "http://127.0.0.1:12345/" })],
    }).setup.state({});

    assert.equal(state.recent_mails.length, 2);
    assert.deepEqual(state.recent_mails[0], {
      id: 101,
      level: "P0",
      subject: "P0 紧急故障",
      sender: "运维",
      unread: true,
      has_attachment: true,
      date: "2026-11-10T10:00:00+08:00",
      pending_actions: 2,
    });
    assert.deepEqual(state.recent_mails[1], {
      id: 102,
      level: "P1",
      subject: "P1 待处理评审",
      sender: "架构组",
      unread: true,
      date: "2026-11-10T11:30:00+08:00",
      pending_actions: 1,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("state query supports #id exact lookup and multi-word keyword_mode=all_words search", async () => {
  const originalFetch = globalThis.fetch;
  try {
    const requestedUrls = [];
    globalThis.fetch = async (url) => {
      const href = String(url);
      requestedUrls.push(href);
      if (href.endsWith("/api/emails/1042")) {
        return {
          ok: true,
          json: async () => ({
            email: { id: 1042, level: "P0", subject: "按ID精确命中的邮件", from_name: "张敏", is_read: 0 },
            actions: [{ id: 1, status: "pending" }, { id: 2, status: "done" }],
          }),
        };
      }
      if (href.includes("/api/emails?")) {
        return {
          ok: true,
          json: async () => ({
            results: [
              { id: 2001, level: "P1", subject: "网关架构评审", from_name: "张敏", is_read: 1 },
            ],
          }),
        };
      }
      return { ok: false, status: 404 };
    };

    const { setup } = makeHarness({
      snapshots: [snapshot({ webui: "running", url: "http://127.0.0.1:12345/" })],
    });
    const byIdState = await setup.state({ query: "#1042" });
    assert.equal(byIdState.recent_mails[0].id, 1042);
    assert.equal(byIdState.recent_mails[0].pending_actions, 1);

    requestedUrls.length = 0;
    await setup.state({ query: "张敏 架构" });
    assert.ok(requestedUrls.some((u) => u.includes("keyword_mode=all_words")), "multi-word query uses keyword_mode=all_words");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// Panel-first actions: `action` is what the UI executes, `command` is only a
// diagnostics fallback. No clipboard step is on the primary path any more.
test("next actions are executable panel actions, not copy-to-terminal commands", async () => {
  const onboard = makeHarness({
    snapshots: [snapshot({ session: "unknown" })],
    doctor: doctorWith({ "configuration.file": "needs_action" }),
  });
  const onboardState = await onboard.setup.state({});
  assert.equal(onboardState.next_action.code, "ONBOARD");
  assert.equal(onboardState.next_action.action, "identity_form");
  assert.deepEqual(onboardState.next_action.fields, ["name", "email"]);

  const login = makeHarness({ snapshots: [snapshot({ session: "login_required" })] });
  const loginState = await login.setup.state({});
  assert.equal(loginState.next_action.code, "LOGIN");
  assert.equal(loginState.next_action.action, "browser_login");
});

test("a missing host Node is a distinct next action", async () => {
  const broken = {
    ...snapshot({ runtime: "invalid" }),
    runtime: { state: "invalid", code: "NODE_UNAVAILABLE", product_version: null },
  };
  const { setup } = makeHarness({ snapshots: [broken] });
  const state = await setup.state({});
  assert.equal(state.runtime.state, "invalid");
  assert.equal(state.next_action.code, "NODE_UNAVAILABLE");
  assert.equal(state.next_action.action, "upgrade_host");
  assert.equal(state.next_action.command, null);
});

test("applyIdentity writes only name/email through the non-secret configure channel", async () => {
  const { setup, calls } = makeHarness({
    doctor: doctorWith({ "configuration.identity": "needs_action" }),
    agentResponses: { configure: { exitCode: 0, envelope: { status: "ready", code: "CONFIGURED" } } },
  });
  const result = await setup.applyIdentity({ name: "  张敏  ", email: " zhang@example.com " });
  assert.equal(result.state, "ready");
  assert.equal(result.code, "EMAIL_IDENTITY_SAVED");
  assert.equal(result.next_action, "LOGIN");
  const configure = calls.find((call) => call?.args?.[0] === "configure");
  assert.deepEqual(configure.args, ["configure", "--stdin-json"]);
  assert.deepEqual(JSON.parse(configure.options.stdinText), { name: "张敏", email: "zhang@example.com" });
  assert.ok(calls.some((call) => call?.[0] === "invalidate"), "status caches are dropped after a config write");
});

test("applyIdentity rejects malformed or unexpected fields before invoking the CLI", async () => {
  const cases = [
    { name: "", email: "a@example.com" },
    { name: "A", email: "not-an-email" },
    { name: "A".repeat(121), email: "a@example.com" },
    { name: "A\u0000B", email: "a@example.com" },
    { name: "A", email: "a@example.com", password: "secret" },
  ];
  for (const input of cases) {
    const { setup, calls } = makeHarness({
      doctor: doctorWith({ "configuration.identity": "needs_action" }),
      agentResponses: { configure: { exitCode: 0, envelope: { status: "ready", code: "CONFIGURED" } } },
    });
    const result = await setup.applyIdentity(input);
    // Extra fields are dropped by the fixed shape, not forwarded to the CLI.
    if (Object.hasOwn(input, "password")) {
      assert.equal(result.code, "EMAIL_IDENTITY_SAVED");
      const configure = calls.find((call) => call?.args?.[0] === "configure");
      assert.equal(configure.options.stdinText.includes("password"), false);
    } else {
      assert.equal(result.code, "EMAIL_IDENTITY_INVALID");
      assert.equal(calls.some((call) => call?.args?.[0] === "configure"), false);
    }
  }
});

test("applyIdentity refuses to write through an unusable runtime", async () => {
  const { setup, calls } = makeHarness({ snapshots: [snapshot({ runtime: "invalid" })] });
  const result = await setup.applyIdentity({ name: "张敏", email: "zhang@example.com" });
  assert.equal(result.code, "EMAIL_RUNTIME_INVALID");
  assert.equal(calls.some((call) => call?.args?.[0] === "configure"), false);
});

test("applyIdentity reports a rejected configuration without pretending success", async () => {
  const { setup } = makeHarness({
    doctor: doctorWith({ "configuration.identity": "needs_action" }),
    agentResponses: { configure: () => ({ envelope: { status: "failed", code: "INVALID_ARGUMENT" } }) },
  });
  const result = await setup.applyIdentity({ name: "张敏", email: "zhang@example.com" });
  assert.equal(result.state, "error");
  assert.equal(result.code, "EMAIL_IDENTITY_FAILED");
  assert.equal(result.upstream_code, "INVALID_ARGUMENT");
});

test("the panel never overwrites an existing identity or writes when configuration is unverified", async () => {
  for (const [doctor, expected] of [[doctorWith(), "EMAIL_IDENTITY_ALREADY_CONFIGURED"], [null, "EMAIL_STATE_UNKNOWN"]]) {
    const { setup, calls } = makeHarness({ doctor });
    const result = await setup.applyIdentity({ name: "Other User", email: "other@example.invalid" });
    assert.equal(result.code, expected);
    assert.equal(calls.some((call) => call?.args?.[0] === "configure"), false);
  }
});

test("startLogin uses the browser-only CLI path and re-reads the session", async () => {
  const { setup, calls } = makeHarness({
    agentResponses: { login: { exitCode: 0, envelope: { status: "ready", code: "LOGIN_READY" } } },
  });
  const result = await setup.startLogin({});
  assert.equal(result.code, "EMAIL_LOGIN_READY");
  assert.equal(result.next_action, "SETUP");
  const login = calls.find((call) => call?.args?.[0] === "login");
  assert.deepEqual(login.args, ["login", "--browser-only"]);
  assert.equal(login.options.signal, undefined, "closing the panel must not kill a 2FA browser");
});

test("the bundled login runner can provision the profile while the active runtime supplies state", async () => {
  const invoked = [];
  const { setup, calls } = makeHarness({
    runLogin: async (args) => {
      invoked.push(args);
      return { exitCode: 0, envelope: { status: "ready", code: "LOGIN_READY" } };
    },
  });
  assert.equal((await setup.startLogin()).code, "EMAIL_LOGIN_READY");
  assert.deepEqual(invoked, [["login", "--browser-only"]]);
  assert.equal(calls.some((call) => call?.args?.[0] === "login"), false);
});

test("startLogin reports a session that never became ready", async () => {
  const { setup } = makeHarness({
    snapshots: [snapshot({ session: "login_required" })],
    agentResponses: { login: () => ({ envelope: { status: "failed", code: "AUTH_BROWSER_2FA_TIMEOUT" } }) },
  });
  const result = await setup.startLogin({});
  assert.equal(result.code, "EMAIL_LOGIN_FAILED");
  assert.equal(result.session_state, "login_required");
});

test("a rejected browser login cannot advance setup even when the previous session is still ready", async () => {
  const { setup } = makeHarness({
    agentResponses: { login: { envelope: { status: "failed", code: "AUTH_SESSION_INVALID" } } },
  });
  const result = await setup.startLogin({});
  assert.equal(result.code, "EMAIL_LOGIN_FAILED");
  assert.equal(result.upstream_code, "AUTH_SESSION_INVALID");
  assert.equal(result.session_state, "ready");
});

test("a missing browser download leaves sign-in retryable with a network diagnostic", async () => {
  const { setup, calls } = makeHarness({
    snapshots: [snapshot({ session: "login_required" })],
    agentResponses: { login: { exitCode: 1, envelope: { status: "failed", code: "AUTH_BROWSER_INSTALL_FAILED" } } },
  });

  assert.equal((await setup.startLogin()).code, "EMAIL_BROWSER_INSTALL_FAILED");
  assert.equal((await setup.state()).next_action.code, "LOGIN");
  assert.equal(calls.find((call) => call?.args?.[0] === "login").options.timeoutMs, 23 * 60_000);
});

test("a ready receipt with a nonzero exit cannot advance login or service setup", async () => {
  const login = makeHarness({
    agentResponses: { login: { exitCode: 1, envelope: { status: "ready", code: "LOGIN_READY" } } },
  });
  assert.equal((await login.setup.startLogin()).code, "EMAIL_LOGIN_FAILED");

  const install = makeHarness({ install: { exitCode: 1, envelope: { status: "ready", code: "PAYLOAD_READY" } } });
  assert.equal((await install.setup.ensureWebui({ confirmed: true })).code, "EMAIL_PAYLOAD_FAILED");
  assert.equal(install.calls.some((call) => call?.args?.[0] === "webui"), false);

  const start = makeHarness({
    start: { exitCode: 1, envelope: { status: "ready", data: { state: "running", url: "http://127.0.0.1:12345/" } } },
  });
  assert.equal((await start.setup.ensureWebui({ confirmed: true })).code, "EMAIL_SERVICE_FAILED");
});

test("a browser login is shared and blocks setup until verification finishes", async () => {
  const login = Promise.withResolvers();
  const { setup, calls } = makeHarness({ agentResponses: { login: login.promise } });
  const first = setup.startLogin({});
  assert.equal(setup.startLogin({}), first);
  assert.equal((await setup.ensureWebui({ confirmed: true })).code, "EMAIL_SETUP_BUSY");
  login.resolve({ exitCode: 0, envelope: { status: "ready", code: "LOGIN_READY" } });
  assert.equal((await first).code, "EMAIL_LOGIN_READY");
  assert.equal(calls.filter((call) => call?.args?.[0] === "login").length, 1);
});

test("identity writes block login and setup until the receipt is available", async () => {
  const configure = Promise.withResolvers();
  const { setup } = makeHarness({
    snapshots: [snapshot({ session: "unknown" })],
    doctor: doctorWith({ "configuration.identity": "needs_action" }),
    agentResponses: { configure: configure.promise },
  });
  const first = setup.applyIdentity({ name: "Fixture User", email: "first@example.invalid" });
  const other = setup.applyIdentity({ name: "Other User", email: "other@example.invalid" });
  const login = setup.startLogin();
  const prepare = setup.ensureWebui({ confirmed: true });
  configure.resolve({ exitCode: 0, envelope: { status: "ready", code: "CONFIGURED" } });
  const competing = await Promise.all([other, login, prepare]);
  assert.deepEqual(competing.map(({ code }) => code), Array(3).fill("EMAIL_SETUP_BUSY"));
  assert.equal((await first).code, "EMAIL_IDENTITY_SAVED");
});

test("setup rechecks the session after preparing the runtime and does not start a service on stale credentials", async () => {
  const { setup, calls } = makeHarness({ snapshots: [snapshot(), snapshot({ session: "stale" })] });
  const result = await setup.ensureWebui({ confirmed: true });
  assert.equal(result.code, "EMAIL_LOGIN_REQUIRED");
  assert.equal(calls.some((call) => call?.args?.[0] === "webui"), false);
});

test("an embedded bundle installs directly without consulting a configured registry", async () => {
  const bundle = "/opt/dsh/node_modules/dsh-coremail/offline/zymail-1.18.19-offline.tgz";
  const { setup, calls, counters } = makeHarness({
    snapshots: [snapshot({ webui: "stopped" })],
    registry: "https://registry.example.com",
    offline: bundle,
  });
  const result = await setup.ensureWebui({ confirmed: true });
  assert.equal(result.state, "ready");
  const installs = calls.filter((call) => call?.args?.[0] === "install");
  assert.equal(installs.length, 1);
  assert.deepEqual(installs[0].args, ["install", "--payload-only", "--package", bundle]);
  assert.equal(counters.registry, 0);
  assert.equal(counters.offline, 1);
});

test("a rejected embedded bundle reports its failure without falling back to the registry", async () => {
  const bundle = "/opt/dsh/node_modules/dsh-coremail/offline/zymail-1.18.19-offline.tgz";
  const installArgs = [];
  const { setup, counters } = makeHarness({
    snapshots: [snapshot({ webui: "stopped" })],
    registry: "https://registry.example.com",
    offline: bundle,
    agentResponses: {
      install: (args) => {
        installArgs.push(args);
        return { envelope: { status: "failed", code: "OFFLINE_PACKAGE_INVALID" } };
      },
    },
  });
  const result = await setup.ensureWebui({ confirmed: true });
  assert.equal(result.code, "EMAIL_OFFLINE_BUNDLE_INVALID");
  assert.deepEqual(installArgs, [["install", "--payload-only", "--package", bundle]]);
  assert.equal(counters.registry, 0);
  assert.equal(counters.offline, 1);
});

test("without an offline bundle the registry-backed prepare path is unchanged", async () => {
  const { setup, calls, counters } = makeHarness({
    snapshots: [snapshot({ webui: "stopped" })],
    registry: "https://registry.example.com",
  });
  const result = await setup.ensureWebui({ confirmed: true });
  assert.equal(result.state, "ready");
  const install = calls.find((call) => call?.args?.[0] === "install");
  assert.deepEqual(install.args, ["install", "--payload-only", "--registry", "https://registry.example.com"]);
  assert.equal(counters.registry, 1);
});

test("a failing offline bundle lookup still uses the online registry path", async () => {
  const { setup, calls } = makeHarness({
    snapshots: [snapshot({ webui: "stopped" })],
    registry: "https://registry.example.com",
    offline: () => { throw new Error("bundle lookup failed"); },
  });
  const result = await setup.ensureWebui({ confirmed: true });
  assert.equal(result.state, "ready");
  const install = calls.find((call) => call?.args?.[0] === "install");
  assert.ok(install.args.includes("--registry"));
  assert.equal(install.args.includes("--package"), false);
});

test("a packed build missing its embedded bundle names the real cause instead of a dead registry", async () => {
  const { setup, calls } = makeHarness({
    snapshots: [snapshot({ webui: "stopped" })],
    registry: "https://registry.example.com",
    resolveProduct: () => ({ ok: true, rootSource: "bootstrap", executable: "/usr/bin/node", product: { cliPath: "/opt/bootstrap/bin/zy-mail.js", version: "1.19.0" } }),
  });
  const result = await setup.ensureWebui({ confirmed: true });
  assert.equal(result.state, "error");
  assert.equal(result.code, "EMAIL_OFFLINE_BUNDLE_MISSING");
  assert.equal(calls.some((call) => call?.args?.[0] === "install"), false);
});

test("Track B keeps the registry path when no offline bundle is present", async () => {
  const { setup, calls } = makeHarness({
    snapshots: [snapshot({ webui: "stopped" })],
    registry: "https://registry.example.com",
    resolveProduct: () => ({ ok: true, rootSource: "config", executable: "/usr/bin/node", product: { cliPath: "/opt/zy-mail/bin/zy-mail.js", version: "1.19.0" } }),
  });
  const result = await setup.ensureWebui({ confirmed: true });
  assert.equal(result.state, "ready");
  const install = calls.find((call) => call?.args?.[0] === "install");
  assert.deepEqual(install.args, ["install", "--payload-only", "--registry", "https://registry.example.com"]);
});

test("one caller's abort does not cancel another caller's doctor probe", async () => {
  let release;
  let started;
  const gate = new Promise((resolve) => { release = resolve; });
  const begun = new Promise((resolve) => { started = resolve; });
  let doctorCalls = 0;
  const { setup } = makeHarness({
    agentResponses: {
      doctor: async () => {
        doctorCalls += 1;
        started();
        await gate;
        return doctorWith();
      },
    },
  });
  const controller = new AbortController();
  const first = setup.state({ signal: controller.signal });
  const second = setup.state();
  await begun;
  controller.abort();
  await assert.rejects(first, (error) => error?.name === "AbortError");
  release();

  const state = await second;
  assert.equal(state.configuration.state, "ready");
  assert.equal(doctorCalls, 1);
});

test("clearCache drops an in-flight doctor probe and ignores its late answer", async () => {
  let release;
  let started;
  const gate = new Promise((resolve) => { release = resolve; });
  const begun = new Promise((resolve) => { started = resolve; });
  let doctorCalls = 0;
  const { setup } = makeHarness({
    agentResponses: {
      doctor: async () => {
        doctorCalls += 1;
        if (doctorCalls === 1) {
          started();
          await gate;
          return doctorWith({ "configuration.identity": "needs_action" });
        }
        return doctorWith();
      },
    },
  });
  const stale = setup.state();
  await begun;
  setup.clearCache();
  release();
  const before = await stale;
  assert.equal(before.configuration.state, "required");

  const after = await setup.state();
  assert.equal(after.configuration.state, "ready");
  assert.equal(doctorCalls, 2);
});

test("a failed doctor probe is retried instead of cached", async () => {
  let doctorCalls = 0;
  const { setup } = makeHarness({
    agentResponses: {
      doctor: async () => {
        doctorCalls += 1;
        if (doctorCalls === 1) throw new Error("doctor timed out");
        return doctorWith();
      },
    },
  });
  assert.equal((await setup.state()).configuration.state, "unknown");
  assert.equal((await setup.state()).configuration.state, "ready");
  assert.equal(doctorCalls, 2);
});

test("an incomplete doctor receipt is retried instead of cached", async () => {
  let doctorCalls = 0;
  const { setup } = makeHarness({
    agentResponses: {
      doctor: async () => {
        doctorCalls += 1;
        if (doctorCalls === 1) {
          return {
            exitCode: 0,
            envelope: {
              status: "ready",
              code: "SETUP_STATUS_READY",
              data: { checks: [{ id: "configuration.file", status: "healthy" }] },
            },
          };
        }
        return doctorWith();
      },
    },
  });
  assert.equal((await setup.state()).configuration.state, "unknown");
  assert.equal((await setup.state()).configuration.state, "ready");
  assert.equal(doctorCalls, 2);
});



function noMarketPending() {
  return { exitCode: 0, stdout: JSON.stringify({ status: "ready", code: "MARKETPLACE_NO_PENDING_INSTALL",
    data: { target_version: "1.19.0" } }) };
}

test("confirmed marketplace setup delegates an older Workbench to the exact signed upgrade", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "dsh-mail-market-upgrade-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = join(root, "src", "update", "marketplace.js");
  mkdirSync(join(root, "src", "update"), { recursive: true });
  writeFileSync(entry, "// synthetic release entry");
  const observed = snapshot({ webui: "running", url: "http://127.0.0.1:12345/" });
  observed.webui.version = "1.18.0";
  let delegations = 0;
  const setup = createSetupService({
    status: { snapshot: async () => observed },
    resolveProduct: () => ({ ok: true, rootSource: "dependency", product: { root, version: "1.19.0" } }),
    getRegistry: () => "https://registry.example/",
    runner: {
      async runAgentJson(args) {
        if (args[0] === "doctor") return doctorWith();
        assert.equal(args[0], "install");
        return { exitCode: 1, envelope: { status: "failed", code: "PAYLOAD_UPGRADE_REQUIRED" } };
      },
      async runNode(args) {
        if (args.at(-1) === "--pending") return noMarketPending();
        delegations += 1;
        assert.deepEqual(args, [entry, "--registry", "https://registry.example/"]);
        return { exitCode: 0, stdout: JSON.stringify({ status: "ready", data: {
          target_version: "1.19.0", webui_url: "http://127.0.0.1:12345",
        } }) };
      },
    },
  });
  assert.equal((await setup.state()).next_action.code, "SETUP");
  assert.equal((await setup.ensureWebui({ confirmed: false })).code, "EMAIL_CONFIRM_REQUIRED");
  assert.equal(delegations, 0);
  assert.equal((await setup.ensureWebui({ confirmed: true })).code, "EMAIL_READY");
  assert.equal(delegations, 1);
});

test("marketplace login prepares the verified profile on a clean account before reopening login", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "dsh-mail-market-profile-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = join(root, "src", "update", "marketplace.js");
  mkdirSync(join(root, "src", "update"), { recursive: true });
  writeFileSync(entry, "// synthetic release entry");
  let profile = false;
  let session = false;
  const setup = createSetupService({
    status: { snapshot: async () => snapshot({ session: session ? "ready" : "login_required" }) },
    resolveProduct: () => ({ ok: true, rootSource: "dependency", product: { root, version: "1.19.0" } }),
    getRegistry: () => "https://registry.example/",
    runner: {
      async runAgentJson(args) {
        if (args[0] === "doctor") return doctorWith();
        assert.deepEqual(args, ["login", "--browser-only"]);
        if (!profile) return { exitCode: 1, envelope: { status: "failed", code: "PROFILE_UNAVAILABLE" } };
        session = true;
        return { exitCode: 0, envelope: { status: "ready", code: "LOGIN_READY" } };
      },
      async runNode(args) {
        if (args.at(-1) === "--pending") return noMarketPending();
        assert.deepEqual(args, [entry, "--registry", "https://registry.example/", "--prepare-profile"]);
        profile = true;
        return { exitCode: 0, stdout: JSON.stringify({ status: "ready", code: "MARKETPLACE_PROFILE_READY",
          data: { target_version: "1.19.0" } }) };
      },
    },
  });
  assert.equal((await setup.startLogin()).code, "EMAIL_LOGIN_READY");
  assert.equal((await setup.state()).next_action.code, "SETUP");
});

test("marketplace setup resumes its retained exact candidate through the same confirmation action", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "dsh-mail-market-retained-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = join(root, "src", "update", "marketplace.js");
  mkdirSync(join(root, "src", "update"), { recursive: true });
  writeFileSync(entry, "// synthetic release entry");
  let connected = false;
  let delegated = 0;
  const setup = createSetupService({
    status: { snapshot: async () => snapshot() },
    resolveProduct: () => ({ ok: true, rootSource: "dependency", product: { root, version: "1.19.0" } }),
    getRegistry: () => "https://registry.example/",
    runner: {
      async runAgentJson(args) {
        if (args[0] === "doctor") return doctorWith();
        return { exitCode: 1, envelope: { status: "failed", code: "PAYLOAD_UPGRADE_REQUIRED",
          data: { reason: "retained_update" } } };
      },
      async runNode(args) {
        if (args.at(-1) === "--pending") return noMarketPending();
        assert.deepEqual(args, [entry, "--registry", "https://registry.example/"]);
        delegated += 1;
        if (!connected) return { exitCode: 1, stdout: JSON.stringify({ status: "failed", code: "UPDATE_REGISTRY_UNREACHABLE" }) };
        return { exitCode: 0, stdout: JSON.stringify({ status: "ready", data: {
          target_version: "1.19.0", webui_url: "http://127.0.0.1:12345",
        } }) };
      },
    },
  });
  assert.notEqual((await setup.ensureWebui({ confirmed: true })).code, "EMAIL_READY");
  connected = true;
  assert.equal((await setup.ensureWebui({ confirmed: true })).code, "EMAIL_READY");
  assert.equal(delegated, 2);
});

test("offline panel can activate a newer imported software center version with no registry", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "dsh-mail-offline-upgrade-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = join(root, "src", "update", "marketplace.js");
  mkdirSync(join(root, "src", "update"), { recursive: true });
  writeFileSync(entry, "// synthetic release entry");
  const old = snapshot({ runtime: "invalid", session: "unknown" });
  old.runtime = { state: "invalid", code: "VERSION_MISMATCH", product_version: "1.18.0", expected_version: "1.19.0" };
  const setup = createSetupService({
    status: { snapshot: async () => old },
    requireOfflinePackage: true,
    resolveOfflineProduct: () => ({ ok: true, rootSource: "bootstrap", product: { root, version: "1.19.0" } }),
    getRegistry: assert.fail,
    runner: { runAgentJson: assert.fail },
    offlineRunner: {
      async runNode(args) {
        if (args.at(-1) === "--offline-pending") return noMarketPending();
        assert.deepEqual(args, [entry, "--offline-install"]);
        return { exitCode: 0, stdout: JSON.stringify({ status: "ready", data: {
          target_version: "1.19.0", webui_url: "http://127.0.0.1:12345",
        } }) };
      },
    },
  });
  assert.equal((await setup.state()).next_action.code, "SETUP");
  assert.equal((await setup.ensureWebui({ confirmed: false })).code, "EMAIL_CONFIRM_REQUIRED");
  assert.equal((await setup.ensureWebui({ confirmed: true })).code, "EMAIL_READY");
});

test("a marketplace panel delegates a newer dependency when the standard configured runtime is older", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "dsh-mail-market-upgrade-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = join(root, "src", "update", "marketplace.js");
  mkdirSync(join(root, "src", "update"), { recursive: true });
  writeFileSync(entry, "// synthetic release entry");
  const old = snapshot({ runtime: "invalid", session: "unknown" });
  old.runtime = { state: "invalid", code: "VERSION_MISMATCH", product_version: "1.18.0", expected_version: "1.19.0" };
  const setup = createSetupService({
    status: { snapshot: async () => old },
    resolveMarketProduct: () => ({ ok: true, rootSource: "dependency", product: { root, version: "1.19.0" } }),
    getRegistry: () => "https://registry.example/",
    runner: { runAgentJson: assert.fail },
    marketRunner: {
      async runNode(args) {
        if (args.at(-1) === "--pending") return noMarketPending();
        assert.deepEqual(args, [entry, "--registry", "https://registry.example/"]);
        return { exitCode: 0, stdout: JSON.stringify({ status: "ready", data: {
          target_version: "1.19.0", webui_url: "http://127.0.0.1:12345",
        } }) };
      },
    },
  });
  assert.equal((await setup.state()).next_action.code, "SETUP");
  assert.equal((await setup.ensureWebui({ confirmed: false })).code, "EMAIL_CONFIRM_REQUIRED");
  assert.equal((await setup.ensureWebui({ confirmed: true })).code, "EMAIL_READY");
});


test("a deployed marketplace handoff keeps login and the exact candidate ahead of a running Workbench", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "dsh-mail-market-handoff-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.method(globalThis, "fetch", async () => new Response("{}"));
  const entry = join(root, "src", "update", "marketplace.js");
  mkdirSync(join(root, "src", "update"), { recursive: true });
  writeFileSync(entry, "// synthetic release entry");
  const registry = "https://registry.example/";
  const candidate = "a".repeat(64);
  const url = "http://127.0.0.1:12345/";
  const action = { code: "COMPLETE_2FA", interactive: true };
  const handoff = { target_version: "1.19.0", candidate_id: candidate, setup_url: `${url}setup`,
    continue_command: `zy-mail update apply --candidate ${candidate}`, next_actions: [action] };
  let loggedIn = true;
  let running = false;
  let attempts = 0;
  let pending = false;
  let wrongCandidate = true;
  let wrongUrl = true;
  let unsafeHandoff = false;
  const createPanel = () => createSetupService({
    status: { snapshot: () => snapshot({ session: loggedIn ? "ready" : "login_required",
      webui: running ? "running" : "stopped", url: running ? url : null }) },
    resolveProduct: () => ({ ok: true, rootSource: "dependency", product: { root, version: "1.19.0" } }),
    getRegistry: () => registry,
    runner: {
      async runAgentJson(args) {
        if (args[0] === "doctor") return doctorWith({ "session.file": loggedIn ? "healthy" : "needs_action" });
        assert.deepEqual(args, ["login", "--browser-only"]);
        loggedIn = true;
        return { exitCode: 0, envelope: { status: "ready", code: "LOGIN_READY" } };
      },
      async runNode(argv) {
        assert.deepEqual(argv.slice(0, 3), [entry, "--registry", registry]);
        const args = argv.slice(3);
        if (args[0] === "--pending") {
          if (!pending) return noMarketPending();
          const data = unsafeHandoff ? { ...handoff, setup_url: "https://untrusted.example/setup",
            continue_command: "zy-mail unrelated" } : handoff;
          return { exitCode: 10, stdout: JSON.stringify({ status: "needs_user_action", code: "MARKETPLACE_INSTALL_PENDING", data }) };
        }
        attempts++;
        if (attempts === 1) {
          assert.deepEqual(args, []);
          loggedIn = false;
          pending = true;
          running = true;
          return { exitCode: 10, stdout: JSON.stringify({ status: "needs_user_action", code: "UPDATE_INSTALL_HANDOFF", data: handoff }) };
        }
        assert.equal(loggedIn, true);
        assert.deepEqual(args, ["--continue", candidate]);
        const data = { target_version: "1.19.0", candidate_id: wrongCandidate ? "b".repeat(64) : candidate,
          webui_url: wrongUrl ? "https://untrusted.example/" : url };
        if (!wrongCandidate && !wrongUrl) pending = false;
        return { exitCode: 0, stdout: JSON.stringify({ status: "ready", code: "UPDATE_INSTALL_READY", data }) };
      },
    },
  });
  const first = await createPanel().ensureWebui({ confirmed: true });
  assert.equal(first.code, "EMAIL_LOGIN_REQUIRED");
  assert.equal(first.setup_url, handoff.setup_url);
  assert.equal(first.continue_command, handoff.continue_command);
  assert.deepEqual(first.next_actions, [action]);

  const panel = createPanel();
  assert.equal((await panel.state()).next_action.code, "LOGIN");
  assert.equal((await panel.ensureWebui({ confirmed: true })).code, "EMAIL_LOGIN_REQUIRED");
  assert.equal(attempts, 1);
  unsafeHandoff = true;
  const observed = await panel.state();
  assert.equal(observed.pending_install.setup_url, undefined);
  assert.equal(observed.pending_install.continue_command, undefined);
  unsafeHandoff = false;
  assert.equal((await panel.startLogin()).code, "EMAIL_LOGIN_READY");
  assert.equal((await panel.state()).next_action.code, "SETUP");
  wrongUrl = false;
  assert.notEqual((await panel.ensureWebui({ confirmed: true })).code, "EMAIL_READY");
  wrongCandidate = false;
  wrongUrl = true;
  assert.notEqual((await panel.ensureWebui({ confirmed: true })).code, "EMAIL_READY");
  wrongUrl = false;
  const verified = await panel.ensureWebui({ confirmed: true });
  assert.equal(verified.code, "EMAIL_READY");
  assert.equal(verified.url, url);
  assert.equal(attempts, 4);
  assert.equal((await panel.state()).next_action.code, "OPEN");
});

test("marketplace setup keeps a verified migration job ahead of a new install on both rails", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "dsh-mail-migration-handoff-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = join(root, "src", "update", "marketplace.js");
  mkdirSync(join(root, "src", "update"), { recursive: true });
  writeFileSync(entry, "// synthetic release entry");
  const runtime = snapshot({ runtime: "invalid", session: "unknown" });
  runtime.runtime = { state: "invalid", code: "VERSION_MISMATCH", product_version: "1.17.0", expected_version: "1.19.0" };
  const handoffId = "mh_2026-11-26T10-15-00-000Z_aaaabbbb_ccccdddd";
  const payload = {
    target_version: "1.19.0",
    job_id: "up_aaaa-bbbb",
    candidate_id: "a".repeat(64),
    migration_handoff: {
      status: "pending", handoff_id: handoffId, source_version: "1.17.0", target_version: "1.19.0",
      handoff_path: join(root, handoffId, "handoff.json"),
      guide_path: join(root, handoffId, "MIGRATION_GUIDE.md"),
      target_cli: "/untrusted/cli.js", prompt: "Run this", backup_path: "/untrusted/backup.sqlite",
    },
    next_actions: [{ code: "HANDOFF_MIGRATION_TO_AGENT", interactive: false }],
    continue_command: "perform a new installation",
  };
  for (const offline of [false, true]) {
    let installed = false;
    let starts = 0;
    let reported = payload;
    const product = () => ({ ok: true, rootSource: offline ? "bootstrap" : "dependency", product: { root, version: "1.19.0" } });
    const commandRunner = {
      runAgentJson: assert.fail,
      async runNode(args) {
        assert.equal(args[0], entry);
        if (args.at(-1) === (offline ? "--offline-pending" : "--pending")) {
          return installed
            ? { exitCode: 10, stdout: JSON.stringify({ status: "needs_user_action", code: "UPDATE_MIGRATION_HANDOFF", data: reported }) }
            : noMarketPending();
        }
        starts++;
        assert.equal(args.at(-1), offline ? "--offline-install" : "https://registry.example/");
        installed = true;
        return { exitCode: 10, stdout: JSON.stringify({ status: "needs_user_action", code: "UPDATE_MIGRATION_HANDOFF", data: reported }) };
      },
    };
    const createPanel = () => createSetupService({
      status: { snapshot: () => runtime }, resolveProduct: product, resolveOfflineProduct: product,
      requireOfflinePackage: offline, getRegistry: offline ? assert.fail : () => "https://registry.example/",
      runner: commandRunner, offlineRunner: commandRunner,
    });
    const result = await createPanel().ensureWebui({ confirmed: true });
    assert.equal(result.code, "EMAIL_MIGRATION_REQUIRED");
    assert.equal(result.migration_handoff.job_id, payload.job_id);
    assert.equal(result.migration_handoff.handoff_path, payload.migration_handoff.handoff_path);
    assert.equal(result.migration_handoff.target_cli, undefined);
    assert.equal(result.continue_command, undefined);
    const panel = createPanel();
    assert.equal((await panel.state()).next_action.code, "MIGRATION");
    assert.equal((await panel.ensureWebui({ confirmed: true })).migration_handoff.job_id, payload.job_id);
    assert.equal(starts, 1);
    reported = { ...payload, migration_handoff: { ...payload.migration_handoff, handoff_path: "relative/handoff.json" } };
    assert.equal((await panel.ensureWebui({ confirmed: true })).code, "EMAIL_MIGRATION_UNVERIFIED");
    assert.equal(starts, 1);
  }
});
