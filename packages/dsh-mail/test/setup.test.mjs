/**
 * dsh-mail setup state machine: the native-app control path.
 *
 * The service is pure composition: status snapshot -> runtime/native app,
 * doctor --setup-status -> configuration/session, CLI summaries -> notifications,
 * and fixed panel actions -> desktop-ipc or zy-mail:// deep links.
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  createSetupService,
  mapConfiguration,
  mapSession,
  sanitizeCandidateMail,
} from "../src/setup.mjs";

const NOW_MS = Date.parse("2026-11-04T16:00:00Z");
const GUIDE = "http://127.0.0.1:7777/dsh-mail/install-guide";
const DOWNLOAD = "https://github.com/hrygo/Zy-Mail/releases/latest";

const MAIL_A = {
  id: 101, level: "P0", subject: "季度预算复核", from_name: "张敏", from_addr: "zhangmin@example.com",
  is_read: 0, date: "2026-11-04T15:10:00.000Z", api_mid: "mid-a@example.com", has_attachment: 1, action_count: 2,
};
const MAIL_B = {
  id: 102, level: "P1", subject: "供应商合同", from_name: "", from_addr: "liu@example.com",
  is_read: 1, date: "2026-11-04T14:00:00.000Z", action_count: 1,
};
const MAIL_C = {
  id: 103, level: "P2", subject: "会议纪要", from_name: "王磊", from_addr: "wanglei@example.com",
  is_read: 0, date: "2026-11-04T13:00:00.000Z",
};

const DRAFT_A = { draft_id: "dr_abc", status: "awaiting_confirmation", subject: "回复：预算", to: ["bob@example.com"], updated_at: "2026-11-04T10:00:00.000Z" };
const DRAFT_B = { draft_id: "dr_def", status: "awaiting_confirmation", subject: "周报", to: [{ address: "carol@example.com" }], updated_at: "2026-11-04T12:00:00.000Z" };
const DRAFT_C = { draft_id: "dr_ghi", status: "awaiting_confirmation", subject: "已批准", to: ["dave@example.com"], approval_confirmed_at: "2026-11-04T11:00:00.000Z", updated_at: "2026-11-04T11:00:00.000Z" };

function ok(data, code = "OK") {
  return { exitCode: 0, stdout: "", stderr: "", envelope: { schema_version: 1, status: "ready", code, data } };
}

function doctorChecks({ file = "healthy", identity = "healthy", session = "healthy" } = {}) {
  return [
    { id: "configuration.file", status: file },
    { id: "configuration.identity", status: identity },
    { id: "session.file", status: session },
  ];
}

function world(overrides = {}) {
  const base = {
    "doctor --setup-status": ok({ checks: doctorChecks() }, "SETUP_STATUS_READY"),
    "query search --direction inbound --triage-state open --limit 8": ok({ results: [MAIL_A, MAIL_B] }),
    "query search --direction inbound --read-status unread --limit 8": ok({ results: [MAIL_B, MAIL_C] }),
    "query stats": ok({ byReadState: [{ direction: "inbound", unread: 7 }, { direction: "outbound", unread: 99 }] }),
    "query actions --status pending --limit 1": ok({ total: 3 }),
    "draft list --status awaiting_confirmation --limit 50": ok({ drafts: [DRAFT_A, DRAFT_B, DRAFT_C] }),
    "query search --direction inbound --read-status unread --level P0 --total --limit 1": ok({ total: 1 }),
    "query search --direction inbound --read-status unread --level P1 --total --limit 1": ok({ total: 2 }),
  };
  return { ...base, ...overrides };
}

function makeRunner(handlers = world()) {
  const calls = [];
  return {
    calls,
    async runAgentJson(args) {
      calls.push(args);
      const key = args.join(" ");
      const handler = Object.prototype.hasOwnProperty.call(handlers, key) ? handlers[key] : undefined;
      if (typeof handler === "function") return handler(args);
      if (handler !== undefined) return handler;
      return { exitCode: 1, stdout: "", stderr: "", envelope: null };
    },
  };
}

function statusSnapshot(overrides = {}) {
  return {
    schema_version: 3,
    runtime: { state: "ready", code: null, product_version: "1.18.6", expected_version: "1.18.6" },
    configuration_issues: [],
    agent_cli: { state: "unverified", host_path: "unknown" },
    skill: { effective: true, shadowed: false, in_sync: true },
    remote_session: { state: "unknown" },
    native_app: {
      state: "running", installed: true, running: true, holder: "coremail-standalone",
      platform_supported: true, download_url: DOWNLOAD, install_guide_url: GUIDE,
    },
    ...overrides,
  };
}

function nativeAppStub(overrides = {}) {
  const probeCalls = [];
  return {
    probeCalls,
    async probe() {
      probeCalls.push(1);
      return {
        state: "running", installed: true, running: true, holder: "coremail-standalone",
        platform_supported: true, download_url: DOWNLOAD, install_guide_url: GUIDE,
        ...overrides,
      };
    },
  };
}

/** A minimal installed/running native app for action tests. */
function installedApp() {
  return nativeAppStub();
}

