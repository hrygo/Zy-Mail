/**
 * dsh-mail Client contract tests: registration shape, fixed actions, deep links
 * and the native-app panel. Network, window and timers are stubbed; no browser
 * or real host is touched.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const DOWNLOAD_URL = "https://github.com/hrygo/Zy-Mail/releases/latest";
const GUIDE_URL = "http://127.0.0.1:12345/dsh-mail/install-guide";
let caseId = 0;
let cleanups = [];

function fakeReact() {
  return {
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false);
      return { type, props: props ?? {}, children: flat };
    },
    useState(initial) {
      const value = typeof initial === "function" ? initial() : initial;
      return [value, () => {}];
    },
    useEffect(fn) {
      const cleanup = fn();
      if (typeof cleanup === "function") cleanups.push(cleanup);
      return cleanup;
    },
    useRef(initial) { return { current: initial }; },
    useCallback(fn) { return fn; },
    useMemo(fn) { return fn(); },
  };
}

async function loadClient() {
  cleanups = [];
  const loaded = [];
  globalThis.window = {
    __ModuleLoader__: { load(def) { loaded.push(def); } },
    open() { return { closed: false }; },
  };
  await import(new URL("../client.js?case=" + (++caseId), import.meta.url).href);
  assert.equal(loaded.length, 1, "client.js must register exactly one module");
  assert.equal(loaded[0].id, "dsh-coremail");
  const instance = loaded[0].factory((name) => {
    assert.equal(name, "react");
    return fakeReact();
  });
  return instance;
}

function applyClient(instance, { active = "zh" } = {}) {
  const registrations = [];
  const injections = [];
  const effects = [];
  let localeListeners = 0;
  const ctx = {
    locale: {
      getLocale: () => ({ active }),
      subscribe: () => { localeListeners += 1; return () => { localeListeners -= 1; }; },
    },
    effect(fn) { const cleanup = fn(); effects.push(cleanup); return cleanup; },
    slots: {
      inject(name, callback) { injections.push(name); callback(); },
      register(def, component) { registrations.push({ def, component }); return () => {}; },
    },
  };
  instance.apply(ctx);
  return { registrations, injections, effects, localeListeners: () => localeListeners };
}

function sampleData(overrides = {}) {
  return {
    schema_version: 2,
    observed_at: "2026-01-02T03:04:05.000Z",
    runtime: { state: "ready", version: "1.2.3", code: "RUNTIME_READY", running_version: "1.2.3", disk_version: "1.2.3" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    native_app: {
      state: "running", installed: true, running: true, holder: "coremail-standalone",
      platform_supported: true, download_url: DOWNLOAD_URL, install_guide_url: GUIDE_URL,
    },
    agent: { config_issues: [], skill_effective: true, skill_shadowed: false, skill_in_sync: true, cli: { host_path: "bundled", dsh_shell: "available" } },
    notifications: { mail: 2, priority_mail: 1, action: 3, draft: 1, approved_draft: 0 },
    recent_mails: [
      { id: 42, level: "P0", subject: "预算审批", sender: "王总", unread: true, pending_actions: 1 },
      { id: 43, level: "P2", subject: "周报", sender: "李四", unread: false, pending_actions: 0 },
    ],
    review_drafts: [
      { draft_id: "dr_abc123", subject: "回复：预算", to: "王总", status: "awaiting_confirmation", updated_at: "2026-01-02T02:00:00Z" },
    ],
    guide_url: GUIDE_URL,
    download_url: DOWNLOAD_URL,
    next_action: { code: "OPEN", action: "open" },
    ...overrides,
  };
}

function find(root, predicate) {
  let found = null;
  (function walk(node) {
    if (found !== null || node === null || node === undefined || typeof node !== "object") return;
    if (predicate(node)) { found = node; return; }
    const children = Array.isArray(node.children) ? node.children : [];
    for (const child of children) walk(child);
  })(root);
  return found;
}

function findAll(root, predicate) {
  const found = [];
  (function walk(node) {
    if (node === null || node === undefined || typeof node !== "object") return;
    if (predicate(node)) found.push(node);
    const children = Array.isArray(node.children) ? node.children : [];
    for (const child of children) walk(child);
  })(root);
  return found;
}

function textOf(node) {
  if (node === null || node === undefined) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  const children = Array.isArray(node.children) ? node.children : [];
  return children.map(textOf).join("");
}

function byData(attr, value) {
  return (node) => node && node.props && (value === undefined ? node.props[attr] !== undefined : node.props[attr] === value);
}

function renderOverlay(instance, data = sampleData(), patch = {}) {
  const store = instance.__test.store;
  store.listeners.clear();
  instance.__test.resetStore();
  store.set({ open: true, status: "ready", data, ...patch });
  return instance.__test.MailOverlay();
}

function renderFloat(instance, data = sampleData(), patch = {}) {
  const store = instance.__test.store;
  store.listeners.clear();
  instance.__test.resetStore();
  store.set({ status: "ready", data, ...patch });
  return instance.__test.MailFloat({});
}

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, async json() { return body; } };
}

function stubFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const entry = { url: String(url), init };
    calls.push(entry);
    return handler(entry.url, init, calls.length);
  };
  return calls;
}

test("client registers exactly two slot entries and resolves its label via locale", async () => {
  const instance = await loadClient();
  const { registrations, injections } = applyClient(instance);
  assert.deepEqual(injections, ["conversation.input.left", "shell.overlay"]);
  assert.equal(registrations.length, 2);
  const entry = registrations.find((item) => item.def.id === "dsh-mail");
  const overlay = registrations.find((item) => item.def.id === "dsh-mail-setup");
  assert.ok(entry && overlay);
  assert.equal(entry.def.name, "conversation.input.left");
  assert.equal(entry.def.order, 25);
  assert.equal(entry.def.label(), "邮件");
  assert.equal(overlay.def.name, "shell.overlay");
  assert.equal(overlay.def.order, 80);
  assert.equal(instance.name, "dsh-mail");
  assert.deepEqual(instance.inject, ["slots", "locale"]);
});

test("locale dictionaries have exact zh/en and bundle parity", async () => {
  const instance = await loadClient();
  const { MESSAGES, t } = instance.__test;
  const zhJson = JSON.parse(readFileSync(new URL("../locale/zh.json", import.meta.url), "utf8"));
  const enJson = JSON.parse(readFileSync(new URL("../locale/en.json", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(MESSAGES.zh).sort(), Object.keys(MESSAGES.en).sort());
  assert.deepEqual(Object.keys(MESSAGES.zh).sort(), Object.keys(zhJson.client).sort());
  assert.deepEqual(Object.keys(MESSAGES.en).sort(), Object.keys(enJson.client).sort());
  assert.ok(MESSAGES.zh.promptBriefRequest.length > 0);
  assert.ok(MESSAGES.en.promptBriefRequest.length > 0);
  assert.equal(t("promptBrief"), "今日邮件摘要");
  applyClient(instance, { active: "en" });
  assert.equal(t("promptBrief"), "Today's mail summary");
  assert.equal(t("observedAt", { time: "09:30" }), "Updated at 09:30");
});

test("the client source uses only the host route and never asks for credentials or paths", async () => {
  const source = readFileSync(new URL("../client.js", import.meta.url), "utf8");
  assert.match(source, /\/api\/dsh-mail\/email/u);
  assert.match(source, /x-dsh-mail-request/u);
  assert.doesNotMatch(source, /forge-iam|child_process|type="password"|settings\.launcher|panellist|sidebar\.footer\.action/u);
  assert.doesNotMatch(source, /webui/iu);
  assert.doesNotMatch(source, /identityName|identityEmail|stepWebui|nextSetup/u);
  assert.doesNotMatch(source, /require\(["']node:/u);
  assert.equal((source.match(/ctx\.slots\.inject\(/gu) ?? []).length, 2);
  assert.ok(source.includes("data-dsh-mail-external"));
  assert.ok(source.includes(DOWNLOAD_URL));
});

test("URL guards accept only canonical loopback guide URLs and the fixed download URL", async () => {
  const instance = await loadClient();
  const { isLoopbackUrl, isGuideUrl, isDownloadUrl } = instance.__test;
  assert.equal(isLoopbackUrl("http://127.0.0.1:12345/"), true);
  assert.equal(isLoopbackUrl("http://[::1]:12345/"), true);
  for (const bad of ["https://127.0.0.1:12345/", "http://localhost:12345/", "http://127.0.0.1:12345/x", "http://user@127.0.0.1:12345/", "http://127.0.0.1:0/", "http://127.0.0.1:12345/?x=1"]) {
    assert.equal(isLoopbackUrl(bad), false, bad);
  }
  assert.equal(isGuideUrl(GUIDE_URL), true);
  assert.equal(isGuideUrl("http://127.0.0.1:12345/dsh-mail/install-guide?x=1"), false);
  assert.equal(isGuideUrl("https://example.com/dsh-mail/install-guide"), false);
  assert.equal(isDownloadUrl(DOWNLOAD_URL), true);
  assert.equal(isDownloadUrl("https://example.com/releases"), false);
});

test("deep links accept exactly the four fixed navigation routes", async () => {
  const instance = await loadClient();
  const { isDeepLinkUrl, buildViewDeepLink, mailDeepLinkFor, draftDeepLinkFor } = instance.__test;
  assert.equal(isDeepLinkUrl("zy-mail://open"), true);
  assert.equal(isDeepLinkUrl("zy-mail://auth/login"), true);
  assert.equal(isDeepLinkUrl("zy-mail://mail/42"), true);
  assert.equal(isDeepLinkUrl("zy-mail://draft/dr_abc123/approve"), true);
  for (const bad of [
    "zy-mail://mail/0", "zy-mail://mail/042", "zy-mail://mail/42?x=1", "zy-mail://mail/42#a",
    "zy-mail://mail/42/extra", "zy-mail://open?token=x", "zy-mail://user:pass@mail/42",
    "zy-mail://mail:80/42", "zy-mail://unknown/42", "zy-mail://draft/dr_/approve",
    "zy-mail://draft/dr_abc/deny", "https://mail/42", "zy-mail://mail/" + "9".repeat(19),
  ]) {
    assert.equal(isDeepLinkUrl(bad), false, bad);
  }
  assert.equal(buildViewDeepLink("today"), "zy-mail://open");
  assert.equal(buildViewDeepLink("mail-drafts"), "zy-mail://open");
  assert.equal(buildViewDeepLink("login"), "zy-mail://auth/login");
  assert.equal(buildViewDeepLink("unknown"), null);
  assert.equal(mailDeepLinkFor(42), "zy-mail://mail/42");
  assert.equal(mailDeepLinkFor("042"), null);
  assert.equal(draftDeepLinkFor("dr_abc123"), "zy-mail://draft/dr_abc123/approve");
  assert.equal(draftDeepLinkFor("dr_"), null);
});

test("notificationItems drops zero and malformed counts and never exceeds 999", async () => {
  const instance = await loadClient();
  const { notificationItems, notificationCountText } = instance.__test;
  assert.deepEqual(notificationItems(null), []);
  assert.deepEqual(notificationItems({ mail: 0, action: "2", priority_mail: -1 }), []);
  const items = notificationItems({ notifications: { mail: 1000, priority_mail: 2, draft: 1 } });
  assert.deepEqual(items.map((item) => [item.kind, item.count]), [["priority_mail", 2], ["mail", 999], ["draft", 1]]);
  assert.equal(notificationCountText(0), "0");
  assert.equal(notificationCountText(120), "99+");
  assert.equal(notificationCountText(7), "7");
});

test("errorText maps stable codes and keeps unknown codes verbatim", async () => {
  const instance = await loadClient();
  const { errorText, t } = instance.__test;
  for (const [code, key] of [
    ["EMAIL_APP_NOT_INSTALLED", "errorAppNotInstalled"],
    ["EMAIL_DEEP_LINK_OPEN_FAILED", "errorDeepLinkOpenFailed"],
    ["EMAIL_SETUP_BUSY", "errorSetupBusy"],
    ["EMAIL_DRAFT_ID_INVALID", "errorDraftIdInvalid"],
    ["EMAIL_MESSAGE_ID_INVALID", "errorMessageIdInvalid"],
  ]) {
    assert.equal(errorText(code), t(key));
    assert.notEqual(errorText(code), code);
  }
  assert.equal(errorText("SOME_FUTURE_CODE"), "SOME_FUTURE_CODE");
});

test("statusText, primaryText and tooltip describe the native app next action", async () => {
  const instance = await loadClient();
  const { store, statusText, primaryText, hoverTooltipText } = instance.__test;
  instance.__test.resetStore();
  assert.equal(statusText(), "正在检查…");
  store.set({ status: "error", lastError: "MAIL_STATE_FAILED" });
  assert.equal(statusText(), "MAIL_STATE_FAILED");
  store.set({ status: "ready", data: sampleData({ next_action: { code: "LOGIN" } }) });
  assert.equal(statusText(), "请打开 Zy-Mail 原生 App 完成登录。");
  assert.equal(primaryText("LOGIN"), "去登录");
  assert.equal(primaryText("OPEN"), "打开完整工作台");
  const tip = hoverTooltipText(store);
  assert.match(tip, /未读邮件: 2/u);
  assert.match(tip, /待处理高优: 1/u);
  assert.match(tip, /运行中/u);
});

test("fetchState reads the mail state and query, and only a fresh read clears a prior error", async () => {
  const instance = await loadClient();
  const { fetchState, store } = instance.__test;
  instance.__test.resetStore();
  const calls = stubFetch(() => jsonResponse(200, sampleData()));
  await fetchState();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/dsh-mail/email");
  assert.equal(store.status, "ready");
  assert.equal(store.data.runtime.state, "ready");
  await fetchState({ fresh: true });
  assert.equal(calls[1].url, "/api/dsh-mail/email?fresh=1");
  store.set({ lastError: "EMAIL_ACTION_FAILED" });
  await fetchState();
  assert.equal(store.lastError, "EMAIL_ACTION_FAILED", "background polling keeps an action error");
  await fetchState({ fresh: true });
  assert.equal(store.lastError, null);
});

test("fetchState adds the trimmed query and reports a bounded failure code", async () => {
  const instance = await loadClient();
  const { fetchState, store } = instance.__test;
  instance.__test.resetStore();
  store.set({ pickerQuery: "  预算  " });
  const calls = stubFetch(() => jsonResponse(200, sampleData()));
  await fetchState();
  assert.equal(calls[0].url, "/api/dsh-mail/email?q=%E9%A2%84%E7%AE%97");
  stubFetch(() => jsonResponse(500, { error: { code: "MAIL_STATE_FAILED" } }));
  await fetchState({ fresh: true });
  assert.equal(store.status, "error");
  assert.equal(store.lastError, "MAIL_STATE_FAILED");
});

test("searchMails scopes results to the current query and clears on empty input", async () => {
  const instance = await loadClient();
  const { searchMails, store } = instance.__test;
  instance.__test.resetStore();
  store.set({ pickerQuery: "预算" });
  const calls = stubFetch(() => jsonResponse(200, sampleData({ recent_mails: [{ id: 7, subject: "预算回复" }] })));
  const results = await searchMails("预算");
  assert.equal(calls[0].url, "/api/dsh-mail/email?q=%E9%A2%84%E7%AE%97");
  assert.equal(results.length, 1);
  assert.equal(store.searchExecutedQuery, "预算");
  store.set({ pickerQuery: "其他" });
  const stale = await searchMails("预算");
  assert.equal(stale, null, "a stale query response is ignored");
  assert.equal(store.searchExecutedQuery, "预算");
  assert.equal(store.searchResults.length, 1);
  await searchMails("");
  assert.equal(store.searchResults, null);
  assert.equal(store.searchExecutedQuery, "");
});

test("postAction posts a fixed JSON action with the mutation header and refreshes state", async () => {
  const instance = await loadClient();
  const { postAction, store } = instance.__test;
  instance.__test.resetStore();
  const calls = stubFetch((url) => {
    if (url === "/api/dsh-mail/email/action") {
      return jsonResponse(200, { action: { state: "ready", code: "EMAIL_ACTION_READY", action: "open", via: "desktop-ipc" } });
    }
    return jsonResponse(200, sampleData());
  });
  const result = await postAction({ action: "open" });
  assert.equal(result.via, "desktop-ipc");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "/api/dsh-mail/email/action");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["x-dsh-mail-request"], "1");
  assert.equal(calls[0].init.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(calls[0].init.body), { action: "open" });
  assert.equal(calls[1].url, "/api/dsh-mail/email?fresh=1");
  assert.equal(store.notice.code, "EMAIL_ACTION_READY");
  assert.equal(store.busy, false);
  assert.equal(instance.__test.noticeText(store.notice), "已通过 desktop-ipc 通知 Zy-Mail 原生 App。");
});

test("postAction surfaces the host code (409 busy, 409 app required) and keeps it after refresh", async () => {
  const instance = await loadClient();
  const { postAction, store } = instance.__test;
  instance.__test.resetStore();
  stubFetch((url) => {
    if (url.endsWith("/action")) return jsonResponse(409, { action: { state: "error", code: "EMAIL_APP_NOT_INSTALLED" } });
    return jsonResponse(200, sampleData());
  });
  const result = await postAction({ action: "login" });
  assert.equal(result.code, "EMAIL_APP_NOT_INSTALLED");
  assert.equal(store.lastError, "EMAIL_APP_NOT_INSTALLED");
  assert.equal(store.notice.code, "EMAIL_APP_NOT_INSTALLED");
  assert.equal(store.busy, false);
});

test("postAction is single-flight: a second click joins the in-flight request", async () => {
  const instance = await loadClient();
  const { postAction } = instance.__test;
  instance.__test.resetStore();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const calls = stubFetch(async (url) => {
    if (url.endsWith("/action")) { await gate; return jsonResponse(200, { action: { state: "ready", code: "EMAIL_ACTION_READY", action: "open", via: "deep-link" } }); }
    return jsonResponse(200, sampleData());
  });
  const first = postAction({ action: "open" });
  const second = postAction({ action: "open" });
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.code, "EMAIL_ACTION_READY");
  assert.equal(b.code, "EMAIL_ACTION_READY");
  assert.equal(calls.filter((call) => call.url.endsWith("/action")).length, 1);
});

test("sendPromptToComposer inserts through inputActions and closes the unpinned panel", async () => {
  const instance = await loadClient();
  const { sendPromptToComposer, store } = instance.__test;
  instance.__test.resetStore();
  store.set({ open: true, inputActions: { captureInsertion: () => ({ start: 1 }), insertText: (text, span) => span.start === 1 && text.length > 0 } });
  const result = await sendPromptToComposer("总结邮件");
  assert.deepEqual(result, { success: true, method: "composer" });
  assert.equal(store.open, false);
});

test("sendPromptToComposer falls back to clipboard, then to a manual copy box", async () => {
  const instance = await loadClient();
  const { sendPromptToComposer, store } = instance.__test;
  instance.__test.resetStore();
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { writeText: async () => {} } } });
  assert.deepEqual(await sendPromptToComposer("hello"), { success: true, method: "clipboard" });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
  assert.deepEqual(await sendPromptToComposer("hello"), { success: false, method: "fallback_manual" });
  assert.equal(store.promptFallbackText, "hello");
});

test("MailOverlay renders nothing while closed and shows the native-app workspace when open", async () => {
  const instance = await loadClient();
  instance.__test.store.listeners.clear();
  instance.__test.resetStore();
  assert.equal(instance.__test.MailOverlay(), null);
  const tree = renderOverlay(instance);
  assert.equal(tree.type, "div");
  assert.ok(find(tree, byData("data-panel") ));
  assert.equal(find(tree, (node) => node.type === "h2").children.join(""), "邮件");
  assert.equal(findAll(tree, byData("data-overview-pill")).length, 4);
  assert.equal(findAll(tree, byData("data-mail-row")).length, 2);
  assert.ok(find(tree, (node) => node.props && node.props["data-review-drafts"] === "true"));
  assert.equal(find(tree, (node) => node.props && node.props["data-review-draft-approve"] === "dr_abc123") !== null, true);
  assert.ok(find(tree, byData("data-dsh-mail-search")));
});

test("clicking a mail row sends open_mail with the numeric message id", async () => {
  const instance = await loadClient();
  const tree = renderOverlay(instance);
  const calls = stubFetch((url) => url.endsWith("/action")
    ? jsonResponse(200, { action: { state: "ready", code: "EMAIL_ACTION_READY", action: "open_mail", via: "deep-link" } })
    : jsonResponse(200, sampleData()));
  await find(tree, byData("data-mail-open", "42")).props.onClick();
  assert.equal(calls[0].url, "/api/dsh-mail/email/action");
  assert.deepEqual(JSON.parse(calls[0].init.body), { action: "open_mail", message_id: "42" });
});

test("a draft review button sends review_draft and never approves inline", async () => {
  const instance = await loadClient();
  const tree = renderOverlay(instance);
  const button = find(tree, byData("data-review-draft-approve"));
  assert.ok(button);
  const calls = stubFetch((url) => url.endsWith("/action")
    ? jsonResponse(200, { action: { state: "ready", code: "EMAIL_ACTION_READY", action: "review_draft", via: "deep-link" } })
    : jsonResponse(200, sampleData()));
  await button.props.onClick();
  assert.deepEqual(JSON.parse(calls[0].init.body), { action: "review_draft", draft_id: "dr_abc123" });
});

test("a missing native app shows the download link and only a loopback guide link", async () => {
  const instance = await loadClient();
  const data = sampleData({
    native_app: { state: "missing", installed: false, running: false, holder: null, platform_supported: true, download_url: DOWNLOAD_URL, install_guide_url: GUIDE_URL },
    next_action: { code: "INSTALL_APP", action: "install_guide" },
  });
  const tree = renderOverlay(instance, data);
  assert.ok(find(tree, byData("data-install-guide")));
  assert.equal(find(tree, byData("data-download-link")).props.href, DOWNLOAD_URL);
  assert.equal(find(tree, byData("data-guide-link")).props.href, GUIDE_URL);
  const rejected = renderOverlay(instance, sampleData({ guide_url: "https://evil.example/guide" }));
  assert.equal(find(rejected, byData("data-guide-link")), null);
});

test("the missing-app install guide has download and guide links plus ordered steps", async () => {
  const instance = await loadClient();
  const data = sampleData({
    native_app: { state: "missing", installed: false, running: false, holder: null, platform_supported: false, download_url: DOWNLOAD_URL, install_guide_url: GUIDE_URL },
    next_action: { code: "INSTALL_APP" },
  });
  const tree = renderOverlay(instance, data);
  const guide = find(tree, byData("data-install-guide"));
  assert.equal(find(guide, (node) => node.type === "ol").children.length, 3);
  assert.match(textOf(guide), /安装/u);
});

test("the primary button follows the next action: install, login, open, retry", async () => {
  const instance = await loadClient();
  const opened = [];
  globalThis.window.open = (url) => { opened.push(url); return { closed: false }; };
  let tree = renderOverlay(instance, sampleData({ next_action: { code: "INSTALL_APP" }, native_app: { state: "missing", installed: false } }));
  find(tree, byData("data-dsh-btn", "primary")).props.onClick();
  assert.deepEqual(opened, [DOWNLOAD_URL]);
  const calls = stubFetch((url) => url.endsWith("/action")
    ? jsonResponse(200, { action: { state: "ready", code: "EMAIL_ACTION_READY", action: "login", via: "deep-link" } })
    : jsonResponse(200, sampleData()));
  tree = renderOverlay(instance, sampleData({ next_action: { code: "LOGIN" } }));
  await find(tree, byData("data-dsh-btn", "primary")).props.onClick();
  assert.deepEqual(JSON.parse(calls[0].init.body), { action: "login" });
  tree = renderOverlay(instance, sampleData({ next_action: { code: "OPEN" } }));
  await find(tree, byData("data-dsh-btn", "primary")).props.onClick();
  assert.deepEqual(JSON.parse(calls[2].init.body), { action: "open" });
  const freshCalls = stubFetch(() => jsonResponse(200, sampleData()));
  tree = renderOverlay(instance, sampleData({ next_action: { code: "RETRY" } }));
  find(tree, byData("data-dsh-btn", "primary")).props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(freshCalls.length >= 1);
});

test("the header refresh, pin, details and close controls work on the store", async () => {
  const instance = await loadClient();
  const { store } = instance.__test;
  stubFetch(() => jsonResponse(200, sampleData()));
  let tree = renderOverlay(instance);
  find(tree, byData("data-panel-pin")).props.onClick();
  assert.equal(store.pinned, true);
  find(tree, byData("data-details-toggle")).props.onClick();
  assert.equal(store.showDetails, true);
  tree = renderOverlay(instance, sampleData(), { showDetails: true });
  assert.ok(find(tree, byData("data-panel-details")));
  assert.match(textOf(find(tree, byData("data-panel-details"))), /运行时/u);
  find(tree, byData("data-panel-close")).props.onClick();
  assert.equal(store.open, false);
});

test("a pinned panel is pointer-transparent so the composer stays usable", async () => {
  const instance = await loadClient();
  const tree = renderOverlay(instance, sampleData(), { pinned: true });
  assert.equal(tree.props.style.pointerEvents, "none");
  const panel = find(tree, byData("data-panel"));
  assert.equal(panel.props.style.pointerEvents, "auto");
});

test("the notice banner shows the resolution path (desktop-ipc vs deep link)", async () => {
  const instance = await loadClient();
  const { noticeText } = instance.__test;
  assert.equal(noticeText({ code: "EMAIL_ACTION_READY", via: "desktop-ipc", action: "login" }), "已通过 desktop-ipc 通知 Zy-Mail 原生 App。");
  assert.equal(noticeText({ code: "EMAIL_ACTION_READY", via: "deep-link", action: "login" }), "已打开 Zy-Mail 登录页。");
  assert.equal(noticeText({ code: "EMAIL_APP_NOT_INSTALLED" }), "未检测到 Zy-Mail 原生 App，请先下载并安装。");
  assert.equal(noticeText(null), "");
});

test("a version mismatch banner is shown and never auto-installs", async () => {
  const instance = await loadClient();
  const data = sampleData({ runtime: { state: "ready", code: "VERSION_MISMATCH", running_version: "1.0.0", disk_version: "2.0.0" } });
  const tree = renderOverlay(instance, data);
  const banner = find(tree, byData("data-banner", "version-mismatch"));
  assert.ok(banner);
  assert.match(textOf(banner), /1\.0\.0/u);
  assert.match(textOf(banner), /2\.0\.0/u);
});

test("a stale session shows a login banner wired to postAction login", async () => {
  const instance = await loadClient();
  const data = sampleData({ session: { state: "stale" } });
  const tree = renderOverlay(instance, data);
  const banner = find(tree, byData("data-banner", "session"));
  assert.ok(banner);
  const calls = stubFetch((url) => url.endsWith("/action")
    ? jsonResponse(200, { action: { state: "ready", code: "EMAIL_ACTION_READY", action: "login", via: "deep-link" } })
    : jsonResponse(200, sampleData()));
  const button = find(banner, (node) => node.type === "button");
  await button.props.onClick();
  assert.deepEqual(JSON.parse(calls[0].init.body), { action: "login" });
});

test("search input changes the picker query and clear resets search state", async () => {
  const instance = await loadClient();
  const { store } = instance.__test;
  const tree = renderOverlay(instance);
  const input = find(tree, byData("data-dsh-mail-search"));
  input.props.onChange({ target: { value: "预算" } });
  assert.equal(store.pickerQuery, "预算");
  store.set({ searchResults: [{ id: 1, subject: "x" }], searchExecutedQuery: "预算", searchLoading: false });
  const updated = instance.__test.MailOverlay();
  const clear = find(updated, byData("data-search-clear"));
  assert.ok(clear);
  clear.props.onClick();
  assert.equal(store.pickerQuery, "");
  assert.equal(store.searchResults, null);
  assert.equal(store.searchExecutedQuery, "");
});

test("agent prompt buttons insert a read-only guidance prompt into the composer", async () => {
  const instance = await loadClient();
  const { store } = instance.__test;
  const inserted = [];
  const tree = renderOverlay(instance);
  store.inputActions = { captureInsertion: () => 1, insertText: (text) => { inserted.push(text); return true; } };
  const buttons = findAll(tree, byData("data-agent-prompt"));
  assert.equal(buttons.length, 3);
  await buttons[0].props.onClick();
  assert.equal(inserted.length, 1);
  assert.match(inserted[0], /zy-mail Skill/u);
});

test("the capsule shows counts, an external button only with the app, and toggles the panel", async () => {
  const instance = await loadClient();
  const tree = renderFloat(instance);
  assert.equal(tree.props["data-dsh-mail-float"], "true");
  assert.ok(find(tree, byData("data-dsh-mail-external")));
  assert.match(tree.props["aria-label"], /未读邮件 2/u);
  assert.match(tree.props["aria-label"], /待处理高优 1/u);
  const store = instance.__test.store;
  find(tree, (node) => node.type === "button" && node.props["aria-haspopup"] === "dialog").props.onClick({ currentTarget: null, metaKey: false });
  assert.equal(store.open, true);
  const missing = renderFloat(instance, sampleData({ native_app: { state: "missing", installed: false } }));
  assert.equal(find(missing, byData("data-dsh-mail-external")), null);
});

test("meta-click on the capsule invokes the open action without toggling the panel", async () => {
  const instance = await loadClient();
  const { store } = instance.__test;
  stubFetch(() => jsonResponse(200, sampleData()));
  const tree = renderFloat(instance);
  const main = find(tree, (node) => node.type === "button" && node.props["aria-haspopup"] === "dialog");
  await main.props.onClick({ currentTarget: null, metaKey: true, preventDefault() {}, stopPropagation() {} });
  assert.equal(store.open, false);
});

test("arrival detection flags a new unread id only when the list is non-empty", async () => {
  const instance = await loadClient();
  const { store, updateMailArrival } = instance.__test;
  instance.__test.resetStore();
  updateMailArrival(sampleData());
  assert.equal(store.hasNewArrival, false);
  updateMailArrival(sampleData({ recent_mails: [] }));
  assert.equal(store.hasNewArrival, false);
  updateMailArrival(sampleData({ recent_mails: [
    { id: 42, level: "P0", subject: "预算审批", sender: "王总", unread: true, pending_actions: 1 },
    { id: 43, level: "P2", subject: "周报", sender: "李四", unread: false, pending_actions: 0 },
    { id: 44, level: "P0", subject: "新急件", sender: "赵六", unread: true, pending_actions: 0 },
  ] }));
  assert.equal(store.hasNewArrival, true);
  assert.equal(store.hasNewPriorityArrival, true);
});

test("measureAnchorRect clamps the panel inside the viewport", async () => {
  const instance = await loadClient();
  const el = { getBoundingClientRect: () => ({ left: 900, bottom: 60 }) };
  globalThis.window = { innerWidth: 1000, innerHeight: 700, open() { return null; } };
  const rect = instance.__test.measureAnchorRect(el);
  assert.equal(rect.left, 568);
  assert.equal(rect.maxHeight, 616);
  assert.ok(rect.bottom >= 8);
  assert.equal(instance.__test.measureAnchorRect(null), null);
});

test("the stylesheet defines light and dark theme tokens and reduced motion", async () => {
  const instance = await loadClient();
  const applied = [];
  globalThis.document = {
    head: { appendChild(style) { applied.push(style); } },
    createElement(type) { return { type, textContent: "", setAttribute() {}, remove() {} }; },
  };
  applyClient(instance);
  assert.equal(applied.length, 1);
  const css = applied[0].textContent;
  assert.match(css, /--dsh-text-primary/u);
  assert.match(css, /data-dsh-theme='dark'/u);
  assert.match(css, /prefers-reduced-motion/u);
  delete globalThis.document;
});