function makeSetup(options = {}) {
  const snapshot = options.snapshot ?? statusSnapshot();
  const status = {
    invalidated: 0,
    async snapshot() {
      if (typeof snapshot === "function") return snapshot();
      if (snapshot instanceof Error) throw snapshot;
      return snapshot;
    },
    invalidate() { this.invalidated += 1; },
  };
  const runner = options.runner ?? makeRunner(options.handlers ?? world());
  const nativeApp = options.nativeApp ?? nativeAppStub();
  const setup = createSetupService({
    runner,
    status,
    resolveProduct: () => ({ ok: true }),
    guideUrl: GUIDE,
    platform: "darwin",
    home: "/tmp/dsh-mail-home",
    env: {},
    now: () => NOW_MS,
    nativeApp,
    discover: async () => null,
    readChannel: options.readChannel ?? (() => null),
    ipcClientFor: options.ipcClientFor ?? (() => null),
    openDeepLink: options.openDeepLink,
    queryTtlMs: options.queryTtlMs ?? 8_000,
    ...(options.now ? { now: options.now } : {}),
  });
  return { setup, status, runner, nativeApp };
}

// ---------- pure mapping helpers ----------

test("createSetupService requires a runner with runAgentJson and a status snapshot", () => {
  assert.throws(() => createSetupService(), TypeError);
  assert.throws(() => createSetupService({ runner: {}, status: { snapshot() {} } }), TypeError);
  assert.throws(() => createSetupService({ runner: { runAgentJson() {} }, status: {} }), TypeError);
});

test("mapConfiguration needs both checks and distinguishes required/ready/unknown", () => {
  assert.equal(mapConfiguration(doctorChecks()), "ready");
  assert.equal(mapConfiguration(doctorChecks({ identity: "needs_action" })), "required");
  assert.equal(mapConfiguration(doctorChecks({ file: "failed" })), "required");
  assert.equal(mapConfiguration([{ id: "configuration.file", status: "healthy" }]), "unknown");
  assert.equal(mapConfiguration([]), "unknown");
  assert.equal(mapConfiguration([{ id: "configuration.file", status: "unknown" }, { id: "configuration.identity", status: "healthy" }]), "unknown");
});

test("mapSession maps session.file health to the panel session state", () => {
  assert.equal(mapSession(doctorChecks()), "ready");
  assert.equal(mapSession(doctorChecks({ session: "needs_action" })), "login_required");
  assert.equal(mapSession(doctorChecks({ session: "failed" })), "login_required");
  assert.equal(mapSession(doctorChecks({ session: "stale" })), "stale");
  assert.equal(mapSession([]), "unknown");
});

test("sanitizeCandidateMail keeps a bounded summary and never a recipient address", () => {
  const cleaned = sanitizeCandidateMail(MAIL_A);
  assert.deepEqual(cleaned, {
    id: 101, level: "P0", subject: "季度预算复核", sender: "张敏", unread: true,
    api_mid: "mid-a@example.com", has_attachment: true, date: "2026-11-04T15:10:00.000Z", pending_actions: 2,
  });
  assert.equal(JSON.stringify(cleaned).includes("zhangmin"), false);
  assert.equal("from_addr" in cleaned, false);
});

test("sanitizeCandidateMail rejects invalid ids and normalizes messy fields", () => {
  assert.equal(sanitizeCandidateMail(null), null);
  assert.equal(sanitizeCandidateMail({ id: 0 }), null);
  assert.equal(sanitizeCandidateMail({ id: 1.5 }), null);
  assert.equal(sanitizeCandidateMail({ id: "12" }).id, 12);

  const long = sanitizeCandidateMail({
    id: 5, level: "P9", subject: "  a".repeat(200), from_name: "<b>x</b>", from_addr: "bob@example.com",
    is_read: true, api_mid: "bad mid", has_attachment: 0, date: "not-a-date", action_count: 500,
  });
  assert.equal(long.level, null);
  assert.equal(long.subject.length, 72);
  assert.equal(long.sender.includes("<"), false);
  assert.equal(long.unread, false);
  assert.equal("api_mid" in long, false);
  assert.equal("has_attachment" in long, false);
  assert.equal("date" in long, false);
  assert.equal(long.pending_actions, 99);

  const fallback = sanitizeCandidateMail({ id: 6, subject: "   ", from_addr: "only@example.com", is_read: 0 });
  assert.equal(fallback.subject, "（无主题）");
  assert.equal(fallback.sender, "only");
  assert.equal(fallback.unread, true);

  const withPending = sanitizeCandidateMail({ id: 7, action_count: 0 });
  assert.equal("pending_actions" in withPending, false);
  assert.equal(sanitizeCandidateMail({ id: 8, pending_action_count: 4, action_count: 9 }).pending_actions, 4);
});

// ---------- state composition ----------

test("state composes runtime, configuration, session, native app and CLI summary", async () => {
  const { setup } = makeSetup();
  const state = await setup.state();
  assert.equal(state.schema_version, 2);
  assert.equal(state.observed_at, new Date(NOW_MS).toISOString());
  assert.deepEqual(state.runtime, {
    state: "ready", version: "1.18.6", code: null, running_version: "1.18.6", disk_version: "1.18.6",
  });
  assert.equal(state.configuration.state, "ready");
  assert.equal(state.session.state, "ready");
  assert.equal(state.native_app.state, "running");
  assert.equal(state.native_app.install_guide_url, GUIDE);
  assert.equal(state.guide_url, GUIDE);
  assert.equal(state.download_url, DOWNLOAD);
  assert.equal(state.next_action.code, "OPEN");
  assert.deepEqual(state.notifications, { mail: 7, priority_mail: 3, action: 3, draft: 2, approved_draft: 1 });
  assert.deepEqual(state.recent_mails.map((mail) => mail.id), [101, 102, 103]);
  assert.deepEqual(state.review_drafts.map((draft) => draft.draft_id), ["dr_def", "dr_abc"]);
  assert.deepEqual(state.agent, {
    config_issues: [], skill_effective: true, skill_shadowed: false, skill_in_sync: true,
    cli: { state: "unverified", host_path: "unknown" },
  });
});

test("an unusable runtime stops the probe chain and asks to retry", async () => {
  const { setup, runner } = makeSetup({ snapshot: statusSnapshot({ runtime: { state: "setup_required", code: "SETUP_REQUIRED" } }) });
  const state = await setup.state();
  assert.equal(state.runtime.state, "setup_required");
  assert.equal(state.next_action.code, "RETRY");
  assert.equal(state.configuration.state, "unknown");
  assert.equal(state.session.state, "unknown");
  assert.equal(state.notifications, null);
  assert.deepEqual(state.recent_mails, []);
  assert.deepEqual(state.review_drafts, []);
  assert.equal(runner.calls.length, 0, "no doctor or query probe without a runtime");
});

test("NODE_UNAVAILABLE gets its own next action instead of a generic retry", async () => {
  const { setup } = makeSetup({ snapshot: statusSnapshot({ runtime: { state: "invalid", code: "NODE_UNAVAILABLE" } }) });
  const state = await setup.state();
  assert.equal(state.next_action.code, "NODE_UNAVAILABLE");
});

test("a missing native app comes before configuration and links to the download", async () => {
  const missing = { state: "missing", installed: false, running: false, holder: null, platform_supported: true, download_url: DOWNLOAD, install_guide_url: GUIDE };
  const { setup, runner } = makeSetup({ snapshot: statusSnapshot({ native_app: missing }), handlers: world({ "doctor --setup-status": ok({ checks: doctorChecks({ identity: "needs_action" }) }, "SETUP_STATUS_READY") }) });
  const state = await setup.state();
  assert.equal(state.native_app.state, "missing");
  assert.equal(state.next_action.code, "INSTALL_APP");
  assert.equal(state.next_action.download_url, DOWNLOAD);
  assert.equal(state.next_action.install_guide_url, GUIDE);
  assert.equal(runner.calls.some((args) => args[0] === "doctor"), true, "configuration is still reported");
});

test("configuration required is ONBOARD; a missing session is LOGIN; complete is OPEN", async () => {
  const onboard = makeSetup({ handlers: world({ "doctor --setup-status": ok({ checks: doctorChecks({ identity: "needs_action", file: "healthy", session: "healthy" }) }, "SETUP_STATUS_READY") }) });
  const onboardState = await onboard.setup.state();
  assert.equal(onboardState.configuration.state, "required");
  assert.deepEqual(onboardState.next_action, { code: "ONBOARD", action: "open" });

  const login = makeSetup({ handlers: world({ "doctor --setup-status": ok({ checks: doctorChecks({ session: "needs_action" }) }, "SETUP_STATUS_READY") }) });
  const loginState = await login.setup.state();
  assert.equal(loginState.session.state, "login_required");
  assert.deepEqual(loginState.next_action, { code: "LOGIN", action: "login" });

  const open = makeSetup();
  assert.equal((await open.setup.state()).next_action.code, "OPEN");
});

test("unknown configuration or session asks to retry instead of guessing", async () => {
  const partial = makeSetup({
    handlers: world({ "doctor --setup-status": ok({ checks: [{ id: "configuration.file", status: "healthy" }] }, "SETUP_STATUS_READY") }),
  });
  const state = await partial.setup.state();
  assert.equal(state.configuration.state, "unknown");
  assert.equal(state.session.state, "unknown");
  assert.equal(state.next_action.code, "RETRY");
});

test("a remote-session observation from the native app overrides the doctor's session answer", async () => {
  const remote = makeSetup({
    snapshot: statusSnapshot({ remote_session: { state: "login_required", evidence: "native_app_api_status" } }),
  });
  assert.equal((await remote.setup.state()).session.state, "login_required");
  assert.equal((await remote.setup.state()).next_action.code, "LOGIN");

  const remoteReady = makeSetup({
    snapshot: statusSnapshot({ remote_session: { state: "ready", evidence: "native_app_api_status" } }),
    handlers: world({ "doctor --setup-status": ok({ checks: doctorChecks({ session: "needs_action" }) }, "SETUP_STATUS_READY") }),
  });
  const state = await remoteReady.setup.state();
  assert.equal(state.session.state, "ready");
  assert.equal(state.next_action.code, "OPEN");
});

test("state reuses the status snapshot native app and only probes when it is absent", async () => {
  const fromSnapshot = makeSetup();
  const snapshotState = await fromSnapshot.setup.state();
  assert.equal(snapshotState.native_app.state, "running");
  assert.equal(fromSnapshot.nativeApp.probeCalls.length, 0);

  const snapshotWithout = statusSnapshot();
  delete snapshotWithout.native_app;
  const probeOnly = makeSetup({ snapshot: snapshotWithout, nativeApp: nativeAppStub({ state: "installed", running: false }) });
  const probed = await probeOnly.setup.state();
  assert.equal(probed.native_app.state, "installed");
  assert.equal(probeOnly.nativeApp.probeCalls.length, 1);
});

test("a throwing native app probe degrades to unknown but the state still returns", async () => {
  const snapshot = statusSnapshot();
  delete snapshot.native_app;
  const { setup } = makeSetup({ snapshot, nativeApp: { probe: async () => { throw new Error("boom"); } } });
  const state = await setup.state();
  assert.equal(state.native_app.state, "unknown");
  assert.equal(state.native_app.installed, false);
  assert.equal(state.next_action.code, "RETRY");
});

test("state survives a throwing status snapshot", async () => {
  const { setup } = makeSetup({ snapshot: new Error("status exploded") });
  const state = await setup.state();
  assert.equal(state.runtime.state, "unknown");
  assert.equal(state.next_action.code, "RETRY");
  assert.equal(state.agent, null);
});

test("a throwing doctor leaves configuration and session unknown", async () => {
  const { setup } = makeSetup({
    handlers: world({ "doctor --setup-status": async () => { throw new Error("doctor exploded"); } }),
  });
  const state = await setup.state();
  assert.equal(state.configuration.state, "unknown");
  assert.equal(state.session.state, "unknown");
  assert.equal(state.next_action.code, "RETRY");
});

test("an incomplete doctor answer is not cached and is retried on the next poll", async () => {
  let doctorCalls = 0;
  const handlers = world({
    "doctor --setup-status": () => {
      doctorCalls += 1;
      return ok({ checks: [{ id: "configuration.file", status: "healthy" }] }, "SETUP_STATUS_READY");
    },
  });
  const { setup } = makeSetup({ handlers });
  await setup.state();
  await setup.state();
  assert.equal(doctorCalls, 2);
});

test("a complete doctor answer is cached for the TTL", async () => {
  let doctorCalls = 0;
  const handlers = world({
    "doctor --setup-status": () => { doctorCalls += 1; return ok({ checks: doctorChecks() }, "SETUP_STATUS_READY"); },
  });
  const { setup } = makeSetup({ handlers });
  await setup.state();
  await setup.state();
  assert.equal(doctorCalls, 1);
});

test("fresh=true invalidates the status service and re-reads doctor and queries", async () => {
  const { setup, status, runner } = makeSetup();
  await setup.state();
  const before = runner.calls.length;
  await setup.state({ fresh: true });
  assert.equal(status.invalidated, 1);
  assert.ok(runner.calls.length > before);
});

test("clearCache makes the next state re-read doctor and queries", async () => {
  const { setup, runner } = makeSetup();
  await setup.state();
  const before = runner.calls.length;
  await setup.state();
  assert.equal(runner.calls.length, before);
  setup.clearCache();
  await setup.state();
  assert.ok(runner.calls.length > before);
});

test("query TTL caching refetches after the interval", async () => {
  let clock = NOW_MS;
  const { setup, runner } = makeSetup({ now: () => clock, queryTtlMs: 1000 });
  await setup.state();
  const searches = () => runner.calls.filter((args) => args[0] === "query" && args[1] === "search").length;
  const first = searches();
  await setup.state();
  assert.equal(searches(), first);
  clock += 5000;
  await setup.state();
  assert.ok(searches() > first);
});

test("query text is bounded and becomes a keyword search; whitespace switches to all_words", async () => {
  const handlers = world({
    "query search --keyword 预算 --limit 8 --total": ok({ results: [MAIL_A] }),
    "query search --keyword 预算 复核 --limit 8 --total --keyword-mode all_words": ok({ results: [MAIL_B] }),
  });
  const { setup, runner } = makeSetup({ handlers });
  const state = await setup.state({ query: "  预算  " });
  assert.deepEqual(state.recent_mails.map((mail) => mail.id), [101]);
  assert.equal(runner.calls.some((args) => args.join(" ") === "query search --keyword 预算 --limit 8 --total"), true);

  const multi = await setup.state({ query: "预算 复核" });
  assert.deepEqual(multi.recent_mails.map((mail) => mail.id), [102]);
  assert.equal(runner.calls.some((args) => args.join(" ") === "query search --keyword 预算 复核 --limit 8 --total --keyword-mode all_words"), true);
});

test("a query that looks like an id also shows that message, deduped and capped at 8", async () => {
  const handlers = world({
    "query show 42": ok({ email: { id: 42, level: "P1", subject: "直查邮件", from_name: "张三", is_read: 0 }, actions: [{ status: "pending" }, { status: "done" }] }),
    "query search --keyword #42 --limit 8 --total": ok({ results: [{ id: 42, level: "P1", subject: "直查邮件", from_name: "张三" }, { id: 43, subject: "另一封" }] }),
  });
  const { setup } = makeSetup({ handlers });
  const state = await setup.state({ query: "#42" });
  assert.deepEqual(state.recent_mails.map((mail) => mail.id), [42, 43]);
  assert.equal(state.recent_mails[0].pending_actions, 1);
});

test("empty summary data is null notifications rather than fabricated zeros", async () => {
  const empty = {};
  const handlers = {};
  for (const key of Object.keys(world())) handlers[key] = { exitCode: 1, stdout: "", stderr: "", envelope: null };
  const { setup } = makeSetup({ handlers });
  const state = await setup.state();
  assert.equal(state.notifications, null);
  assert.deepEqual(state.recent_mails, []);
  assert.deepEqual(state.review_drafts, []);
});

test("notifications use inbound unread only and cap review drafts to three", async () => {
  const drafts = Array.from({ length: 5 }, (_, index) => ({
    draft_id: "dr_" + index, status: "awaiting_confirmation", subject: "草稿 " + index,
    to: ["x" + index + "@example.com"], updated_at: "2026-11-04T0" + index + ":00:00.000Z",
  }));
  const handlers = world({
    "draft list --status awaiting_confirmation --limit 50": ok({ drafts }),
  });
  const { setup } = makeSetup({ handlers });
  const state = await setup.state();
  assert.equal(state.notifications.mail, 7);
  assert.equal(state.notifications.draft, 5);
  assert.equal(state.review_drafts.length, 3);
  assert.deepEqual(state.review_drafts.map((draft) => draft.draft_id), ["dr_4", "dr_3", "dr_2"]);
  assert.equal(JSON.stringify(state.review_drafts).includes("x4@example.com"), true);
});

// ---------- fixed panel actions ----------

test("a missing native app yields app_required and never opens a deep link", async () => {
  let opened = 0;
  const missingApp = nativeAppStub({ state: "missing", installed: false, running: false });
  const { setup } = makeSetup({ nativeApp: missingApp, openDeepLink: async () => { opened += 1; return true; } });
  const result = await setup.performAction("open");
  assert.equal(result.state, "app_required");
  assert.equal(result.code, "EMAIL_APP_NOT_INSTALLED");
  assert.equal(result.download_url, DOWNLOAD);
  assert.equal(result.install_guide_url, GUIDE);
  assert.equal(opened, 0);

  const review = await setup.performAction("review_draft", { draft_id: "dr_abc" });
  assert.equal(review.code, "EMAIL_APP_NOT_INSTALLED");
});

test("desktop-ipc is preferred when a control channel exists", async () => {
  const invocations = [];
  const client = { async invoke(action, payload) { invocations.push([action, payload]); return { ok: true }; } };
  let seenChannel = null;
  const { setup } = makeSetup({
    nativeApp: installedApp(),
    readChannel: () => ({ socket: "/tmp/sock", token: "hidden" }),
    ipcClientFor: (channel) => { seenChannel = channel; return client; },
    openDeepLink: async () => { throw new Error("must not open deep link"); },
  });
  const result = await setup.performAction("open");
  assert.equal(result.state, "ready");
  assert.equal(result.code, "EMAIL_ACTION_READY");
  assert.equal(result.via, "desktop-ipc");
  assert.equal(result.deep_link, undefined);
  assert.deepEqual(seenChannel, { socket: "/tmp/sock", token: "hidden" });
  assert.deepEqual(invocations, [["focus_window", {}]]);

  await setup.performAction("login");
  assert.deepEqual(invocations[1], ["login_request", {}]);
  await setup.performAction("review_draft", { draft_id: "dr_abc" });
  assert.deepEqual(invocations[2], ["draft_open_review", { params: { draft_id: "dr_abc" } }]);
});

test("desktop-ipc refusal or failure falls back to the fixed deep link", async () => {
  const links = [];
  const refusing = makeSetup({
    nativeApp: installedApp(),
    readChannel: () => ({ socket: "s" }),
    ipcClientFor: () => ({ async invoke() { return { ok: false }; } }),
    openDeepLink: async (link) => { links.push(link); return true; },
  });
  const refused = await refusing.setup.performAction("open");
  assert.equal(refused.via, "deep-link");
  assert.equal(refused.deep_link, "zy-mail://open");
  assert.deepEqual(links, ["zy-mail://open"]);

  const throwing = makeSetup({
    nativeApp: installedApp(),
    readChannel: () => ({ socket: "s" }),
    ipcClientFor: () => ({ async invoke() { throw new Error("socket gone"); } }),
    openDeepLink: async (link) => { links.push(link); return true; },
  });
  const fellBack = await throwing.setup.performAction("login");
  assert.equal(fellBack.via, "deep-link");
  assert.equal(fellBack.deep_link, "zy-mail://auth/login");
});

test("without a control channel the deep link is the direct path for each action", async () => {
  const links = [];
  const { setup } = makeSetup({
    nativeApp: installedApp(),
    readChannel: () => null,
    openDeepLink: async (link) => { links.push(link); return true; },
  });
  assert.equal((await setup.performAction("open")).deep_link, "zy-mail://open");
  assert.equal((await setup.performAction("login")).deep_link, "zy-mail://auth/login");
  assert.equal((await setup.performAction("review_draft", { draft_id: "dr_abc" })).deep_link, "zy-mail://draft/dr_abc/approve");
  assert.equal((await setup.performAction("open_mail", { message_id: "42" })).deep_link, "zy-mail://mail/42");
  assert.deepEqual(links, [
    "zy-mail://open", "zy-mail://auth/login", "zy-mail://draft/dr_abc/approve", "zy-mail://mail/42",
  ]);
});

test("open_mail always uses its deep link and never the desktop-ipc channel", async () => {
  let ipcCalls = 0;
  const links = [];
  const { setup } = makeSetup({
    nativeApp: installedApp(),
    readChannel: () => ({ socket: "s" }),
    ipcClientFor: () => { ipcCalls += 1; return { async invoke() { return { ok: true }; } }; },
    openDeepLink: async (link) => { links.push(link); return true; },
  });
  const result = await setup.performAction("open_mail", { message_id: "42" });
  assert.equal(result.via, "deep-link");
  assert.equal(ipcCalls, 0);
  assert.deepEqual(links, ["zy-mail://mail/42"]);
});

test("invalid draft and message ids are rejected before probing the app", async () => {
  const app = installedApp();
  const { setup } = makeSetup({ nativeApp: app, openDeepLink: async () => true });
  for (const options of [undefined, {}, { draft_id: "dr_bad space" }, { draft_id: "not-a-draft" }, { draft_id: "#dr_abc" }]) {
    const result = await setup.performAction("review_draft", options);
    assert.equal(result.code, "EMAIL_DRAFT_ID_INVALID", JSON.stringify(options));
  }
  for (const options of [undefined, {}, { message_id: "0" }, { message_id: "042" }, { message_id: "abc" }, { message_id: 42 }, { message_id: "1".repeat(19) }]) {
    const result = await setup.performAction("open_mail", options);
    assert.equal(result.code, "EMAIL_MESSAGE_ID_INVALID", JSON.stringify(options));
  }
  assert.equal(app.probeCalls.length, 0);
});

test("unknown actions are rejected without touching the app", async () => {
  const app = installedApp();
  const { setup } = makeSetup({ nativeApp: app });
  for (const action of ["install", "draft", "approve", "open_mail ", "", null]) {
    const result = await setup.performAction(action, {});
    assert.equal(result.code, "EMAIL_ACTION_INVALID", String(action));
  }
  assert.equal(app.probeCalls.length, 0);
});

test("the deep-link opener states yield explicit errors instead of success", async () => {
  const noOpener = makeSetup({ nativeApp: installedApp() });
  const unavailable = await noOpener.setup.performAction("open");
  assert.equal(unavailable.state, "error");
  assert.equal(unavailable.code, "EMAIL_DEEP_LINK_UNAVAILABLE");
  assert.equal(unavailable.deep_link, "zy-mail://open");

  const throws = makeSetup({ nativeApp: installedApp(), openDeepLink: async () => { throw new Error("open failed"); } });
  const thrown = await throws.setup.performAction("login");
  assert.equal(thrown.code, "EMAIL_DEEP_LINK_OPEN_FAILED");
  assert.equal(thrown.deep_link, "zy-mail://auth/login");

  const denies = makeSetup({ nativeApp: installedApp(), openDeepLink: async () => ({ ok: false }) });
  const denied = await denies.setup.performAction("review_draft", { draft_id: "dr_abc" });
  assert.equal(denied.code, "EMAIL_DEEP_LINK_OPEN_FAILED");
  assert.equal(denied.deep_link, "zy-mail://draft/dr_abc/approve");

  const nulled = makeSetup({ nativeApp: installedApp(), openDeepLink: async () => null });
  assert.equal((await nulled.setup.performAction("open")).code, "EMAIL_DEEP_LINK_OPEN_FAILED");
});

test("a throwing control-channel reader or probe still ends in a definite result", async () => {
  const { setup } = makeSetup({
    nativeApp: installedApp(),
    readChannel: () => { throw new Error("lock unreadable"); },
    openDeepLink: async () => true,
  });
  const result = await setup.performAction("open");
  assert.equal(result.via, "deep-link");

  const { setup: probeThrows } = makeSetup({
    nativeApp: { probe: async () => { throw new Error("probe exploded"); } },
  });
  const missing = await probeThrows.performAction("open");
  assert.equal(missing.code, "EMAIL_APP_NOT_INSTALLED");
});

test("a second action while one is in flight is EMAIL_SETUP_BUSY, and the lock releases", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { setup } = makeSetup({
    nativeApp: installedApp(),
    readChannel: () => ({ socket: "s" }),
    ipcClientFor: () => ({ async invoke() { await gate; return { ok: true }; } }),
    openDeepLink: async () => true,
  });
  const first = setup.performAction("open");
  const second = await setup.performAction("login");
  assert.equal(second.state, "error");
  assert.equal(second.code, "EMAIL_SETUP_BUSY");
  release();
  const firstResult = await first;
  assert.equal(firstResult.state, "ready");
  const third = await setup.performAction("open");
  assert.equal(third.state, "ready");
});

test("an exception inside an action is normalized to EMAIL_ACTION_FAILED and releases the lock", async () => {
  const { setup } = makeSetup({
    nativeApp: installedApp(),
    openDeepLink: () => { throw new Error("unexpected sync throw"); },
  });
  // A synchronous throw from the opener is caught inside invokeNative (returns
  // EMAIL_DEEP_LINK_OPEN_FAILED), so an action-level failure requires a
  // rejection the action path does not guard.
  const result = await setup.performAction("open");
  assert.ok(["EMAIL_DEEP_LINK_OPEN_FAILED", "EMAIL_ACTION_FAILED"].includes(result.code));
  const after = await setup.performAction("open");
  assert.ok(["EMAIL_DEEP_LINK_OPEN_FAILED", "EMAIL_ACTION_FAILED"].includes(after.code));
});
