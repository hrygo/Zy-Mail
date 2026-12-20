import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const clientSource = readFileSync(new URL("../client.js", import.meta.url), "utf8");
const originalFetch = globalThis.fetch;

test.after(() => {
  delete globalThis.window;
  delete globalThis.document;
  globalThis.fetch = originalFetch;
  Reflect.deleteProperty(globalThis, "navigator");
});

let effectCleanups = [];
function fakeReact() {
  return {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter((child) => child !== null && child !== undefined) };
    },
    useState(initial) { return [initial, () => { }]; },
    useEffect(fn) {
      const cleanup = fn();
      if (typeof cleanup === "function") effectCleanups.push(cleanup);
      return cleanup;
    },
    useRef(initial) { return { current: initial }; },
    useCallback(fn) { return fn; },
  };
}

let client = null;
async function loadClient() {
  if (client !== null) return client;
  global.window = {
    __ModuleLoader__: {
      load({ id, factory }) {
        assert.equal(id, packageJson.name);
        client = factory(() => fakeReact());
      },
    },
    open() { return {}; },
  };
  await import(new URL("../client.js?shape", import.meta.url).href);
  assert.ok(client);
  return client;
}

function captureActionRequests() {
  const calls = [];
  const previous = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes("/api/dsh-mail/email/action")) {
      calls.push(JSON.parse(String(init.body ?? "{}")));
      return { ok: true, status: 200, json: async () => ({ action: { state: "ready", code: "EMAIL_ACTION_READY" } }) };
    }
    return { ok: false, status: 503, json: async () => ({}) };
  };
  Object.defineProperty(calls, "restore", { value: () => { globalThis.fetch = previous; }, enumerable: false });
  return calls;
}
async function flushPosted() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function applyClient(instance) {
  const registrations = [];
  const injections = [];
  const ctx = {
    locale: { getLocale: () => ({ active: "zh" }), subscribe: () => () => { } },
    effect(fn) { return fn(); },
    slots: {
      inject(name, callback) { injections.push(name); return callback(); },
      register(definition, component) { registrations.push({ ...definition, component }); return () => { }; },
    },
  };
  instance.apply(ctx);
  return { registrations, injections };
}

function find(node, predicate) {
  if (node === null || node === undefined || typeof node !== "object") return null;
  if (predicate(node)) return node;
  for (const child of node.children ?? []) {
    const hit = find(child, predicate);
    if (hit !== null) return hit;
  }
  return null;
}

function textContent(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (node === null || node === undefined || typeof node !== "object") return "";
  return (node.children ?? []).map(textContent).join(" ");
}

function renderOverlay(instance, data) {
  global.document = {
    hidden: true,
    activeElement: null,
    addEventListener() { }, removeEventListener() { },
  };
  Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: async () => { } } }, configurable: true });
  const opens = [];
  global.window.open = (...args) => { opens.push(args); return {}; };
  instance.__test.store.set({ open: true, busy: false, status: "ready", data, notice: null, lastError: null });
  effectCleanups = [];
  const tree = instance.__test.MailOverlay();
  for (const cleanup of effectCleanups.splice(0)) cleanup();
  return { tree, opens };
}

function renderEntry(instance, data, popupResult = {}) {
  global.document = {
    hidden: true,
    activeElement: null,
    addEventListener() { }, removeEventListener() { },
  };
  const opens = [];
  global.window.open = (...args) => { opens.push(args); return popupResult; };
  instance.__test.store.set({ open: false, busy: false, status: "ready", data, notice: null, lastError: null });
  effectCleanups = [];
  const tree = instance.__test.MailFloat();
  for (const cleanup of effectCleanups.splice(0)) cleanup();
  return { tree, opens };
}

test("client registers the composer-toolbar entry and the setup overlay", async () => {
  const instance = await loadClient();
  const { registrations, injections } = applyClient(instance);
  assert.deepEqual(injections, ["conversation.input.left", "shell.overlay"]);
  assert.deepEqual(registrations.map(({ name }) => name), ["conversation.input.left", "shell.overlay"]);
  assert.equal(registrations[0].id, "dsh-mail");
  assert.equal(registrations[0].order, 25);
  assert.equal(registrations[0].label(), "邮件");
  assert.equal(registrations[1].id, "dsh-mail-setup");
  assert.equal(registrations[1].order, 80);
  assert.equal(registrations[0].component, instance.__test.MailFloat);
  assert.equal(registrations[1].component, instance.__test.MailOverlay);
});

test("client activates without an input service and uses session slot actions only while mounted", async () => {
  const instance = await loadClient();
  const availableServices = new Set(["slots", "locale"]);
  assert.deepEqual(instance.inject.filter((name) => !availableServices.has(name)), []);

  let inserted = null;
  const actions = {
    captureInsertion: () => ({ draftRev: 1 }),
    insertText: (text, span) => { inserted = { text, span }; return true; },
  };
  global.document = { hidden: true, addEventListener() { }, removeEventListener() { } };
  instance.__test.store.inputActions = null;
  effectCleanups = [];
  instance.__test.MailFloat({ inputActions: actions });
  assert.equal(instance.__test.store.inputActions, actions);
  assert.equal((await instance.__test.sendPromptToComposer("测试指令")).method, "composer");
  assert.deepEqual(inserted, { text: "测试指令", span: { draftRev: 1 } });
  for (const cleanup of effectCleanups.splice(0)) cleanup();
  assert.equal(instance.__test.store.inputActions, null);
});

test("the manifest declares a web client, the client export, and the guide asset", () => {
  assert.equal(packageJson.dsh.client.platform, "web");
  assert.equal(packageJson.dsh.client.immediately, true);
  assert.equal(packageJson.exports["./client"], "./client.js");
  assert.ok(packageJson.files.includes("client.js"));
  assert.ok(packageJson.files.includes("assets/install-guide.html"));
  assert.equal(packageJson.private, false);
});

test("client source only uses the two routes and contains no forbidden surface", () => {
  assert.match(clientSource, /x-dsh-mail-request/u);
  assert.match(clientSource, /\/api\/dsh-mail\/email/u);
  assert.doesNotMatch(clientSource, /forge-iam|child_process|type=["']password["']|settings\.launcher|panellist|sidebar\.footer\.action/u);
  assert.doesNotMatch(clientSource, /require\(["'](?:node:)?(?:fs|child_process|net|http)["']\)/u);
  assert.equal((clientSource.match(/ctx\.slots\.inject\(/gu) ?? []).length, 2);
});

test("the client accepts only the canonical loopback WebUI URL", async () => {
  const instance = await loadClient();
  const { isLoopbackUrl } = instance.__test;
  assert.equal(isLoopbackUrl("http://127.0.0.1:12345/"), true);
  assert.equal(isLoopbackUrl("http://127.0.0.1:12345"), true);
  assert.equal(isLoopbackUrl("https://127.0.0.1:12345/"), false);
  assert.equal(isLoopbackUrl("http://localhost:12345/"), false);
  assert.equal(isLoopbackUrl("http://127.0.0.1:12345/mail"), false);
  assert.equal(isLoopbackUrl("http://127.0.0.1:12345/?x=1"), false);
  assert.equal(isLoopbackUrl("http://user:pass@127.0.0.1:12345/"), false);
});

test("the client accepts only the bundled loopback guide URL", async () => {
  const instance = await loadClient();
  const { isGuideUrl } = instance.__test;
  assert.equal(isGuideUrl("http://127.0.0.1:65275/dsh-mail/install-guide"), true);
  assert.equal(isGuideUrl("http://[::1]:65275/dsh-mail/install-guide"), true);
  assert.equal(isGuideUrl("https://127.0.0.1:65275/dsh-mail/install-guide"), false);
  assert.equal(isGuideUrl("http://127.0.0.1:65275/dsh-mail/other"), false);
  assert.equal(isGuideUrl("http://127.0.0.1:65275/dsh-mail/install-guide?x=1"), false);
  assert.equal(isGuideUrl("https://example.com/dsh-mail/install-guide"), false);
});

test("the floating entry carries mail and to-do notification counts", async () => {
  const instance = await loadClient();
  const { tree } = renderEntry(instance, {
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "stopped", url: null },
    next_action: { code: "SETUP", command: null, absolute_command: null },
    notifications: { mail: 2, action: 3 },
  });
  assert.match(tree.props["aria-label"], /未读邮件 2/u);
  assert.match(tree.props["aria-label"], /待办 3/u);
  assert.doesNotMatch(tree.props["aria-label"], /。；/u);
  assert.ok(find(tree, (node) => node.props?.title === "未读邮件 2"));
  assert.ok(find(tree, (node) => node.props?.title === "待办 3"));
});

test("notification counts ignore unknown, zero and malformed values", async () => {
  const instance = await loadClient();
  const items = instance.__test.notificationItems({
    notifications: { mail: 2, action: 0, system: 5, extra: "3" },
  });
  assert.deepEqual(items.map(({ kind, count }) => ({ kind, count })), [{ kind: "mail", count: 2 }]);
  assert.deepEqual(instance.__test.notificationItems({ notifications: null }), []);
  assert.deepEqual(instance.__test.notificationItems({ notifications: [] }), []);
  assert.equal(instance.__test.notificationItems({ notifications: { mail: 1200 } })[0].count, 999);
});

test("the setup panel lists notification counts when the host provides them", async () => {
  const instance = await loadClient();
  const { tree } = renderOverlay(instance, {
    guide_url: null,
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "stopped", url: null },
    next_action: { code: "SETUP", command: null, absolute_command: null },
    notifications: { mail: 2, action: 3 },
  });
  assert.match(textContent(tree), /未读邮件 2/u);
  assert.match(textContent(tree), /待办 3/u);
});

test("a retry entry opens the bundled product and install guide directly", async () => {
  const instance = await loadClient();
  const guide = "http://127.0.0.1:65275/dsh-mail/install-guide";
  const { tree, opens } = renderEntry(instance, {
    guide_url: guide,
    runtime: { state: "setup_required" },
    configuration: { state: "unknown" },
    session: { state: "unknown" },
    webui: { state: "unknown", url: null },
    next_action: { code: "RETRY", command: null, absolute_command: null },
  });
  tree.props.onClick();
  assert.deepEqual(opens, [[guide, "_blank"]]);
  assert.equal(instance.__test.store.open, false);
});

test("a retry entry without a usable guide falls back to the panel", async () => {
  const instance = await loadClient();
  const state = {
    guide_url: "https://example.com/dsh-mail/install-guide",
    runtime: { state: "setup_required" },
    configuration: { state: "unknown" },
    session: { state: "unknown" },
    webui: { state: "unknown", url: null },
    next_action: { code: "RETRY", command: null, absolute_command: null },
  };
  const { tree, opens } = renderEntry(instance, state);
  tree.props.onClick();
  assert.deepEqual(opens, []);
  assert.equal(instance.__test.store.open, true);
});

test("a version mismatch opens its recovery guidance in the panel, not the installation guide", async () => {
  const instance = await loadClient();
  const { tree, opens } = renderEntry(instance, {
    guide_url: "http://127.0.0.1:65275/dsh-mail/install-guide",
    runtime: { state: "invalid", code: "VERSION_MISMATCH" },
    configuration: { state: "unknown" }, session: { state: "unknown" },
    webui: { state: "unknown", url: null },
    next_action: { code: "RETRY", command: null, absolute_command: null },
  });
  tree.props.onClick();
  assert.deepEqual(opens, []);
  assert.equal(instance.__test.store.open, true);
});

test("clicking deep analysis or draft reply opens the in-place mail picker and inserts exact mail context", async () => {
  const instance = await loadClient();
  const inserted = [];
  instance.__test.store.set({
    inputActions: {
      captureInsertion() { return { draftRev: 1 }; },
      insertText: (text) => { inserted.push(text); return true; },
      focus: () => { },
    },
  });
  const state = {
    guide_url: "http://127.0.0.1:65275/dsh-mail/install-guide",
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    agent: { cli: { state: "unverified", host_path: "unverified" }, skill_effective: true },
    next_action: { code: "OPEN", command: null, absolute_command: null },
    notifications: { mail: 2, action: 1 },
    recent_mails: [
      { id: "1042", level: "P0", subject: "Q2 架构评审纪要", sender: "张敏", unread: true, api_mid: "2:1tbiAgEDBGqdZssOnwAAmP" },
      { id: "1039", level: "P1", subject: "合同法务终审确认", sender: "李雷", unread: false },
    ],
  };
  const { tree } = renderOverlay(instance, state);
  const deepBtn = find(tree, (node) => node.type === "button" && /深度研判邮件/u.test(textContent(node)));
  assert.ok(deepBtn);
  deepBtn.props.onClick();
  assert.equal(instance.__test.store.pickerMode, "analyze");

  const { tree: pickerTree } = renderOverlay(instance, state);
  assert.match(textContent(pickerTree), /选择要深度研判的邮件/u);
  const mailItemBtn = find(pickerTree, (node) => node.props?.["data-mail-picker-item"] === "1042");
  assert.ok(mailItemBtn);
  await mailItemBtn.props.onClick();

  assert.equal(inserted.length, 1);
  assert.match(inserted[0], /#1042 "Q2 架构评审纪要" 发件人 "张敏"/u);
  assert.match(inserted[0], /zy-mail Skill 的 query 路由/u);
  assert.doesNotMatch(inserted[0], /mail context|query thread/u);
  assert.equal(instance.__test.store.open, false);

  // The draft picker preserves the distinction between saving and requesting approval.
  const { tree: tree2 } = renderOverlay(instance, state);
  const draftBtn = find(tree2, (node) => node.type === "button" && /起草回复/u.test(textContent(node)));
  assert.ok(draftBtn);
  draftBtn.props.onClick();
  assert.equal(instance.__test.store.pickerMode, "draft");

  const { tree: draftPickerTree } = renderOverlay(instance, state);
  const draftOnlyBtn = find(draftPickerTree, (node) => node.props?.["data-mail-picker-draft-only"] === "1042");
  assert.ok(draftOnlyBtn);
  await draftOnlyBtn.props.onClick();
  assert.equal(inserted.length, 2);
  assert.match(inserted[1], /api_mid: "2:1tbiAgEDBGqdZssOnwAAmP"/u);
  assert.match(inserted[1], /zy-mail Skill 的 send-and-reply 路由/u);
  assert.match(inserted[1], /仅保存本地回复草稿/u);
  assert.doesNotMatch(inserted[1], /draft create|draft preview|审批/u);

  instance.__test.store.set({ pickerMode: "draft" });
  const { tree: previewTree } = renderOverlay(instance, state);
  const previewBtn = find(previewTree, (node) => node.props?.["data-mail-picker-item"] === "1042");
  await previewBtn.props.onClick();
  assert.match(inserted[2], /api_mid: "2:1tbiAgEDBGqdZssOnwAAmP"/u);
  assert.match(inserted[2], /zy-mail Skill 的 send-and-reply 路由/u);
  assert.match(inserted[2], /原生 App 审批预览/u);
  assert.doesNotMatch(inserted[2], /draft create|draft preview/u);
});


test("a blocked retry guide popup leaves the panel and visible address", async () => {
  const instance = await loadClient();
  const guide = "http://127.0.0.1:65275/dsh-mail/install-guide";
  const { tree } = renderEntry(instance, {
    guide_url: guide,
    runtime: { state: "setup_required" },
    configuration: { state: "unknown" },
    session: { state: "unknown" },
    webui: { state: "unknown", url: null },
    next_action: { code: "RETRY", command: null, absolute_command: null },
  }, null);
  tree.props.onClick();
  assert.equal(instance.__test.store.open, true);
  assert.equal(instance.__test.store.notice.code, "POPUP_BLOCKED");
  assert.equal(instance.__test.store.notice.url, guide);
});

test("a native setup handoff never opens a browser window", async () => {
  const instance = await loadClient();
  const opens = [];
  globalThis.window.open = (...args) => { opens.push(args); return {}; };
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/setup")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ setup: { state: "ready", code: "EMAIL_READY", url: "https://example.com/" } }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        runtime: { state: "ready" },
        configuration: { state: "ready" },
        session: { state: "ready" },
        webui: { state: "stopped", url: null },
        next_action: { code: "SETUP", command: null, absolute_command: null },
      }),
    };
  };
  const result = await instance.__test.postSetup();
  assert.equal(result.state, "ready");
  assert.equal(opens.length, 0);
  assert.equal(instance.__test.store.lastError, null);
  assert.equal(instance.__test.store.busy, false);
});

test("a failed setup keeps its error code after the state refresh", async () => {
  const instance = await loadClient();
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/setup")) {
      return {
        ok: false,
        status: 502,
        json: async () => ({ setup: { state: "error", code: "EMAIL_PAYLOAD_FAILED", message: "failed" } }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        runtime: { state: "ready" },
        configuration: { state: "ready" },
        session: { state: "ready" },
        webui: { state: "stopped", url: null },
        next_action: { code: "SETUP", command: null, absolute_command: null },
      }),
    };
  };
  await instance.__test.postSetup();
  assert.equal(instance.__test.store.lastError, "EMAIL_PAYLOAD_FAILED");
  assert.equal(instance.__test.store.busy, false);
});

test("background polling keeps a setup error until an explicit refresh", async () => {
  const instance = await loadClient();
  const state = {
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "stopped", url: null },
    next_action: { code: "SETUP", command: null, absolute_command: null },
  };
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => state });
  instance.__test.store.set({ status: "ready", lastError: "EMAIL_PAYLOAD_FAILED", data: null });
  await instance.__test.fetchState();
  assert.equal(instance.__test.store.lastError, "EMAIL_PAYLOAD_FAILED");
  await instance.__test.fetchState({ fresh: true });
  assert.equal(instance.__test.store.lastError, null);
});

test("an onboard setup response keeps a localized notice instead of server prose", async () => {
  const instance = await loadClient();
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/setup")) {
      return {
        ok: false,
        status: 409,
        json: async () => ({ setup: { state: "onboard_required", code: "EMAIL_ONBOARD_REQUIRED", message: "Zy-Mail configuration is required" } }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        runtime: { state: "ready" },
        configuration: { state: "required" },
        session: { state: "ready" },
        webui: { state: "stopped", url: null },
        next_action: { code: "ONBOARD", command: "zy-mail onboard", absolute_command: null },
      }),
    };
  };
  await instance.__test.postSetup();
  assert.equal(instance.__test.store.notice.code, "EMAIL_ONBOARD_REQUIRED");
  assert.equal(instance.__test.store.notice.message, undefined);
  assert.equal(instance.__test.noticeText(instance.__test.store.notice), instance.__test.t("nextOnboard"));
});

test("closing is blocked while a setup action is in flight", async () => {
  const instance = await loadClient();
  instance.__test.store.set({ open: true, busy: true });
  instance.__test.closePanel();
  assert.equal(instance.__test.store.open, true);
  instance.__test.store.set({ busy: false });
  instance.__test.closePanel();
  assert.equal(instance.__test.store.open, false);
});

test("the panel renders the guide link when guide_url exists and opens it once", async () => {
  const instance = await loadClient();
  const guide = "http://127.0.0.1:65275/dsh-mail/install-guide";
  const { tree, opens } = renderOverlay(instance, {
    guide_url: guide,
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "stopped", url: null },
    next_action: { code: "SETUP", command: null, absolute_command: null },
  });
  const link = find(tree, (node) => node.type === "a" && node.props?.href === guide);
  assert.ok(link);
  link.props.onClick({ preventDefault() { } });
  assert.deepEqual(opens, [[guide, "_blank"]]);
});

test("a plugin and runtime version mismatch names both versions and the two ways out", async () => {
  const instance = await loadClient();
  const state = {
    guide_url: null,
    runtime: { state: "invalid", code: "VERSION_MISMATCH", running_version: "1.19.10", disk_version: "1.20.0" },
    configuration: { state: "unknown" },
    session: { state: "unknown" },
    webui: { state: "unknown", url: null },
    next_action: { code: "RETRY", command: null, absolute_command: null },
  };
  const { tree } = renderOverlay(instance, state);
  const text = textContent(tree);
  assert.match(text, /运行中插件 1\.19\.10 · 磁盘 Zy-Mail 1\.20\.0/u);
  assert.match(text, /关闭再启用/u);
  assert.match(text, /完全退出并重新打开 DSH/u);
  assert.match(text, /不会重载/u);
  assert.doesNotMatch(text, /准备并启动/u);
  assert.doesNotMatch(text, /运行时\s+配置\s+登录\s+服务/u);

  const { tree: upgrade } = renderOverlay(instance, {
    ...state,
    runtime: { ...state.runtime, running_version: "1.20.0", disk_version: "1.19.10" },
    next_action: { code: "SETUP", action: "prepare", command: null, absolute_command: null },
  });
  assert.match(textContent(upgrade), /确认「准备并启动」后，安装器将验证并升级本机 Zy-Mail/u);
  assert.doesNotMatch(textContent(upgrade), /关闭再启用/u);

  // A host that reports the code alone keeps the guidance but invents no versions.
  const { tree: legacy } = renderOverlay(instance, {
    ...state,
    runtime: { state: "invalid", code: "VERSION_MISMATCH" },
  });
  assert.match(textContent(legacy), /关闭再启用/u);
  assert.doesNotMatch(textContent(legacy), /运行中插件/u);

  const { tree: other } = renderOverlay(instance, {
    ...state, runtime: { state: "invalid", code: "NODE_VERSION" },
  });
  assert.doesNotMatch(textContent(other), /关闭再启用/u);
});

test("a blocked guide popup leaves a visible, clickable address", async () => {
  const instance = await loadClient();
  const guide = "http://127.0.0.1:65275/dsh-mail/install-guide";
  const { tree } = renderOverlay(instance, {
    guide_url: guide,
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "stopped", url: null },
    next_action: { code: "SETUP", command: null, absolute_command: null },
  });
  global.window.open = () => null;
  const link = find(tree, (node) => node.type === "a" && node.props?.href === guide);
  link.props.onClick({ preventDefault() { } });
  assert.equal(instance.__test.store.notice.code, "POPUP_BLOCKED");
  assert.equal(instance.__test.store.notice.url, guide);
});

test("the panel omits a non-loopback guide URL", async () => {
  const instance = await loadClient();
  const { tree } = renderOverlay(instance, {
    guide_url: "https://example.com/dsh-mail/install-guide",
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "stopped", url: null },
    next_action: { code: "SETUP", command: null, absolute_command: null },
  });
  const link = find(tree, (node) => node.type === "a" && String(node.props?.href ?? "").includes("/dsh-mail/install-guide"));
  assert.equal(link, null);
});

test("locale dictionaries maintain full parity across zh/en and bundle json", async () => {
  const instance = await loadClient();
  const { MESSAGES, t } = instance.__test;
  const zhJson = JSON.parse(readFileSync(new URL("../locale/zh.json", import.meta.url), "utf8"));
  const enJson = JSON.parse(readFileSync(new URL("../locale/en.json", import.meta.url), "utf8"));

  const messagesZhKeys = Object.keys(MESSAGES.zh).sort();
  const messagesEnKeys = Object.keys(MESSAGES.en).sort();
  const zhClientKeys = Object.keys(zhJson.client).sort();
  const enClientKeys = Object.keys(enJson.client).sort();

  assert.deepEqual(messagesZhKeys, messagesEnKeys, "MESSAGES.zh and MESSAGES.en keys must match exactly");
  assert.deepEqual(zhClientKeys, enClientKeys, "zh.json.client and en.json.client keys must match exactly");
  assert.deepEqual(messagesZhKeys, zhClientKeys, "MESSAGES.zh and zh.json.client keys must match exactly");

  assert.ok(MESSAGES.zh.promptAuditTodos.length > 0);
  assert.ok(MESSAGES.en.promptAuditTodos.length > 0);
  assert.ok(zhJson.client.promptAuditTodos.length > 0);
  assert.ok(enJson.client.promptAuditTodos.length > 0);
  assert.equal(t("promptAuditTodos"), "逾期与待办审计");
  for (const key of Object.keys(MESSAGES.zh).filter((key) => key.endsWith("Request")
    || ["promptVerifyCli", "promptDraftInline", "promptExplainDiff"].includes(key))) {
    assert.equal(MESSAGES.zh[key], zhJson.client[key], key);
    assert.equal(MESSAGES.en[key], enJson.client[key], key);
  }
});

test("setup errors show actionable text; unknown control codes stay verbatim", async () => {
  const instance = await loadClient();
  const { errorText, t } = instance.__test;
  for (const [code, key] of [
    ["EMAIL_OFFLINE_BUNDLE_MISSING", "errorOfflineBundleMissing"],
    ["EMAIL_OFFLINE_BUNDLE_INVALID", "errorOfflineBundleInvalid"],
    ["EMAIL_OFFLINE_VERSION_MISMATCH", "errorOfflineVersionMismatch"],
    ["EMAIL_PAYLOAD_FAILED", "errorPayloadFailed"],
    ["EMAIL_RUNTIME_INVALID", "errorRuntimeInvalid"],
    ["EMAIL_SETUP_BUSY", "errorSetupBusy"],
    ["EMAIL_IDENTITY_ALREADY_CONFIGURED", "errorIdentityAlreadyConfigured"],
    ["EMAIL_UPGRADE_REQUIRED", "errorUpgradeRequired"],
  ]) {
    assert.equal(errorText(code), t(key), code);
    assert.notEqual(errorText(code), code);
  }
  assert.equal(errorText("SOME_FUTURE_CODE"), "SOME_FUTURE_CODE");
});

test("isViewUrl and buildViewUrl enforce strict loopback and view whitelist", async () => {
  const instance = await loadClient();
  const { isViewUrl, buildViewUrl } = instance.__test;
  const base = "http://127.0.0.1:12345/";

  assert.equal(isViewUrl("http://127.0.0.1:12345/?view=today"), true);
  assert.equal(isViewUrl("http://127.0.0.1:12345/?view=compose"), true);
  assert.equal(isViewUrl("http://127.0.0.1:12345/?view=mail-drafts"), true);
  assert.equal(isViewUrl("http://127.0.0.1:12345/?view=actions"), true);
  assert.equal(isViewUrl("http://127.0.0.1:12345/?view=knowledge-workbench"), true);

  // Rejected non-loopback or invalid views
  assert.equal(isViewUrl("https://127.0.0.1:12345/?view=today"), false);
  assert.equal(isViewUrl("http://localhost:12345/?view=today"), false);
  assert.equal(isViewUrl("http://127.0.0.1:12345/drafts"), false);
  assert.equal(isViewUrl("http://127.0.0.1:12345/?view=invalid"), false);
  assert.equal(isViewUrl("http://127.0.0.1:12345/?view=today&extra=1"), false);

  // buildViewUrl with aliases
  assert.equal(buildViewUrl(base, "today"), "http://127.0.0.1:12345/?view=today");
  assert.equal(buildViewUrl(base, "drafts"), "http://127.0.0.1:12345/?view=mail-drafts");
  assert.equal(buildViewUrl(base, "compose"), "http://127.0.0.1:12345/?view=compose");
  assert.equal(buildViewUrl(base, "actions"), "http://127.0.0.1:12345/?view=actions");
  assert.equal(buildViewUrl(base, "knowledge"), "http://127.0.0.1:12345/?view=knowledge-workbench");
  assert.equal(buildViewUrl(base, "unknown"), null);
  assert.equal(buildViewUrl("http://example.com/", "today"), null);
});

test("sendPromptToComposer uses captureInsertion and insertText with pure text", async () => {
  const instance = await loadClient();
  const { sendPromptToComposer, store } = instance.__test;

  let captured = false;
  let insertedText = null;
  let insertedSpan = null;
  const fakeSpan = { draftRev: 1, start: 0, end: 0 };

  store.set({
    pinned: false,
    inputActions: {
      captureInsertion() { captured = true; return fakeSpan; },
      insertText(text, span) {
        insertedText = text;
        insertedSpan = span;
        return true;
      },
    },
  });

  const res = await sendPromptToComposer("测试纯文本指令");
  assert.equal(res.success, true);
  assert.equal(res.method, "composer");
  assert.equal(captured, true);
  assert.equal(insertedText, "测试纯文本指令");
  assert.equal(insertedSpan, fakeSpan);
  assert.doesNotMatch(insertedText, /<span/u);
});

test("sendPromptToComposer falls back to clipboard when composer insertion fails", async () => {
  const instance = await loadClient();
  const { sendPromptToComposer, store } = instance.__test;

  let copiedText = null;
  Object.defineProperty(globalThis, "navigator", {
    value: { clipboard: { writeText: async (text) => { copiedText = text; } } },
    configurable: true,
  });

  store.set({
    pinned: false,
    inputActions: {
      captureInsertion() { return null; },
      insertText() { return false; },
    },
  });

  const res = await sendPromptToComposer("剪贴板兜底指令");
  assert.equal(res.success, true);
  assert.equal(res.method, "clipboard");
  assert.equal(copiedText, "剪贴板兜底指令");
});

test("sendPromptToComposer sets promptFallbackText when both composer and clipboard fail", async () => {
  const instance = await loadClient();
  const { sendPromptToComposer, store } = instance.__test;

  Object.defineProperty(globalThis, "navigator", {
    value: { clipboard: { writeText: async () => { throw new Error("clipboard denied"); } } },
    configurable: true,
  });

  store.set({
    pinned: false,
    inputActions: null,
    promptFallbackText: null,
  });

  const res = await sendPromptToComposer("手动复制指令");
  assert.equal(res.success, false);
  assert.equal(res.method, "fallback_manual");
  assert.equal(store.promptFallbackText, "手动复制指令");
});

test("split-action capsule provides external direct button and hover tooltip", async () => {
  const instance = await loadClient();
  const { tree, opens } = renderEntry(instance, {
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
    notifications: { mail: 3, priority_mail: 1, action: 2, draft: 1, approved_draft: 0 },
  });

  assert.equal(tree.props["data-dsh-mail-float"], "true");
  assert.match(tree.props.title, /工作台/u);
  assert.match(tree.props.title, /待处理高优: 1/u);
  assert.doesNotMatch(tree.props.title, /Agent/u, "the capsule must not claim a permission tier that no longer exists");

  // External direct button
  const externalButton = find(tree, (node) => node.type === "button" && node.props?.["aria-label"] === "直达原生 App");
  assert.ok(externalButton, "external direct button must exist");

  // Clicking external direct button hands the draft view to the native app
  const directCalls = captureActionRequests();
  externalButton.props.onClick({ stopPropagation() { }, preventDefault() { } });
  await flushPosted();
  assert.deepEqual(directCalls, [{ action: "open_view", view: "mail-drafts" }]);
  assert.deepEqual(opens, []);
  directCalls.restore();
});

test("split-action capsule supports metaKey/ctrlKey click for direct WebUI navigation", async () => {
  const instance = await loadClient();
  const { tree, opens } = renderEntry(instance, {
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
    notifications: { mail: 1, priority_mail: 0, action: 0, draft: 0, approved_draft: 0 },
  });

  // Cmd+Click on main container hands the today view to the native app
  const todayCalls = captureActionRequests();
  tree.props.onClick({ metaKey: true, stopPropagation() { }, preventDefault() { } });
  await flushPosted();
  assert.deepEqual(todayCalls, [{ action: "open_view", view: "today" }]);
  assert.deepEqual(opens, []);
  todayCalls.restore();
});

test("opening the workbench clears both new mail indicators", async () => {
  const instance = await loadClient();
  const { store } = instance.__test;
  const { tree } = renderEntry(instance, {
    runtime: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "OPEN" },
  });
  store.set({ hasNewArrival: true, hasNewPriorityArrival: true });
  const button = find(tree, (node) => node.props?.["data-dsh-mail-external"] === "true");
  assert.ok(button);
  try {
    button.props.onClick({ stopPropagation() {}, preventDefault() {} });
    assert.equal(store.hasNewArrival, false);
    assert.equal(store.hasNewPriorityArrival, false);
  } finally {
    store.set({ hasNewArrival: false, hasNewPriorityArrival: false });
  }
});

test("approved draft relay guides back to the original conversation without inserting confirmation", async () => {
  const instance = await loadClient();
  let deliveredPrompt = null;
  instance.__test.store.set({
    inputActions: {
      captureInsertion() { return { draftRev: 1 }; },
      insertText(text) { deliveredPrompt = text; return true; },
    },
  });

  const { tree } = renderOverlay(instance, {
    guide_url: null,
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
    notifications: { mail: 2, action: 0, draft: 1, approved_draft: 1 },
  });

  assert.match(textContent(tree), /1 份草稿已批准，等待投递/u);
  const pendingPill = find(tree, (node) => node.props?.["data-overview-pill"] === "draft");
  assert.ok(pendingPill, "pending drafts remain visible when other drafts are approved");
  assert.match(textContent(pendingPill), /待审批草稿\s+1/u);
  const relayButton = find(tree, (node) => node.type === "button" && textContent(node).includes("让 Agent 立即发送"));
  assert.equal(relayButton, null);
  assert.match(textContent(tree), /回到发起草稿预览的会话继续/u);
  const draftsButton = find(tree, (node) => node.type === "button" && textContent(node).includes("查看草稿"));
  assert.ok(draftsButton);

  // Keep the title and action readable when the guidance wraps.
  const relayTitle = find(tree, (node) => node.type === "span" && node.props?.style?.textOverflow === "ellipsis"
    && /份草稿已批准/u.test(textContent(node)));
  assert.ok(relayTitle, "relay banner title truncates on one line");
  assert.equal(relayTitle.props.style.whiteSpace, "nowrap");
  assert.ok(relayTitle.props.title.includes("份草稿已批准"), "truncated title keeps the full text as a tooltip");
  const relayActions = find(tree, (node) => node.type === "div" && node.props?.style?.whiteSpace === "nowrap"
    && node.props?.style?.flex === "0 0 auto");
  assert.ok(relayActions, "relay banner actions never wrap");

  await draftsButton.props.onClick();
  assert.equal(deliveredPrompt, null);
});

test("migration relay shows the existing handoff as text and omits setup and confirmation controls", async () => {
  const instance = await loadClient();
  const path = "/fixture/data/migration/handoffs/mh_example/handoff.json";
  const { tree } = renderOverlay(instance, {
    runtime: { state: "invalid", code: "VERSION_MISMATCH" },
    configuration: { state: "unknown" },
    webui: { state: "stopped" },
    next_action: { code: "MIGRATION" },
    pending_install: { migration_handoff: { handoff_path: path } },
  });
  assert.ok(find(tree, (node) => node.type === "code" && textContent(node) === path));
  assert.match(textContent(tree), /按原作业的迁移指南核验备份和目标运行时/u);
  assert.equal(find(tree, (node) => node.type === "button" && node.props?.["data-dsh-btn"] === "primary"), null);
});

test("overlay distinguishes an unverified Agent CLI from a ready workbench", async () => {
  const instance = await loadClient();
  const { tree } = renderOverlay(instance, {
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
    agent: { cli: { state: "unverified", host_path: "missing" } },
  });
  assert.match(textContent(tree), /Agent 命令环境尚未核验/u);
  assert.match(textContent(tree), /PATH/u);
  assert.match(textContent(tree), /让 Agent 核验/u);

  // When host_path matches runtime and skill is effective, suppress the loud yellow warning banner
  const { tree: quietTree } = renderOverlay(instance, {
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
    agent: { cli: { state: "unverified", host_path: "matches_runtime" }, skill_effective: true, skill_in_sync: true },
  });
  assert.doesNotMatch(textContent(quietTree), /宿主 PATH 未找到/u);
  assert.doesNotMatch(textContent(quietTree), /请在该环境确认 zy-mail 可运行/u);

  // When skill_effective is false (shadowed by a conflicting skill), surface the skill conflict banner
  const { tree: conflictTree } = renderOverlay(instance, {
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
    agent: { cli: { state: "unverified", host_path: "matches_runtime" }, skill_effective: false, skill_shadowed: true },
  });
  assert.match(textContent(conflictTree), /Skill 与 CLI 入口冲突/u);
});

test("overlay warns when unsupported host settings no longer restrict CLI writes", async (t) => {
  const instance = await loadClient();
  const { store } = instance.__test;
  t.after(() => store.set({ dismissedDiagKey: null }));
  store.set({ dismissedDiagKey: null });
  const state = {
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
    agent: {
      cli: { state: "unverified", host_path: "missing" },
      config_issues: ["CONFIG_UNSUPPORTED_FIELDS"],
    },
  };
  const { tree } = renderOverlay(instance, state);
  assert.match(textContent(tree), /不支持的设置/u);
  assert.match(textContent(tree), /不会限制 CLI 写入/u);
  const cliBanner = find(tree, (node) => node.props?.["data-diagnostic-banner"] === "cli_missing");
  assert.ok(cliBanner);
  const dismiss = find(cliBanner, (node) => node.type === "button" && node.props?.["aria-label"] === "关闭");
  dismiss.props.onClick();
  const { tree: afterDismiss } = renderOverlay(instance, state);
  assert.match(textContent(afterDismiss), /不会限制 CLI 写入/u);
});

test("overlay hides internal status plumbing when healthy and offers drafting without a profile gate", async () => {
  const instance = await loadClient();
  const { tree } = renderOverlay(instance, {
    guide_url: "http://127.0.0.1:65275/dsh-mail/install-guide",
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
    notifications: { mail: 0, action: 0, draft: 0, approved_draft: 0 },
  });

  const fullText = textContent(tree);
  assert.doesNotMatch(fullText, /本地邮件工作台已就绪/u);
  assert.doesNotMatch(fullText, /已注册 17 项工具/u);
  assert.doesNotMatch(fullText, /产品与安装说明/u);
  // There is no read-only tier to be blocked by: drafting is a local write the
  // CLI performs, and sending still needs approval in the web UI.
  assert.doesNotMatch(fullText, /需 full 档/u);
  assert.doesNotMatch(fullText, /只读安全档/u);

  // Quick launch dock
  const todayDock = find(tree, (node) => node.type === "button" && textContent(node).includes("今日"));
  assert.ok(todayDock, "quick launch today dock button must exist");

  // Clicking today dock does not trigger false-positive POPUP_BLOCKED even when window.open returns null
  global.window.open = () => null;
  todayDock.props.onClick();
  assert.equal(instance.__test.store.notice, null);
});

test("overlay renders warning and preserves local dock when session is stale", async () => {
  const instance = await loadClient();
  const { tree } = renderOverlay(instance, {
    guide_url: null,
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "stale" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "LOGIN", command: "zy-mail login", absolute_command: null },
    notifications: { mail: 5, action: 1 },
  });

  assert.match(textContent(tree), /远端会话已过期，本地历史仍可查看/u);
  assert.equal(textContent(tree).includes(instance.__test.t("browserLoginHint")), false, "stale banner must not duplicate browserLoginHint at bottom");
  const draftsDock = find(tree, (node) => node.type === "button" && textContent(node).includes("草稿"));
  assert.ok(draftsDock, "quick launch dock remains available when session is stale");

  const loginButton = find(tree, (node) => node.type === "button" && node.props?.["data-dsh-login-action"] === "browser");
  assert.ok(loginButton, "stale sessions must expose an in-panel browser login");
  assert.equal(textContent(loginButton), "在原生 App 中登录");
  assert.doesNotMatch(textContent(tree), /复制登录命令/u);

  instance.__test.store.set({ busy: true });
  effectCleanups = [];
  const busyTree = instance.__test.MailOverlay();
  for (const cleanup of effectCleanups.splice(0)) cleanup();
  const busyButton = find(busyTree, (node) => node.type === "button" && node.props?.["data-dsh-login-action"] === "browser");
  assert.equal(textContent(busyButton), "正在唤起 Zy-Mail 原生 App…");
  assert.equal(busyButton.props.disabled, true);
  instance.__test.store.set({ busy: false });

  let posted = null;
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).endsWith("/action")) {
      posted = options;
      return { ok: true, status: 200, json: async () => ({ action: { state: "ready", code: "EMAIL_LOGIN_READY" } }) };
    }
    return {
      ok: true, status: 200,
      json: async () => ({
        runtime: { state: "ready" }, configuration: { state: "ready" },
        session: { state: "ready" }, webui: { state: "running", url: "http://127.0.0.1:12345/" },
        next_action: { code: "OPEN", command: null, absolute_command: null },
      }),
    };
  };
  await loginButton.props.onClick();
  assert.deepEqual(JSON.parse(posted.body), { action: "login" });
  assert.equal(posted.headers["x-dsh-mail-request"], "1");
  assert.equal(posted.signal, undefined, "browser authentication must survive panel closure");

  assert.equal(instance.__test.store.notice?.code, "EMAIL_LOGIN_READY");
  assert.equal(instance.__test.store.notice?.tone, "success");
  assert.equal(instance.__test.noticeText(instance.__test.store.notice), instance.__test.t("loginCompleted"));

  effectCleanups = [];
  const afterTree = instance.__test.MailOverlay();
  for (const cleanup of effectCleanups.splice(0)) cleanup();
  const afterText = String(textContent(afterTree));
  assert.equal(afterText.includes(instance.__test.t("browserLoginHint")), false, "completed login must never show pre-login browserLoginHint");
  assert.ok(afterText.includes(instance.__test.t("loginCompleted")));

  const dismissBtn = find(afterTree, (node) => node.type === "button" && node.props?.["data-dsh-notice-dismiss"] === "true");
  assert.ok(dismissBtn, "completed notice must expose a dismiss button");
  dismissBtn.props.onClick();
  assert.equal(instance.__test.store.notice, null);

  await instance.__test.postAction({ action: "login" });
  assert.equal(instance.__test.store.notice?.code, "EMAIL_LOGIN_READY");
  instance.__test.closePanel();
  assert.equal(instance.__test.store.notice, null, "closing panel clears transient completion notice");

  await instance.__test.postAction({ action: "login" });
  assert.equal(instance.__test.store.notice?.code, "EMAIL_LOGIN_READY");
  await instance.__test.fetchState({ fresh: true });
  assert.equal(instance.__test.store.notice, null, "manual fresh refresh clears transient completion notice");

  instance.__test.store.set({ notice: { code: "EMAIL_LOGIN_REQUIRED" } });
  await instance.__test.fetchState();
  assert.equal(instance.__test.store.notice, null, "EMAIL_LOGIN_REQUIRED clears once session becomes ready");
});

test("overlay anchors above the composer input box left edge and renders a single-screen 2-column grid without raw SHORTCUTSHINT", async () => {
  const instance = await loadClient();
  const { measureAnchorRect, store } = instance.__test;

  const fakeTextarea = {};
  const fakeComposerBox = {
    querySelector(sel) {
      return sel.includes("textarea") ? fakeTextarea : null;
    },
    getBoundingClientRect() {
      return { left: 312, top: 820, width: 680, height: 96 };
    },
  };
  const fakeCapsule = {
    parentElement: fakeComposerBox,
    getBoundingClientRect() {
      return { left: 420, top: 868, width: 140, height: 28 };
    },
  };

  global.window.innerHeight = 960;
  global.window.innerWidth = 1440;
  const rect = measureAnchorRect(fakeCapsule);
  // The cap follows the room above the composer (960 - 148 - 12), capped by the
  // comfort ceiling, so a default open panel is not clipped into a scrollbar.
  assert.deepEqual(rect, { left: 312, bottom: 148, maxHeight: 680 });

  store.set({ anchorRect: rect });
  const { tree } = renderOverlay(instance, {
    guide_url: null,
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
    notifications: { mail: 10, priority_mail: 10, action: 4, draft: 0, approved_draft: 0 },
  });

  assert.equal(tree.props.style.padding, "0 0 148px 312px");
  const panel = find(tree, (node) => node.props?.id === "dsh-mail-panel");
  assert.ok(panel, "compact popover panel must exist");
  assert.equal(panel.props.style.maxHeight, "680px");

  const fullText = textContent(tree);
  assert.doesNotMatch(fullText, /SHORTCUTSHINT/u);
  assert.match(fullText, /Agent 快捷指令/u);
  assert.doesNotMatch(fullText, /[🔥🚀✍️☀️✏️📂📌🧠📋🔍✉️📬⚡️📎⚠️✨]/u, "panel uses clean SVG icons instead of emojis");

  const grid = find(tree, (node) => node.type === "div" && node.props?.style?.gridTemplateColumns === "repeat(2, minmax(0, 1fr))");
  assert.ok(grid, "prompt cards must use a 2-column grid for single-screen zero-scroll layout");
});

test("notification UI deduplicates identical priority/unread capsule badges, highlights new arrivals, and makes header overview pills clickable", async () => {
  const instance = await loadClient();
  const { store } = instance.__test;

  store.set({ lastMailCount: 2, hasNewArrival: true });
  const { tree: floatTree } = renderEntry(instance, {
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
    notifications: { priority_mail: 5, mail: 5, action: 2, draft: 1, approved_draft: 0 },
  });

  assert.equal(floatTree.props["data-new-arrival"], "true");
  assert.match(floatTree.props.title, /收到新邮件/u);
  assert.ok(find(floatTree, (node) => node.props?.title === "待处理高优 5"));
  assert.equal(find(floatTree, (node) => node.props?.title === "未读邮件 5"), null, "duplicate mail badge is suppressed when equal to priority_mail");

  // Opening the panel clears hasNewArrival
  floatTree.props.onClick({});
  assert.equal(store.hasNewArrival, false);

  // Header overview pills are clickable and navigate to the corresponding WebUI view
  const { tree: overlayTree, opens } = renderOverlay(instance, {
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
    notifications: { priority_mail: 5, mail: 8, action: 2, draft: 1, approved_draft: 0 },
    agent: { cli: { state: "unverified", host_path: "missing" }, config_issues: ["CONFIG_UNSUPPORTED_FIELDS"] },
  });

  // Draft badge is not duplicated in the header when relay banner is already active
  assert.equal(find(overlayTree, (node) => node.props?.["data-overview-pill"] === "draft"), null);

  const actionPill = find(overlayTree, (node) => node.props?.["data-overview-pill"] === "action");
  assert.ok(actionPill, "action overview pill must be a clickable button");
  const pillCalls = captureActionRequests();
  actionPill.props.onClick();
  await flushPosted();
  assert.deepEqual(pillCalls, [{ action: "open_view", view: "actions" }]);
  assert.deepEqual(opens, []);
  pillCalls.restore();

  // Unified diagnostic banner shows only the highest-priority warning and can be dismissed
  const diagBanner = find(overlayTree, (node) => Boolean(node.props?.["data-diagnostic-banner"]));
  assert.ok(diagBanner);
  assert.equal(diagBanner.props["data-diagnostic-banner"], "cli_missing");
  const dismissBtn = find(diagBanner, (node) => node.type === "button" && node.props?.["aria-label"] === "关闭");
  assert.ok(dismissBtn);
  dismissBtn.props.onClick();
  assert.equal(store.dismissedDiagKey, "cli_missing");
});

test("hoverTooltipText, updateMailArrival, and fetchState preserve accurate counts and upgrade fresh requests", async () => {
  const instance = await loadClient();
  const { hoverTooltipText, fetchState, store } = instance.__test;

  // 1. Tooltip preserves each count, including zero and unavailable values.
  const tip = hoverTooltipText({
    hasNewArrival: false,
    data: {
      webui: { state: "running" },
      notifications: { priority_mail: 0, mail: 4, draft: 2, approved_draft: 0 },
    },
  });
  assert.match(tip, /待处理高优: 0/u);
  assert.match(tip, /未读邮件: 4/u);
  assert.match(tip, /待审批草稿: 2/u);
  assert.match(tip, /已批准待发草稿: 0/u);
  const unknownTip = hoverTooltipText({
    hasNewArrival: false,
    data: { webui: { state: "running" }, notifications: { priority_mail: null, mail: 4, draft: 0, approved_draft: 1 } },
  });
  assert.match(unknownTip, /待处理高优: —/u);
  assert.match(unknownTip, /待审批草稿: 0/u);
  assert.match(unknownTip, /已批准待发草稿: 1/u);

  // 2. Fresh fetchState is not swallowed by an in-flight non-fresh background poll,
  // and reading all unread mails clears hasNewArrival.
  const requestedUrls = [];
  let resolveFirst;
  const firstPromise = new Promise((r) => { resolveFirst = r; });

  store.set({ lastMailCount: 3, hasNewArrival: true });
  globalThis.fetch = async (url) => {
    requestedUrls.push(String(url));
    if (requestedUrls.length === 1) {
      await firstPromise;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          runtime: { state: "ready" },
          configuration: { state: "ready" },
          session: { state: "ready" },
          webui: { state: "running", url: "http://127.0.0.1:12345/" },
          next_action: { code: "OPEN", command: null, absolute_command: null },
          notifications: { mail: 3, draft: 1, approved_draft: 0 },
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        runtime: { state: "ready" },
        configuration: { state: "ready" },
        session: { state: "ready" },
        webui: { state: "running", url: "http://127.0.0.1:12345/" },
        next_action: { code: "OPEN", command: null, absolute_command: null },
        notifications: { mail: 0, draft: 0, approved_draft: 1 },
      }),
    };
  };

  const bgCall = fetchState({ fresh: false });
  const freshCall = fetchState({ fresh: true });
  resolveFirst();
  const [, freshBody] = await Promise.all([bgCall, freshCall]);

  assert.deepEqual(requestedUrls, ["/api/dsh-mail/email", "/api/dsh-mail/email?fresh=1"]);
  assert.equal(freshBody.notifications.approved_draft, 1);
  assert.equal(store.hasNewArrival, false, "hasNewArrival clears automatically when unread mail drops to 0");
});

test("simultaneous fresh requests share one refresh after a background request", async () => {
  const instance = await loadClient();
  const { fetchState, store } = instance.__test;
  const previousFetch = globalThis.fetch;
  let releaseBackground;
  let releaseFresh;
  const backgroundGate = new Promise((resolve) => { releaseBackground = resolve; });
  const freshGate = new Promise((resolve) => { releaseFresh = resolve; });
  const urls = [];
  globalThis.fetch = async (url) => {
    const call = urls.push(String(url));
    await (call === 1 ? backgroundGate : freshGate);
    return {
      ok: true,
      json: async () => ({ notifications: { mail: 0, draft: call === 1 ? 1 : 0, approved_draft: call === 1 ? 0 : 1 } }),
    };
  };

  const background = fetchState();
  const firstFresh = fetchState({ fresh: true });
  const secondFresh = fetchState({ fresh: true });
  try {
    releaseBackground();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(urls, ["/api/dsh-mail/email", "/api/dsh-mail/email?fresh=1"]);
  } finally {
    releaseFresh();
    await Promise.all([background, firstFresh, secondFresh]);
    globalThis.fetch = previousFetch;
  }
  assert.equal(store.data.notifications.draft, 0);
  assert.equal(store.data.notifications.approved_draft, 1);
});

test("interactive scope filter bar dynamically updates Card 1 badge and generated prompt", async () => {
  const instance = await loadClient();
  const { store } = instance.__test;
  const deliveredPrompts = [];
  store.set({
    activeScopeTime: "today",
    activeScopeFilter: "p0p1",
    inputActions: {
      captureInsertion() { return { draftRev: 1 }; },
      insertText(text) { deliveredPrompts.push(text); return true; },
    },
  });

  const state = {
    guide_url: null,
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
    notifications: { mail: 3, priority_mail: 1, action: 0, draft: 0, approved_draft: 0 },
  };

  const { tree } = renderOverlay(instance, state);
  const scopeBar = find(tree, (node) => node.props?.["data-scope-bar"] === "true");
  assert.ok(scopeBar, "interactive scope bar must be rendered in ready state");
  const cardBadge = find(tree, (node) => node.props?.["data-card-scope-badge"] === "true");
  assert.ok(cardBadge);
  assert.equal(textContent(cardBadge), "今日 · P0+P1 高优");

  // Switch time scope to 3days and filter to attachment
  const btn3Days = find(tree, (node) => node.props?.["data-scope-time"] === "3days");
  const btnAttachment = find(tree, (node) => node.props?.["data-scope-filter"] === "attachment");
  assert.ok(btn3Days);
  assert.ok(btnAttachment);
  btn3Days.props.onClick();
  btnAttachment.props.onClick();
  assert.equal(store.activeScopeTime, "3days");
  assert.equal(store.activeScopeFilter, "attachment");

  const { tree: updatedTree } = renderOverlay(instance, state);
  const updatedBadge = find(updatedTree, (node) => node.props?.["data-card-scope-badge"] === "true");
  assert.equal(textContent(updatedBadge), "近 3 天 · 含附件邮件");

  const card1 = find(updatedTree, (node) => node.props?.["data-prompt-card"] === "1");
  assert.ok(card1);
  card1.props.onClick();
  assert.equal(deliveredPrompts.length, 1);
  assert.match(deliveredPrompts[0], /zy-mail Skill 的 query 路由/u);
  assert.match(deliveredPrompts[0], /近 3 天 · 含附件邮件/u);
  assert.match(deliveredPrompts[0], /北京时间/u);
  assert.doesNotMatch(deliveredPrompts[0], /query search|--since|--has-attachment/u);

  const { tree: auditTree } = renderOverlay(instance, state);
  const auditCard = find(auditTree, (node) => node.props?.["data-prompt-card"] === "3");
  auditCard.props.onClick();
  assert.match(deliveredPrompts[1], /zy-mail Skill 的 query 路由/u);
  assert.match(deliveredPrompts[1], /全部未完成邮件待办/u);
  assert.doesNotMatch(deliveredPrompts[1], /query actions|todo unclosed/u);

  // Restore defaults
  store.set({ activeScopeTime: "today", activeScopeFilter: "p0p1" });
});

test("scope filter bar keeps both segmented groups on a single non-wrapping line", async () => {
  const instance = await loadClient();
  const { store } = instance.__test;

  store.set({
    pinned: true,
    activeScopeTime: "today",
    activeScopeFilter: "p0p1",
  });
  const state = {
    guide_url: null,
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
    notifications: { mail: 3, priority_mail: 1, action: 0, draft: 0, approved_draft: 0 },
  };

  const { tree } = renderOverlay(instance, state);
  const panel = find(tree, (node) => node.props?.id === "dsh-mail-panel");
  const card1Box = find(tree, (node) => node.props?.["data-card-1-box"] === "true");
  const scopeBar = find(tree, (node) => node.props?.["data-scope-bar"] === "true");
  assert.ok(panel && card1Box && scopeBar);
  assert.equal(scopeBar.props.style.flexWrap, "nowrap");

  const groups = scopeBar.children.filter((node) => node?.props?.role === "group");
  assert.equal(groups.length, 2);
  for (const group of groups) {
    assert.equal(group.props.style.flexWrap, "nowrap");
    assert.equal(group.props.style.flex, "0 0 auto");
  }

  const serializeStyleTree = (node) => ({
    style: node.props?.style ?? {},
    text: node.children.every((c) => typeof c === "string") ? node.children.join("") : null,
    children: node.children.filter((c) => c && typeof c === "object").map(serializeStyleTree),
  });

  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent(`
      <style>
        #dsh-mail-panel {
          font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "PingFang SC", "Hiragino Sans GB", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans CJK SC", "Helvetica Neue", system-ui, sans-serif;
        }
        #dsh-mail-panel button { font-family: inherit; }
      </style>
      <section id="dsh-mail-panel"><div id="card1"><div id="scope-bar"></div></div></section>
    `);
    const metrics = await page.evaluate(({ panelStyle, cardStyle, barSpec }) => {
      const panelEl = document.querySelector("#dsh-mail-panel");
      const cardEl = document.querySelector("#card1");
      const barEl = document.querySelector("#scope-bar");
      Object.assign(panelEl.style, panelStyle);
      Object.assign(cardEl.style, cardStyle);
      Object.assign(barEl.style, barSpec.style);
      for (const groupSpec of barSpec.children) {
        const groupEl = document.createElement("div");
        Object.assign(groupEl.style, groupSpec.style);
        for (const btnSpec of groupSpec.children) {
          const btnEl = document.createElement("button");
          Object.assign(btnEl.style, btnSpec.style);
          btnEl.textContent = btnSpec.text ?? "";
          groupEl.appendChild(btnEl);
        }
        barEl.appendChild(groupEl);
      }
      const groupRects = [...barEl.children].map((el) => el.getBoundingClientRect());
      const btnRects = [...barEl.querySelectorAll("button")].map((el) => ({
        text: el.textContent,
        top: el.getBoundingClientRect().top,
        bottom: el.getBoundingClientRect().bottom,
        left: el.getBoundingClientRect().left,
        right: el.getBoundingClientRect().right,
      }));
      return {
        scrollWidth: barEl.scrollWidth,
        clientWidth: barEl.clientWidth,
        groupCount: groupRects.length,
        gapBetweenGroups: groupRects[1].left - groupRects[0].right,
        btnRects,
      };
    }, {
      panelStyle: panel.props.style,
      cardStyle: card1Box.props.style,
      barSpec: serializeStyleTree(scopeBar),
    });

    assert.equal(metrics.btnRects.length, 7);
    assert.ok(metrics.scrollWidth <= metrics.clientWidth, `scope bar should fit cleanly on one row without horizontal overflow: ${JSON.stringify(metrics)}`);
    assert.ok(metrics.gapBetweenGroups > 0, `filter group must sit to the right of time group on one row: ${JSON.stringify(metrics)}`);
    const baselineTop = metrics.btnRects[0].top;
    for (const btn of metrics.btnRects) {
      assert.ok(Math.abs(btn.top - baselineTop) <= 1, `button ${btn.text} wrapped off the first row: ${JSON.stringify(metrics.btnRects)}`);
    }
  } finally {
    store.set({ pinned: false, activeScopeTime: "today", activeScopeFilter: "p0p1" });
    await browser.close();
  }
});

test("focus mail quick-peek strip, knowledge picker, custom query submission, draft_inline, mail deep-links, and header refresh button", async () => {
  const instance = await loadClient();
  const { store, buildMailUrl, isMailUrl } = instance.__test;

  assert.equal(buildMailUrl("http://127.0.0.1:12345/", 1042), "http://127.0.0.1:12345/?view=mail&mail_id=1042");
  assert.equal(buildMailUrl("http://example.com:12345/", 1042), null);
  assert.equal(isMailUrl("http://127.0.0.1:12345/?view=mail&mail_id=1042"), true);
  assert.equal(isMailUrl("http://127.0.0.1:12345/?view=mail&mail_id=abc"), false);

  const deliveredPrompts = [];
  store.set({
    pinned: true,
    pickerMode: null,
    pickerQuery: "",
    inputActions: {
      captureInsertion() { return { draftRev: 1 }; },
      insertText(text) { deliveredPrompts.push(text); return true; },
    },
  });

  const state = {
    guide_url: null,
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
    notifications: { mail: 3, priority_mail: 1, action: 1, draft: 0, approved_draft: 0 },
    recent_mails: [
      { id: 1042, level: "P0", subject: "Q2 架构评审纪要", sender: "张敏", unread: true, has_attachment: true, api_mid: "2:1tbiAgEDBGqdZssOnwAAmP" },
      { id: 1039, level: "P1", subject: "安全扫描周报", sender: "王磊", unread: false, api_mid: "2:1tbiAgEDBGqdZssOnwAAmQ" },
      { id: 1035, level: "P1", subject: "数据归档计划", sender: "李娜", unread: false, api_mid: "2:1tbiAgEDBGqdZssOnwAAmR" },
    ],
  };

  const { tree, opens } = renderOverlay(instance, state);

  // 1. Header refresh button is always available even in ready state
  const refreshBtn = find(tree, (node) => node.props?.["data-panel-refresh"] === "true");
  assert.ok(refreshBtn, "header refresh button must exist in ready state");

  // 2. Focus mail quick-peek strip shows top 2 emails and '全部 3 封 ▸' button
  const focusStrip = find(tree, (node) => node.props?.["data-focus-mails"] === "true");
  assert.ok(focusStrip, "focus mail quick-peek strip must render when recent_mails is non-empty");
  assert.ok(find(focusStrip, (node) => node.props?.["data-focus-mail-attachment"] === "true"), "attachment icon renders for emails with has_attachment");

  // 1-click analyze on focus mail #1042
  const focusAnalyze = find(focusStrip, (node) => node.props?.["data-focus-mail-analyze"] === "1042");
  assert.ok(focusAnalyze);
  focusAnalyze.props.onClick();
  assert.match(deliveredPrompts.at(-1), /#1042 "Q2 架构评审纪要"/u);

  // 1-click open email #1042 in WebUI
  const focusOpen = find(focusStrip, (node) => node.props?.["data-focus-mail-open"] === "1042");
  assert.ok(focusOpen);
  const mailCalls = captureActionRequests();
  focusOpen.props.onClick();
  await flushPosted();
  assert.deepEqual(mailCalls, [{ action: "open_mail", message_id: "1042" }]);
  assert.deepEqual(opens, []);
  mailCalls.restore();

  // 3. Clicking Card 4 (检索邮件知识库) opens the in-place knowledge picker instead of raw bracket placeholder
  const card4 = find(tree, (node) => node.props?.["data-prompt-card"] === "4");
  assert.ok(card4);
  card4.props.onClick();
  assert.equal(store.pickerMode, "knowledge");

  const { tree: knowledgePickerTree } = renderOverlay(instance, state);
  assert.match(textContent(knowledgePickerTree), /检索邮件知识库与脉络/u);
  const pickerInput = find(knowledgePickerTree, (node) => node.props?.["data-picker-input"] === "true");
  assert.ok(pickerInput, "picker input is always visible regardless of recent_mails count");

  // Typing a custom keyword shows the 1-click custom submit button and Enter key submits it cleanly
  const keyword = "网关限流 $&";
  pickerInput.props.onChange({ target: { value: keyword } });
  assert.equal(store.pickerQuery, keyword);

  const { tree: customQueryTree } = renderOverlay(instance, state);
  const customSubmitBtn = find(customQueryTree, (node) => node.props?.["data-picker-custom-submit"] === "true");
  assert.ok(customSubmitBtn, "custom query submit button must appear when pickerQuery is non-empty");
  assert.ok(textContent(customSubmitBtn).includes(`检索「${keyword}」相关知识与脉络`));
  customSubmitBtn.props.onClick();
  assert.equal(store.pickerMode, null);
  assert.match(deliveredPrompts.at(-1), /zy-mail Skill 的 knowledge-capture 路由/u);
  assert.ok(deliveredPrompts.at(-1).includes(JSON.stringify(keyword)));
  assert.doesNotMatch(deliveredPrompts.at(-1), /knowledge search|knowledge read|【项目/u);

  // 4. Draft picker provides both '仅拟稿' (draft_only) and '对话内' (draft_inline) buttons + WebUI deep-link
  store.set({ pickerMode: "draft", pickerQuery: "" });
  const { tree: draftPickerTree, opens: draftOpens } = renderOverlay(instance, state);
  const inlineDraftBtn = find(draftPickerTree, (node) => node.props?.["data-mail-picker-draft-inline"] === "1042");
  assert.ok(inlineDraftBtn, "draft picker must expose inline draft button");
  inlineDraftBtn.props.onClick();
  assert.match(deliveredPrompts.at(-1), /zy-mail Skill 的 query 路由/u);
  assert.match(deliveredPrompts.at(-1), /只在对话中起草回复正文/u);

  store.set({ pickerMode: "draft", pickerQuery: "" });
  const { tree: draftPickerTree2, opens: draftOpens2 } = renderOverlay(instance, state);
  const pickerOpenBtn = find(draftPickerTree2, (node) => node.props?.["data-mail-picker-open"] === "1039");
  assert.ok(pickerOpenBtn);
  const pickerCalls = captureActionRequests();
  pickerOpenBtn.props.onClick();
  await flushPosted();
  assert.deepEqual(pickerCalls, [{ action: "open_mail", message_id: "1039" }]);
  assert.deepEqual(draftOpens2, []);
  pickerCalls.restore();

  store.set({ pinned: false, pickerMode: null, pickerQuery: "" });
});

test("main-view live search queries backend /api/dsh-mail/email?q=... without stealing input focus", async () => {
  const instance = await loadClient();
  const { store, searchMails } = instance.__test;

  const state = {
    guide_url: null,
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
    notifications: { mail: 2, priority_mail: 1, action: 0, draft: 0, approved_draft: 0 },
    recent_mails: [
      { id: 1042, level: "P0", subject: "Q2 架构评审纪要", sender: "张敏", unread: true },
      { id: 1039, level: "P1", subject: "安全扫描周报", sender: "王磊", unread: false },
      { id: 1035, level: "P1", subject: "数据归档计划", sender: "李娜", unread: false },
    ],
  };

  store.set({ pinned: true, pickerMode: null, pickerQuery: "", searchResults: null, searchExecutedQuery: "", focusExpanded: false, selectedSearchIndex: -1 });
  const { tree } = renderOverlay(instance, state);

  // Search box is directly visible in the main view without entering a sub-mode
  const mainSearchInput = find(tree, (node) => node.props?.["data-picker-input"] === "true");
  assert.ok(mainSearchInput, "search input must be visible in the main view");

  // Clicking '全部 (3)' expands the focus list inline without switching away from the main view
  const moreBtn = find(tree, (node) => node.props?.["data-focus-mails-more"] === "true");
  assert.ok(moreBtn);
  moreBtn.props.onClick();
  assert.equal(store.focusExpanded, true);
  assert.equal(store.pickerMode, null);
  const { tree: expandedTree } = renderOverlay(instance, state);
  assert.ok(find(expandedTree, (node) => node.props?.["data-focus-mail-row"] === "1035"), "3rd focus mail expands inline");
  const focusList = find(expandedTree, (node) => node.props?.["data-focus-mails-list"] === "true");
  assert.ok(focusList, "focus mails list container must exist");
  assert.equal(focusList.props.style?.overflowY, "auto", "focus list container must support vertical scroll");
  assert.ok(focusList.props.style?.maxHeight, "focus list container must cap maxHeight to prevent stretching panel");

  // External WebUI dock is labeled clearly so users know it opens the browser
  assert.match(textContent(tree), /打开 Zy-Mail 原生 App/u);

  // Simulate backend search via GET /api/dsh-mail/email?q=...
  const previousFetch = globalThis.fetch;
  const calledUrls = [];
  globalThis.fetch = async (url) => {
    calledUrls.push(String(url));
    return {
      ok: true,
      status: 200,
      json: async () => ({
        recent_mails: [
          { id: 2088, level: "P1", subject: "2026年同业案例评选通知", sender: "臧俊微", unread: true, api_mid: "2:1tbiAgED" },
        ],
      }),
    };
  };

  try {
    mainSearchInput.props.onChange({ target: { value: "同业案例" } });
    assert.equal(store.pickerQuery, "同业案例");

    const results = await searchMails("同业案例");
    assert.equal(calledUrls[0], `/api/dsh-mail/email?q=${encodeURIComponent("同业案例")}`);
    assert.equal(results.length, 1);
    assert.equal(results[0].id, 2088);

    const { tree: searchedTree } = renderOverlay(instance, state);
    const matchedRow = find(searchedTree, (node) => node.props?.["data-focus-mail-row"] === "2088");
    assert.ok(matchedRow, "backend search result #2088 must render in the main view");
    assert.match(textContent(matchedRow), /2026年同业案例评选通知/u);

    // ArrowDown in search input highlights row 0
    const searchedInput = find(searchedTree, (node) => node.props?.["data-picker-input"] === "true");
    searchedInput.props.onKeyDown({ key: "ArrowDown", preventDefault() { }, stopPropagation() { } });
    assert.equal(store.selectedSearchIndex, 0);

    // Focus mail row uses semantic button with title attribute
    const selectBtn = find(searchedTree, (node) => node.props?.["data-focus-mail-select"] === "2088");
    assert.ok(selectBtn, "focus mail title area must be a semantic button");
    assert.equal(selectBtn.type, "button");
    assert.match(selectBtn.props.title, /臧俊微: 2026年同业案例评选通知/u);

    // Non-OK search response clears stale searchResults instead of associating old results with new query
    globalThis.fetch = async () => ({ ok: false, status: 502, json: async () => ({}) });
    store.set({ pickerQuery: "失败查询" });
    await searchMails("失败查询");
    assert.equal(store.searchResults, null);
    assert.equal(store.searchExecutedQuery, "");
  } finally {
    globalThis.fetch = previousFetch;
    store.set({ pinned: false, pickerMode: null, pickerQuery: "", searchResults: null, searchExecutedQuery: "", focusExpanded: false, selectedSearchIndex: -1 });
  }
});

test("pinned panel sets overlay pointerEvents to none, focuses host composer, and header buttons provide interactive feedback", async () => {
  const instance = await loadClient();
  const { store, isEditableElement } = instance.__test;

  assert.equal(isEditableElement({ tagName: "TEXTAREA" }), true);
  assert.equal(isEditableElement({ tagName: "DIV", isContentEditable: true }), true);
  assert.equal(isEditableElement({ tagName: "DIV", getAttribute: (k) => (k === "role" ? "textbox" : null) }), true);
  assert.equal(isEditableElement({ tagName: "BUTTON" }), false);

  let composerFocused = false;
  const fakeComposerEditor = {
    focus() { composerFocused = true; },
  };
  store.set({
    pinned: false,
    anchorEl: {
      parentElement: {
        querySelector(sel) {
          return sel.includes("contenteditable") ? fakeComposerEditor : null;
        },
      },
    },
  });

  const state = {
    guide_url: null,
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
    notifications: { mail: 1, priority_mail: 1, action: 0, draft: 0, approved_draft: 0 },
  };

  const { tree: unpinnedTree } = renderOverlay(instance, state);
  assert.equal(unpinnedTree.props.style.pointerEvents, "auto");
  const unpinnedPanel = find(unpinnedTree, (node) => node.props?.id === "dsh-mail-panel");
  assert.equal(unpinnedPanel.props["aria-modal"], "true");

  const pinBtn = find(unpinnedTree, (node) => node.props?.["data-panel-pin"] === "true");
  const refreshBtn = find(unpinnedTree, (node) => node.props?.["data-panel-refresh"] === "true");
  const closeBtn = find(unpinnedTree, (node) => node.props?.["data-panel-close"] === "true");
  assert.ok(pinBtn);
  assert.ok(refreshBtn);
  assert.ok(closeBtn);
  assert.equal(pinBtn.props["data-pinned"], "false");
  assert.equal(pinBtn.props["aria-pressed"], false);

  // Clicking Pin toggles pinned=true, blurs the pin button, and focuses the host composer
  let pinBlurred = false;
  pinBtn.props.onClick({ currentTarget: { blur() { pinBlurred = true; } } });
  assert.equal(store.pinned, true);
  assert.equal(pinBlurred, true);
  assert.equal(composerFocused, true);

  // When pinned, the full-viewport overlay must have pointerEvents: "none" so it never blocks typing in the composer
  const { tree: pinnedTree } = renderOverlay(instance, state);
  assert.equal(pinnedTree.props.style.pointerEvents, "none");
  const pinnedPanel = find(pinnedTree, (node) => node.props?.id === "dsh-mail-panel");
  assert.equal(pinnedPanel.props.style.pointerEvents, "auto");
  assert.equal(pinnedPanel.props["aria-modal"], "false");
  const pinnedBtn = find(pinnedTree, (node) => node.props?.["data-panel-pin"] === "true");
  assert.equal(pinnedBtn.props["data-pinned"], "true");
  assert.equal(pinnedBtn.props["aria-pressed"], true);

  store.set({ pinned: false, anchorEl: null });
});

test("panel displays mail arrival time, pending action badge, observed_at sync timestamp, and routes mail pill to inbox view", async () => {
  const instance = await loadClient();
  const { store, fetchState } = instance.__test;

  const state = {
    observed_at: "2026-11-10T12:34:56.000Z",
    guide_url: null,
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
    notifications: { mail: 6, priority_mail: 2, action: 3, draft: 0, approved_draft: 0 },
    recent_mails: [
      { id: 1042, level: "P0", subject: "Q2 架构评审纪要", sender: "张敏", unread: true, has_attachment: true, pending_actions: 2, date: "2026-11-10T09:15:00+08:00" },
    ],
  };

  const { tree, opens } = renderOverlay(instance, state);

  // Refresh button carries formatted observed_at sync time in title
  const refreshBtn = find(tree, (node) => node.props?.["data-panel-refresh"] === "true");
  assert.ok(refreshBtn);
  assert.match(refreshBtn.props.title, /\d{2}:\d{2}:\d{2}/u);

  // Focus mail row renders pending actions badge and arrival time badge
  const actionsBadge = find(tree, (node) => node.props?.["data-focus-mail-actions"] === "2");
  const timeBadge = find(tree, (node) => node.props?.["data-focus-mail-time"] === "true");
  assert.ok(actionsBadge, "pending actions count badge renders on focus mail row");
  assert.ok(timeBadge, "mail arrival time renders on focus mail row");

  // Clicking unread 'mail' overview pill opens ?view=mail, while 'priority_mail' opens ?view=today
  const mailPill = find(tree, (node) => node.props?.["data-overview-pill"] === "mail");
  const priorityPill = find(tree, (node) => node.props?.["data-overview-pill"] === "priority_mail");
  assert.ok(mailPill);
  assert.ok(priorityPill);
  const overviewCalls = captureActionRequests();
  mailPill.props.onClick();
  await flushPosted();
  priorityPill.props.onClick();
  await flushPosted();
  assert.deepEqual(overviewCalls, [
    { action: "open_view", view: "mail" },
    { action: "open_view", view: "today" },
  ]);
  assert.deepEqual(opens, []);
  overviewCalls.restore();

  // Priority mail increase triggers hasNewArrival even if total unread mail count stays unchanged
  const prevFetch = globalThis.fetch;
  try {
    store.set({ lastMailCount: 5, lastPriorityCount: 1, hasNewArrival: false });
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ...state,
        notifications: { mail: 5, priority_mail: 2, action: 3, draft: 0, approved_draft: 0 },
      }),
    });
    await fetchState({ fresh: false });
    assert.equal(store.hasNewArrival, true, "priority_mail increase triggers hasNewArrival");
  } finally {
    globalThis.fetch = prevFetch;
    store.set({ hasNewArrival: false, lastMailCount: null, lastPriorityCount: null });
  }

  // Multi-token search in pickerQuery matches across #id, level, sender, and subject
  store.set({ pickerQuery: "#1042 P0 张敏" });
  const { tree: tokenTree } = renderOverlay(instance, state);
  assert.ok(find(tokenTree, (node) => node.props?.["data-focus-mail-row"] === "1042"), "multi-token query matches #id + level + sender");
  store.set({ pickerQuery: "" });
});

test("dark and light theme text/surface contrast tokens and soft styling are applied", async () => {
  const instance = await loadClient();
  const { detectIsDarkTheme, MailOverlay, MailFloat, store } = instance.__test;

  assert.equal(typeof detectIsDarkTheme, "function", "detectIsDarkTheme helper must be exported");

  // 1. In default server/test environment, fallback defaults to dark
  assert.equal(detectIsDarkTheme(), true);

  // 2. Both overlay panel and floating capsule carry data-dsh-theme attribute
  const state = {
    webui: { state: "running", url: "http://127.0.0.1:12345" },
    runtime: { state: "ready" },
    session: { state: "ready" },
    configuration: { state: "ready" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
    notifications: { mail: 3, priority_mail: 2, action: 1, approved_draft: 1 },
    recent_mails: [
      { id: 201, level: "P0", sender: "领导", subject: "重要议题", unread: true, pending_actions: 1, date: "2026-11-10T12:00:00.000Z" },
    ],
  };
  const { tree: overlayTree } = renderOverlay(instance, state);
  const panel = find(overlayTree, (node) => node.props?.id === "dsh-mail-panel");
  assert.ok(panel, "panel must exist");
  assert.equal(panel.props["data-dsh-theme"], "dark");

  const { tree: floatTree } = renderEntry(instance, state);
  assert.equal(floatTree.props["data-dsh-theme"], "dark");

  // 3. Inspect the injected stylesheet for dark and light theme token definitions
  let injectedCss = "";
  const mockDoc = {
    head: {
      appendChild(node) {
        if (node.textContent) injectedCss += node.textContent;
      },
    },
    createElement() { return {}; },
  };
  const prevDoc = globalThis.document;
  try {
    globalThis.document = mockDoc;
    let effectCb = null;
    instance.apply({
      effect(fn) { effectCb = fn; fn(); },
      slots: { inject() { } },
      locale: null,
    });
  } finally {
    globalThis.document = prevDoc;
  }

  // Apple Neutral Smoked Dark mode token assertions
  assert.match(injectedCss, /--dsh-text-primary:\s*#F5F5F7/u, "dark primary text uses soft Apple Titanium White #F5F5F7");
  assert.match(injectedCss, /--dsh-text-secondary:\s*rgba\(235,\s*235,\s*245,\s*0\.72\)/u, "dark secondary text uses Apple vibrant secondary gray");
  assert.match(injectedCss, /--dsh-text-tertiary:\s*rgba\(235,\s*235,\s*245,\s*0\.56\)/u, "dark tertiary text uses readable Apple tertiary gray");
  assert.match(injectedCss, /--dsh-text-error:\s*#FF7A70/u, "dark error/P0 text uses soft coral Apple red");
  assert.match(injectedCss, /--dsh-text-brand:\s*#64AEFF/u, "dark brand text uses soft Apple dark blue");
  assert.match(injectedCss, /--dsh-btn-primary-bg:\s*#0A6CD8/u, "dark primary button uses accessible Apple blue");

  // Apple Snow Mica Light mode token assertions
  assert.match(injectedCss, /--dsh-text-primary:\s*#1D1D1F/u, "light primary text uses soft Apple Obsidian #1D1D1F");
  assert.match(injectedCss, /--dsh-text-secondary:\s*rgba\(29,\s*29,\s*31,\s*0\.72\)/u, "light secondary text uses Apple light secondary label");
  assert.match(injectedCss, /--dsh-text-tertiary:\s*#6E6E73/u, "light tertiary text uses Apple #6E6E73");
  assert.match(injectedCss, /--dsh-text-error:\s*#C91810/u, "light error/P0 text uses deep Apple red");
  assert.match(injectedCss, /--dsh-text-brand:\s*#0066CC/u, "light brand text uses Apple accessible blue #0066CC");
  assert.match(injectedCss, /--dsh-btn-primary-bg:\s*#0066CC/u, "light primary button uses Apple #0066CC");

  // Apple native UI & motion/surface tokens
  assert.match(injectedCss, /--dsh-bg-segmented/u, "Apple segmented control track token is defined");
  assert.match(injectedCss, /--dsh-bg-segmented-active:\s*#FFFFFF/u, "light segmented active thumb uses crisp white");
  assert.match(injectedCss, /--dsh-bg-input/u, "recessed search input token is defined");
  assert.match(injectedCss, /--dsh-focus-ring/u, "Apple focus ring token is defined");
  assert.match(injectedCss, /--dsh-badge-error-bg/u, "badge error background token is defined");
  assert.match(injectedCss, /--dsh-badge-brand-bg/u, "badge brand background token is defined");
  assert.match(injectedCss, /--dsh-bg-kbd/u, "kbd background token is defined");
  assert.match(injectedCss, /prefers-reduced-motion:\s*reduce/u, "reduced motion accessibility rule is defined");

  // 4. Verify P0 badge and action buttons on focus mail row utilize the semantic tokens
  const p0Span = find(overlayTree, (node) => node.props?.style?.color === "var(--dsh-text-error, var(--dsw-alias-state-error-primary))");
  assert.ok(p0Span, "P0 level badge uses semantic text error variable with fallback");

  const analyzeBtn = find(overlayTree, (node) => node.props?.["data-focus-mail-analyze"] === "201");
  assert.ok(analyzeBtn, "analyze button exists");
  assert.equal(analyzeBtn.props.style.color, "var(--dsh-text-brand, var(--dsw-alias-brand-primary))");

  // Resolve the actual stylesheet in Chromium: primary action text must stay
  // readable against its background in both supported themes.
  const relayButton = find(overlayTree, (node) => node.type === "button" && textContent(node).includes("查看草稿"));
  assert.ok(relayButton, "the Drafts button must be visible");
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent('<div id="dsh-mail-panel"><button>Action</button></div>');
    await page.addStyleTag({ content: injectedCss });
    for (const theme of ["dark", "light"]) {
      const ratio = await page.evaluate(({ theme, style }) => {
        const panel = document.querySelector("#dsh-mail-panel");
        panel.dataset.dshTheme = theme;
        const button = panel.querySelector("button");
        button.style.color = style.color;
        button.style.background = style.background;
        const computed = getComputedStyle(button);
        const luminance = (color) => {
          const channels = color.match(/\d+(?:\.\d+)?/g).slice(0, 3).map((value) => Number(value) / 255)
            .map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
          return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
        };
        const values = [luminance(computed.color), luminance(computed.backgroundColor)].sort((a, b) => b - a);
        return (values[0] + 0.05) / (values[1] + 0.05);
      }, { theme, style: relayButton.props.style });
      assert.ok(ratio >= 4.5, `${theme} primary button contrast ${ratio.toFixed(2)} must be at least 4.5`);
    }
  } finally {
    store.set({ pinned: false, activeScopeTime: "today", activeScopeFilter: "p0p1" });
    await browser.close();
  }
});

test("detects new important mail arrival by ID even when total unread/priority count stays unchanged", async () => {
  const instance = await loadClient();
  const { store, fetchState } = instance.__test;
  const prevFetch = globalThis.fetch;

  const baseState = {
    guide_url: null,
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
  };

  try {
    store.set({
      lastMailCount: 2,
      lastPriorityCount: 1,
      lastSeenMailIds: ["1001", "1002"],
      newArrivalMailIds: [],
      hasNewArrival: false,
      hasNewPriorityArrival: false,
    });

    // User read #1001 while a new P0 #1099 arrived -> counts stay mail=2, priority_mail=1
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ...baseState,
        notifications: { mail: 2, priority_mail: 1, action: 0, draft: 0, approved_draft: 0 },
        recent_mails: [
          { id: 1099, level: "P0", subject: "线上核心交易告警", sender: "监控中心", unread: true },
          { id: 1002, level: "P2", subject: "常规周报", sender: "李雷", unread: true },
        ],
      }),
    });

    await fetchState({ fresh: false });
    assert.equal(store.hasNewArrival, true, "new unread mail ID triggers hasNewArrival even when counts are unchanged");
    assert.equal(store.hasNewPriorityArrival, true, "new P0 mail ID triggers hasNewPriorityArrival");
    assert.deepEqual(store.newArrivalMailIds, ["1099"]);

    const { tree: floatTree } = renderEntry(instance, store.data);
    assert.equal(floatTree.props["data-new-arrival"], "true");
    assert.equal(floatTree.props["data-new-priority"], "true");

    const { tree: overlayTree } = renderOverlay(instance, store.data);
    const newRow = find(overlayTree, (node) => node.props?.["data-focus-mail-row"] === "1099");
    assert.ok(newRow);
    assert.equal(newRow.props["data-new-arrival-row"], "true");
  } finally {
    globalThis.fetch = prevFetch;
    store.set({
      lastMailCount: null,
      lastPriorityCount: null,
      lastSeenMailIds: null,
      newArrivalMailIds: [],
      hasNewArrival: false,
      hasNewPriorityArrival: false,
    });
  }
});

test("temporary empty recent-mail results do not turn existing mail into a new arrival", async () => {
  const instance = await loadClient();
  const { store, fetchState } = instance.__test;
  const previousFetch = globalThis.fetch;
  let poll = 0;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({
    notifications: { mail: 2, priority_mail: 1 },
    recent_mails: poll++ === 0 ? [] : [
      { id: 1001, unread: true, level: "P0" },
      { id: 1002, unread: true, level: "P2" },
    ],
  }) });
  store.set({ lastMailCount: 2, lastPriorityCount: 1, lastSeenMailIds: ["1001", "1002"],
    newArrivalMailIds: [], hasNewArrival: false, hasNewPriorityArrival: false });
  try {
    await fetchState();
    await fetchState();
    assert.equal(store.hasNewArrival, false);
    assert.equal(store.hasNewPriorityArrival, false);
  } finally {
    globalThis.fetch = previousFetch;
    store.set({ lastMailCount: null, lastPriorityCount: null, lastSeenMailIds: null,
      newArrivalMailIds: [], hasNewArrival: false, hasNewPriorityArrival: false });
  }
});

test("an open panel updates its observed sync time on an otherwise unchanged poll", async () => {
  const instance = await loadClient();
  const { store, fetchState } = instance.__test;
  const previousFetch = globalThis.fetch;
  let tick = 0;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({
    notifications: { mail: 0, priority_mail: 0 }, recent_mails: [],
    observed_at: `2026-11-11T00:00:0${++tick}.000Z`,
  }) });
  store.set({ open: true, status: "loading", lastDataSignature: null });
  try {
    await fetchState();
    await fetchState();
    assert.equal(store.data.observed_at, "2026-11-11T00:00:02.000Z");
  } finally {
    globalThis.fetch = previousFetch;
    store.set({ open: false, lastDataSignature: null });
  }
});

test("UI performance safeguards: zero-redraw poll dedupe, shallow store skip, cached theme lookup, and internal scroll isolation", async () => {
  const instance = await loadClient();
  const { store, fetchState, detectIsDarkTheme, invalidateThemeCache, MailOverlay } = instance.__test;
  const prevFetch = globalThis.fetch;
  const prevDoc = globalThis.document;
  const prevGetComputedStyle = globalThis.window?.getComputedStyle;
  const prevAddEventListener = globalThis.window?.addEventListener;
  const prevRemoveEventListener = globalThis.window?.removeEventListener;
  const prevRAF = globalThis.window?.requestAnimationFrame;

  let notifications = 0;
  const unsubscribe = store.subscribe(() => {
    notifications += 1;
  });
  effectCleanups = [];

  try {
    // 1. store.set shallow-equality skip avoids useless broadcasts; {} still notifies
    store.set({ pickerQuery: "budget", selectedSearchIndex: 0 });
    const afterFirstPatch = notifications;
    assert.equal(afterFirstPatch, 1);
    store.set({ pickerQuery: "budget", selectedSearchIndex: 0 });
    assert.equal(notifications, afterFirstPatch, "identical patch must skip broadcasting listeners");
    store.set({});
    assert.equal(notifications, afterFirstPatch + 1, "empty {} patch still triggers explicit locale/theme refresh");

    // 2. Background fetchState deduplicates identical payloads (ignoring volatile observed_at)
    let pollStep = 0;
    globalThis.fetch = async () => {
      pollStep += 1;
      const payload = {
        guide_url: null,
        runtime: { state: "ready" },
        configuration: { state: "ready" },
        session: { state: "ready" },
        webui: { state: "running", url: "http://127.0.0.1:12345/" },
        next_action: { code: "OPEN", command: null, absolute_command: null },
        notifications: { mail: pollStep < 3 ? 2 : 3, priority_mail: 1, action: 0, draft: 0, approved_draft: 0 },
        recent_mails: [{ id: 501, level: "P0", subject: "预算审批", sender: "财务", unread: true }],
        observed_at: `2026-11-11T00:00:0${pollStep}.000Z`,
      };
      return { ok: true, status: 200, json: async () => payload };
    };

    store.set({ open: false });
    notifications = 0;
    await fetchState({ fresh: false });
    assert.equal(notifications, 1, "initial poll populates store");
    await fetchState({ fresh: false });
    assert.equal(notifications, 1, "unchanged background poll (differing only in observed_at) triggers zero redraws");
    await fetchState({ fresh: false });
    assert.equal(notifications, 2, "changed mail count triggers redraw");

    // 3. Theme detection caches getComputedStyle calls within TTL and reacts immediately to DOM attribute change
    invalidateThemeCache();
    let computedCalls = 0;
    let mockAttrTheme = "";
    globalThis.document = {
      hidden: false,
      activeElement: null,
      documentElement: {
        className: "",
        classList: { contains: () => false },
        getAttribute: (name) => (name === "data-theme" ? mockAttrTheme : null),
      },
      body: null,
      addEventListener() { },
      removeEventListener() { },
    };
    globalThis.window.getComputedStyle = () => {
      computedCalls += 1;
      return { getPropertyValue: () => "#ffffff" };
    };

    assert.equal(detectIsDarkTheme(), false);
    assert.equal(detectIsDarkTheme(), false);
    assert.equal(detectIsDarkTheme(), false);
    assert.equal(computedCalls, 1, "repeated renders hit TTL cache instead of re-reading computed style");

    invalidateThemeCache();
    assert.equal(detectIsDarkTheme(), false);
    assert.equal(computedCalls, 2, "invalidateThemeCache forces fresh lookup");

    mockAttrTheme = "dark";
    assert.equal(detectIsDarkTheme(), true, "explicit DOM attribute change bypasses TTL immediately");
    assert.equal(computedCalls, 2, "explicit attribute fast-path avoids getComputedStyle");

    // 4. Scroll events inside #dsh-mail-panel never re-measure anchorRect
    let rectCalls = 0;
    const listeners = {};
    globalThis.document = {
      hidden: false,
      activeElement: null,
      querySelector() {
        return {
          getBoundingClientRect() {
            rectCalls += 1;
            return { left: 24, top: 720, width: 120, height: 32 };
          },
          parentElement: null,
        };
      },
      addEventListener() { },
      removeEventListener() { },
    };
    globalThis.window.addEventListener = (name, fn) => { listeners[name] = fn; };
    globalThis.window.removeEventListener = (name) => { delete listeners[name]; };
    globalThis.window.requestAnimationFrame = (cb) => { cb(); return 1; };

    store.set({ open: true, busy: false, status: "ready", anchorEl: null, anchorRect: null });
    effectCleanups = [];
    const tree = MailOverlay();
    try {
      const panel = find(tree, (n) => n.props?.id === "dsh-mail-panel");
      const innerListNode = { nodeType: 1 };
      panel.props.ref.current = { contains: (target) => target === innerListNode };

      const callsAfterMount = rectCalls;
      listeners.scroll({ type: "scroll", target: innerListNode });
      assert.equal(rectCalls, callsAfterMount, "scrolling inside the panel list must not trigger anchor re-measurement");
      listeners.scroll({ type: "scroll", target: { nodeType: 1 } });
      assert.equal(rectCalls, callsAfterMount + 1, "outer host viewport scroll re-measures anchor position");
    } finally {
      for (const cleanup of effectCleanups.splice(0)) cleanup();
    }
  } finally {
    for (const cleanup of effectCleanups.splice(0)) cleanup();
    unsubscribe();
    globalThis.fetch = prevFetch;
    globalThis.document = prevDoc;
    if (globalThis.window) {
      globalThis.window.getComputedStyle = prevGetComputedStyle;
      globalThis.window.addEventListener = prevAddEventListener;
      globalThis.window.removeEventListener = prevRemoveEventListener;
      globalThis.window.requestAnimationFrame = prevRAF;
    }
    invalidateThemeCache();
    store.set({
      open: false,
      pickerQuery: "",
      selectedSearchIndex: -1,
      anchorRect: null,
      lastDataSignature: null,
      lastMailCount: null,
      lastPriorityCount: null,
      lastSeenMailIds: null,
      newArrivalMailIds: [],
      hasNewArrival: false,
      hasNewPriorityArrival: false,
    });
  }
});

test("cross-platform hardening: Windows/Linux shortcut hints, fallback fonts, reduced transparency, scrollbars, and tight viewports", async () => {
  const instance = await loadClient();
  const { store, localizeShortcut, hoverTooltipText, measureAnchorRect } = instance.__test;
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  const appliedCleanups = [];

  const setMockNavigator = (value) => {
    Object.defineProperty(globalThis, "navigator", { value, configurable: true });
  };

  try {
    // 1. Platform-aware shortcut text keeps macOS ⌘ by default and translates to Ctrl+ on Windows/Linux
    setMockNavigator({ platform: "MacIntel", userAgentData: { platform: "macOS" } });
    assert.equal(localizeShortcut("⌘+点击打开原生 App"), "⌘+点击打开原生 App");
    assert.equal(localizeShortcut("已生成指令，请按 ⌘C 复制："), "已生成指令，请按 ⌘C 复制：");

    setMockNavigator({ platform: "Win32", userAgentData: { platform: "Windows" } });
    assert.equal(localizeShortcut("⌘+点击打开原生 App"), "Ctrl+点击打开原生 App");
    assert.equal(localizeShortcut("⌘+Click to open native app"), "Ctrl+Click to open native app");
    assert.equal(localizeShortcut("已生成指令，请按 ⌘C 复制："), "已生成指令，请按 Ctrl+C 复制：");
    assert.equal(localizeShortcut("Command generated. Please press ⌘C to copy:"), "Command generated. Please press Ctrl+C to copy:");

    const baseState = {
      busy: false,
      error: null,
      status: "ready",
      pinned: false,
      pickerQuery: "",
      promptFallbackText: "draft prompt",
      data: {
        runtime: { state: "ready" },
        configuration: { state: "ready" },
        session: { state: "ready" },
        webui: { state: "running", url: "http://127.0.0.1:12345/" },
        next_action: { code: "OPEN", command: null, absolute_command: null },
        notifications: { mail: 2, priority_mail: 1, action: 0, draft: 0, approved_draft: 0 },
        recent_mails: [],
      },
    };
    assert.match(hoverTooltipText(baseState), /Ctrl\+点击打开原生 App/u, "capsule tooltip shows Ctrl+Click on Windows");

    const { tree: winFloat } = renderEntry(instance, baseState.data);
    const extBtn = find(winFloat, (n) => n.props?.["data-dsh-mail-external"] === "true");
    assert.ok(extBtn && /Ctrl\+点击打开原生 App/u.test(extBtn.props.title), "external button title localizes to Ctrl+ on Windows");

    globalThis.window = {
      innerWidth: 1280,
      innerHeight: 800,
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
    };
    globalThis.document = {
      hidden: false,
      activeElement: null,
      addEventListener() {},
      removeEventListener() {},
    };
    setMockNavigator({ platform: "Win32", userAgentData: { platform: "Windows" } });
    store.set({ ...baseState, open: true });
    effectCleanups = [];
    const winOverlay = instance.__test.MailOverlay();
    for (const cleanup of effectCleanups.splice(0)) cleanup();
    assert.match(
      textContent(winOverlay),
      /Ctrl\+C/u,
      "manual copy instruction shows Ctrl+C on Windows",
    );

    setMockNavigator({ platform: "Linux x86_64", userAgent: "Mozilla/5.0 (X11; Linux x86_64)" });
    assert.equal(localizeShortcut("⌘+Click to open native app"), "Ctrl+Click to open native app");

    // 2. Anchor clamping prevents header overflow on tight Windows/Linux split viewports
    globalThis.window = {
      innerWidth: 420,
      innerHeight: 340,
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    };
    const tightAnchor = {
      getBoundingClientRect: () => ({ left: 16, top: 290, width: 120, height: 32 }),
    };
    const tightRect = measureAnchorRect(tightAnchor);
    assert.equal(tightRect.bottom, 58);
    assert.equal(tightRect.maxHeight, 270);
    assert.ok(tightRect.bottom + tightRect.maxHeight <= 340 - 12, "tight split viewport never clips top header");
    globalThis.window.innerHeight = 260;
    const shorterRect = measureAnchorRect({
      getBoundingClientRect: () => ({ left: 16, top: 210, width: 120, height: 32 }),
    });
    assert.ok(shorterRect.bottom + shorterRect.maxHeight <= 260 - 12,
      "the panel also fits when less than 220px is available above the composer");
    store.set({ ...baseState, open: true, anchorRect: shorterRect });
    effectCleanups = [];
    const shortOverlay = instance.__test.MailOverlay();
    for (const cleanup of effectCleanups.splice(0)) cleanup();
    const shortPanel = find(shortOverlay, (node) => node.props?.id === "dsh-mail-panel");
    assert.ok(shortPanel);
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 420, height: 260 } });
      await page.setContent('<div id="overlay"><section id="panel"><div style="height:1000px"></div></section></div>');
      const bounds = await page.evaluate(({ overlayStyle, panelStyle }) => {
        Object.assign(document.querySelector("#overlay").style, overlayStyle);
        const panel = document.querySelector("#panel");
        Object.assign(panel.style, panelStyle);
        const { top, right, bottom, left } = panel.getBoundingClientRect();
        return { top, right, bottom, left };
      }, { overlayStyle: shortOverlay.props.style, panelStyle: shortPanel.props.style });
      assert.ok(bounds.top >= 11 && bounds.bottom <= 260, `panel exceeds viewport vertically: ${JSON.stringify(bounds)}`);
      assert.ok(bounds.left >= 0 && bounds.right <= 420, `panel exceeds viewport horizontally: ${JSON.stringify(bounds)}`);
    } finally {
      await browser.close();
    }

    // 3. Injected stylesheet includes Windows/Linux fonts, scrollbar-color, reduced-transparency, no-blur fallbacks, and no 0.5px subpixel shadow spreads
    let injectedCss = "";
    globalThis.document = {
      hidden: false,
      head: {
        appendChild(node) {
          if (node.textContent) injectedCss += node.textContent;
        },
      },
      createElement() { return { remove() {} }; },
    };
    instance.apply({
      effect(fn) {
        const res = fn();
        if (typeof res === "function") appliedCleanups.push(res);
      },
      slots: { inject() {} },
      locale: null,
    });

    assert.match(injectedCss, /"Segoe UI"/u, "Windows UI font fallback present");
    assert.match(injectedCss, /"Microsoft YaHei UI"/u, "Windows CJK font fallback present");
    assert.match(injectedCss, /"Noto Sans CJK SC"/u, "Linux CJK font fallback present");
    assert.match(injectedCss, /scrollbar-color:/u, "standard scrollbar-color fallback for Firefox/Linux WebViews");
    assert.match(injectedCss, /@media\s*\(prefers-reduced-transparency:\s*reduce\)/u, "reduced transparency accessibility fallback present");
    assert.match(injectedCss, /@supports\s+not\s+\(\(backdrop-filter:/u, "non-backdrop-filter solid fallback present");
    assert.match(injectedCss, /--dsh-bg-panel-solid:/u, "opaque panel surface token defined");
    assert.doesNotMatch(injectedCss, /\b0\.5px\b/u, "no 0.5px subpixel shadow spreads remain");

    store.set({
      ...baseState,
      open: true,
      promptFallbackText: null,
      data: {
        ...baseState.data,
        recent_mails: [{ id: 101, level: "P1", subject: "Test", sender: "Sender", unread: true, received_at: "2026-11-11T00:00:00Z" }],
      },
    });
    effectCleanups = [];
    const fallbackOverlay = instance.__test.MailOverlay();
    for (const cleanup of effectCleanups.splice(0)) cleanup();
    const monoKbd = find(fallbackOverlay, (n) => typeof n.props?.style?.fontFamily === "string" && n.props.style.fontFamily.includes("Consolas"));
    assert.ok(monoKbd, "monospace UI elements include Consolas / Liberation Mono fallback");
  } finally {
    for (const cleanup of appliedCleanups.splice(0)) cleanup();
    for (const cleanup of effectCleanups.splice(0)) cleanup();
    if (prevNavDesc) Object.defineProperty(globalThis, "navigator", prevNavDesc);
    else Reflect.deleteProperty(globalThis, "navigator");
    globalThis.window = prevWindow;
    globalThis.document = prevDoc;
    store.set({ open: false, promptFallbackText: null, pickerQuery: "", anchorRect: null });
  }
});

test("panel eliminates outer vertical scrollbar and keeps header title + overview pills on a single row", async () => {
  const instance = await loadClient();
  const { store } = instance.__test;

  const state = {
    guide_url: null,
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
    notifications: { mail: 1, priority_mail: 4, action: 1, draft: 0, approved_draft: 0 },
    recent_mails: Array.from({ length: 8 }, (_, idx) => ({
      id: 1000 + idx,
      level: idx < 4 ? "P0" : "P1",
      sender: `发件人${idx + 1}`,
      subject: `测试焦点邮件标题 ${idx + 1}：关于系统稳定性与性能优化的专项纪要`,
      unread: idx === 0,
      has_attachment: idx % 2 === 0,
      date: "2026-11-10T16:19:00+08:00",
    })),
  };

  const serializeDomTree = (node) => {
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (!node || typeof node !== "object") return null;
    const tag = typeof node.type === "string" ? node.type : "div";
    const attrs = {};
    for (const [k, v] of Object.entries(node.props ?? {})) {
      if (k === "style" || k === "children" || typeof v === "function" || v === undefined || v === null) continue;
      attrs[k] = String(v);
    }
    return {
      tag,
      attrs,
      style: node.props?.style ?? {},
      children: (node.children ?? []).map(serializeDomTree).filter((c) => c !== null),
    };
  };

  store.set({ pinned: false, focusExpanded: false, pickerMode: null, pickerQuery: "" });
  const { tree: defaultTree } = renderOverlay(instance, state);
  const defaultPanel = find(defaultTree, (n) => n.props?.id === "dsh-mail-panel");
  assert.equal(defaultPanel.props.style.overflowY, "hidden");
  assert.equal(defaultPanel.props.style.outline, "none");
  assert.equal(defaultPanel.props.tabIndex, -1);
  assert.equal(defaultPanel.props.style.display, "flex");
  assert.equal(defaultPanel.props.style.flexDirection, "column");

  // Single-line diagnostic banner truncation with full tooltip
  const { tree: staleTree } = renderOverlay(instance, {
    ...state,
    session: { state: "stale" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
  });
  const staleBanner = find(staleTree, (n) => n.props?.["data-diagnostic-banner"] === "session_stale");
  assert.ok(staleBanner);
  const staleTextSpan = find(staleBanner, (n) => n.type === "span" && n.props?.style?.textOverflow === "ellipsis");
  assert.ok(staleTextSpan, "diagnostic banner text must truncate on a single line with ellipsis");
  assert.equal(staleTextSpan.props.style.whiteSpace, "nowrap");
  assert.match(staleTextSpan.props.title, /远端会话已过期/u);

  // Shift+Enter drafts reply on selected focus mail row
  const deliveredPrompts = [];
  store.set({
    pinned: true,
    selectedSearchIndex: 0,
    inputActions: {
      captureInsertion() { return { draftRev: 1 }; },
      insertText(text) { deliveredPrompts.push(text); return true; },
    },
  });
  const { tree: selectedTree } = renderOverlay(instance, state);
  const selectedRow = find(selectedTree, (n) => n.props?.["data-focus-mail-row"] === "1000");
  assert.equal(selectedRow.props["data-focus-mail-selected"], "true");
  const searchInput = find(selectedTree, (n) => n.props?.["data-picker-input"] === "true");
  searchInput.props.onKeyDown({ key: "Enter", shiftKey: true, preventDefault() {}, stopPropagation() {} });
  assert.match(deliveredPrompts.at(-1), /原生 App 审批预览/u);

  store.set({ pinned: true, focusExpanded: true, pickerMode: null, pickerQuery: "", selectedSearchIndex: -1 });
  const { tree: expandedTree } = renderOverlay(instance, state);
  const expandedPanel = find(expandedTree, (n) => n.props?.id === "dsh-mail-panel");

  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch();
  try {
    for (const viewport of [{ width: 1280, height: 800 }, { width: 1280, height: 720 }]) {
      const page = await browser.newPage({ viewport });
      await page.setContent(`
        <style>
          #dsh-mail-panel {
            font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "PingFang SC", "Hiragino Sans GB", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans CJK SC", "Helvetica Neue", system-ui, sans-serif;
          }
          #dsh-mail-panel button, #dsh-mail-panel input { font-family: inherit; }
        </style>
        <div id="mount"></div>
      `);

      for (const [label, spec, maxHeight] of [
        ["default", serializeDomTree(defaultPanel), viewport.height - 96],
        ["expanded", serializeDomTree(expandedPanel), viewport.height - 96],
      ]) {
        const metrics = await page.evaluate(({ spec, maxHeight }) => {
          const mount = document.querySelector("#mount");
          mount.innerHTML = "";
          const build = (node) => {
            if (typeof node === "string") return document.createTextNode(node);
            const el = document.createElement(node.tag);
            for (const [k, v] of Object.entries(node.attrs)) el.setAttribute(k, v);
            Object.assign(el.style, node.style);
            for (const child of node.children) el.appendChild(build(child));
            return el;
          };
          const panelEl = build(spec);
          panelEl.style.maxHeight = `${maxHeight}px`;
          mount.appendChild(panelEl);
          const titleEl = panelEl.querySelector("#dsh-mail-title");
          const pillEls = [...panelEl.querySelectorAll("[data-overview-pill]")];
          const titleRect = titleEl.getBoundingClientRect();
          const pillTops = pillEls.map((el) => ({ kind: el.getAttribute("data-overview-pill"), top: el.getBoundingClientRect().top }));
          return {
            overflowY: getComputedStyle(panelEl).overflowY,
            scrollHeight: panelEl.scrollHeight,
            clientHeight: panelEl.clientHeight,
            titleTop: titleRect.top,
            pillTops,
          };
        }, { spec, maxHeight });

        assert.equal(metrics.overflowY, "hidden", `${label} (${viewport.width}x${viewport.height}): panel must not have outer vertical scroll`);
        assert.ok(
          metrics.scrollHeight <= metrics.clientHeight,
          `${label} (${viewport.width}x${viewport.height}): scrollHeight (${metrics.scrollHeight}) must not exceed clientHeight (${metrics.clientHeight})`,
        );
        assert.equal(metrics.pillTops.length, 3, "all 3 overview pills should render");
        for (const pill of metrics.pillTops) {
          assert.ok(
            Math.abs(pill.top - metrics.titleTop) <= 4,
            `${label}: overview pill ${pill.kind} (top=${pill.top}) wrapped off title row (top=${metrics.titleTop})`,
          );
        }
      }
    }
  } finally {
    store.set({ pinned: false, focusExpanded: false, pickerMode: null, pickerQuery: "" });
    await browser.close();
  }
});

test("postAction posts a fixed action to the action route and refreshes state", async () => {
  const instance = await loadClient();
  let posted = null;
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/action")) {
      posted = { url, options };
      return { ok: true, status: 200, json: async () => ({ action: { state: "ready", code: "EMAIL_IDENTITY_SAVED" } }) };
    }
    return {
      ok: true, status: 200,
      json: async () => ({
        runtime: { state: "ready" }, configuration: { state: "ready" },
        session: { state: "ready" }, webui: { state: "stopped", url: null },
        next_action: { code: "SETUP", command: null, absolute_command: null },
      }),
    };
  };
  const result = await instance.__test.postAction({ action: "identity", name: "张敏", email: "z@example.com" });
  assert.equal(result.code, "EMAIL_IDENTITY_SAVED");
  assert.match(posted.url, /\/api\/dsh-mail\/email\/action$/u);
  assert.deepEqual(JSON.parse(posted.options.body), { action: "identity", name: "张敏", email: "z@example.com" });
  assert.equal(posted.options.headers["x-dsh-mail-request"], "1");
  assert.equal(posted.options.signal, undefined, "a browser login must not be aborted by the panel");
  assert.equal(instance.__test.store.busy, false);
});

test("postAction retains the login failure after a successful state refresh", async () => {
  const instance = await loadClient();
  const getUrls = [];
  globalThis.fetch = async (url, options) => {
    if (options.method === "POST") {
      return {
        ok: false, status: 409,
        json: async () => ({ action: { state: "error", code: "EMAIL_PROFILE_UNAVAILABLE" } }),
      };
    }
    getUrls.push(url);
    return { ok: true, status: 200, json: async () => ({ next_action: { code: "LOGIN" } }) };
  };

  await instance.__test.postAction({ action: "login" });

  assert.deepEqual(getUrls, ["/api/dsh-mail/email?fresh=1"]);
  assert.equal(instance.__test.store.data.next_action.code, "LOGIN");
  assert.equal(instance.__test.store.lastError, "EMAIL_PROFILE_UNAVAILABLE");
  assert.equal(instance.__test.store.busy, false);
});

test("ONBOARD renders an identity form and keeps terminal commands folded away", async () => {
  const instance = await loadClient();
  const { tree } = renderOverlay(instance, {
    runtime: { state: "ready" }, configuration: { state: "required" },
    session: { state: "unknown" }, webui: { state: "stopped", url: null },
    guide_url: null,
    next_action: { code: "ONBOARD", command: "zy-mail onboard", absolute_command: null },
  });
  const nameLabel = find(tree, (node) => node.type === "label" &&
    find(node, (field) => field.props?.["data-dsh-field"] === "name"));
  assert.equal(textContent(nameLabel).trim(), "用户姓名（一般是中文）");
  assert.ok(find(tree, (node) => node.props?.["data-dsh-field"] === "email"));
  const text = String(textContent(tree));
  assert.ok(text.includes(instance.__test.t("identitySave")));
  assert.ok(text.includes(instance.__test.t("diagnosticsLabel")));
  assert.equal(text.includes(instance.__test.t("terminalTip")), false, "the copy-to-terminal block is folded by default");
  assert.equal(text.includes("zy-mail onboard"), false);
});

test("LOGIN renders a browser-login action without a password field", async () => {
  const instance = await loadClient();
  const { tree } = renderOverlay(instance, {
    runtime: { state: "ready" }, configuration: { state: "ready" },
    session: { state: "login_required" }, webui: { state: "stopped", url: null },
    guide_url: null,
    next_action: { code: "LOGIN", command: "zy-mail login", absolute_command: null },
  });
  const text = String(textContent(tree));
  assert.ok(text.includes(instance.__test.t("browserLogin")));
  assert.ok(text.includes(instance.__test.t("browserLoginHint")));
  assert.equal(find(tree, (node) => node.props?.type === "password"), null);
});

test("Playwright geometric regression across short, ultra-short, narrow, and zh/en viewports", async () => {
  const instance = await loadClient();
  const { store, MailOverlay } = instance.__test;
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const appliedCleanups = [];
  let activeLocale = "zh";
  let injectedCss = "";

  const serializeDom = (node) => {
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (!node || typeof node !== "object") return null;
    const tag = typeof node.type === "string" ? node.type : "div";
    const attrs = {};
    for (const [k, v] of Object.entries(node.props ?? {})) {
      if (k === "style" || k === "children" || typeof v === "function" || v === undefined || v === null) continue;
      attrs[k] = String(v);
    }
    return {
      tag,
      attrs,
      style: node.props?.style ?? {},
      children: (node.children ?? []).map(serializeDom).filter((c) => c !== null),
    };
  };

  const baseData = {
    guide_url: null,
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
    notifications: { mail: 12, priority_mail: 3, action: 2, draft: 0, approved_draft: 0 },
    recent_mails: Array.from({ length: 6 }, (_, idx) => ({
      id: 5000 + idx,
      level: idx < 2 ? "P0" : "P1",
      sender: idx === 0 ? "张敏（架构部）" : `发件人${idx + 1}`,
      subject: `Q3 架构评审与核心系统稳定性演进讨论 #${idx + 1}`,
      unread: idx < 2,
      has_attachment: idx % 2 === 0,
      pending_actions: idx === 0 ? 2 : 0,
      date: "2026-11-24T09:15:00+08:00",
    })),
  };

  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch();
  try {
    globalThis.document = {
      hidden: true,
      activeElement: null,
      head: { appendChild(node) { if (node.textContent) injectedCss += node.textContent; } },
      createElement() { return { remove() {} }; },
      addEventListener() {},
      removeEventListener() {},
    };
    Object.defineProperty(globalThis, "navigator", {
      value: { platform: "MacIntel", clipboard: { writeText: async () => {} } },
      configurable: true,
    });
    instance.apply({
      locale: { getLocale: () => ({ active: activeLocale }), subscribe: () => () => {} },
      effect(fn) {
        const res = fn();
        if (typeof res === "function") appliedCleanups.push(res);
      },
      slots: { inject() {}, register() { return () => {}; } },
    });

    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const renderScenario = async ({ vw, vh, maxH, locale = "zh", data = baseData, state = {} }) => {
      activeLocale = locale;
      globalThis.window = {
        ...prevWindow,
        innerWidth: vw,
        innerHeight: vh,
        matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        addEventListener() {},
        removeEventListener() {},
      };
      store.set({
        open: true,
        busy: false,
        status: "ready",
        data,
        notice: null,
        lastError: null,
        promptFallbackText: null,
        pinned: true,
        pickerMode: null,
        pickerQuery: "",
        activeScopeTime: "today",
        activeScopeFilter: "p0p1",
        focusExpanded: false,
        scopeExpanded: false,
        minimalTab: "focus",
        selectedSearchIndex: -1,
        anchorRect: { left: 12, bottom: 88, maxHeight: maxH },
        ...state,
      });
      effectCleanups = [];
      const tree = MailOverlay();
      for (const cleanup of effectCleanups.splice(0)) cleanup();

      await page.setViewportSize({ width: vw, height: vh });
      await page.setContent(`
        <style>
          body { margin: 0; background: #111; }
          ${injectedCss}
          #dsh-mail-panel { animation: none !important; transform: none !important; }
        </style>
        <div id="mount"></div>
      `);
      return page.evaluate((spec) => {
        const build = (node) => {
          if (typeof node === "string") return document.createTextNode(node);
          const el = document.createElement(node.tag);
          for (const [k, v] of Object.entries(node.attrs)) el.setAttribute(k, v);
          Object.assign(el.style, node.style);
          for (const child of node.children) el.appendChild(build(child));
          return el;
        };
        document.getElementById("mount").appendChild(build(spec));
        const panel = document.getElementById("dsh-mail-panel");
        const pr = panel.getBoundingClientRect();
        const cs = getComputedStyle(panel);
        const submit = panel.querySelector('[data-picker-custom-submit="true"]');
        const firstRow = panel.querySelector("[data-focus-mail-row]");
        const searchInput = panel.querySelector('[data-picker-input="true"]');
        const shortcutsSec = panel.querySelector('[data-shortcuts-section="true"]');
        const scopeBar = panel.querySelector('[data-scope-bar="true"]');
        const pickerList = panel.querySelector('[data-mail-picker-list="true"]');
        const subjSpan = firstRow ? [...firstRow.querySelectorAll("button[data-focus-mail-select] > span")].find((s) => s.style.flex === "1 1 auto") : null;
        const dockOverflow = [...panel.querySelectorAll("[data-dock-view]")].some((b) => b.scrollWidth > b.clientWidth + 1);
        const pillOverflow = [...panel.querySelectorAll("[data-overview-pill]")].some((p) => {
          const label = p.querySelector("span:nth-child(2)");
          return Boolean(label && label.scrollWidth > label.clientWidth + 1);
        });
        const relayTitle = panel.querySelector("[title*='draft'], [title*='草稿']");
        return {
          overflowY: cs.overflowY,
          scrollbarWidth: cs.scrollbarWidth,
          panelXOverflow: panel.scrollWidth > panel.clientWidth + 1,
          panelBottom: pr.bottom,
          submitRect: submit ? { height: submit.getBoundingClientRect().height, bottom: submit.getBoundingClientRect().bottom } : null,
          rowRect: firstRow ? { height: firstRow.getBoundingClientRect().height, bottom: firstRow.getBoundingClientRect().bottom } : null,
          inputHeight: searchInput ? searchInput.getBoundingClientRect().height : 0,
          shortcutsHeight: shortcutsSec ? shortcutsSec.getBoundingClientRect().height : 0,
          scopeOverflow: scopeBar ? scopeBar.scrollWidth > scopeBar.clientWidth + 1 : false,
          pickerRowOverflow: pickerList ? [...pickerList.children].some((r) => r.scrollWidth > r.clientWidth + 1) : false,
          subjWidth: subjSpan ? subjSpan.getBoundingClientRect().width : null,
          dockOverflow,
          pillOverflow,
          relayTitleWidth: relayTitle ? relayTitle.getBoundingClientRect().width : null,
        };
      }, serializeDom(tree));
    };

    // 1. Short / ultra-short search viewports (440 / 360 / 280)
    for (const maxH of [440, 360, 280]) {
      const m = await renderScenario({
        vw: 1280,
        vh: maxH + 120,
        maxH,
        state: { pickerQuery: "架构" },
      });
      assert.ok(m.submitRect && m.submitRect.height >= 26 && m.submitRect.height <= 38, `maxH=${maxH} submit height=${m.submitRect?.height}`);
      assert.ok(m.rowRect && m.rowRect.height >= 26, `maxH=${maxH} row height=${m.rowRect?.height}`);
      if (maxH === 440) {
        assert.equal(m.overflowY, "hidden");
        assert.ok(m.submitRect.bottom <= m.panelBottom + 1);
        assert.ok(m.rowRect.bottom <= m.panelBottom + 1);
      } else {
        assert.equal(m.overflowY, "auto");
        assert.equal(m.scrollbarWidth, "thin");
      }
    }
    const longQueryNarrow = await renderScenario({
      vw: 340,
      vh: 560,
      maxH: 440,
      locale: "en",
      state: { pickerQuery: "Architecture Review Plan Long Query Check" },
    });
    assert.ok(longQueryNarrow.submitRect && longQueryNarrow.submitRect.height >= 26 && longQueryNarrow.submitRect.height <= 38, `longQuery submit height=${longQueryNarrow.submitRect?.height}`);
    assert.equal(longQueryNarrow.panelXOverflow, false);

    // 2. Minimal mode with focusExpanded=true switched to shortcuts tab must render Zone 2 (no blank panel)
    const minimalShortcuts = await renderScenario({
      vw: 1280,
      vh: 500,
      maxH: 380,
      state: { focusExpanded: true, minimalTab: "shortcuts" },
    });
    assert.ok(minimalShortcuts.shortcutsHeight > 100, `shortcutsHeight=${minimalShortcuts.shortcutsHeight}`);

    // 3. Compact mode with scopeExpanded + promptFallbackText keeps input & row uncrushed via outer scroll
    const compactFallback = await renderScenario({
      vw: 1280,
      vh: 540,
      maxH: 420,
      state: { scopeExpanded: true, promptFallbackText: "请汇总今日重点邮件" },
    });
    assert.equal(compactFallback.overflowY, "auto");
    assert.ok(compactFallback.inputHeight >= 28);
    assert.ok(compactFallback.rowRect && compactFallback.rowRect.height >= 26);

    // 4. Narrow & English/Chinese layout checks
    for (const cfg of [
      { vw: 480, vh: 720, maxH: 560, locale: "en" },
      { vw: 444, vh: 720, maxH: 560, locale: "zh" },
      { vw: 400, vh: 700, maxH: 480, locale: "en" },
      { vw: 364, vh: 620, maxH: 480, locale: "en" },
      { vw: 340, vh: 620, maxH: 480, locale: "zh" },
      { vw: 340, vh: 620, maxH: 480, locale: "en" },
    ]) {
      const m = await renderScenario(cfg);
      assert.equal(m.panelXOverflow, false, `${cfg.vw} ${cfg.locale} panel X overflow`);
      assert.equal(m.pillOverflow, false, `${cfg.vw} ${cfg.locale} pill truncated`);
      assert.equal(m.dockOverflow, false, `${cfg.vw} ${cfg.locale} dock X overflow`);
      assert.ok(m.subjWidth !== null && m.subjWidth >= 60, `${cfg.vw} ${cfg.locale} subject width=${m.subjWidth}`);
    }

    const scopeEn = await renderScenario({ vw: 460, vh: 720, maxH: 560, locale: "en" });
    assert.equal(scopeEn.scopeOverflow, false, "English scope bar must wrap without horizontal overflow");

    for (const vw of [548, 400]) {
      const pickerDraft = await renderScenario({ vw, vh: 620, maxH: 440, locale: "en", state: { pickerMode: "draft" } });
      assert.equal(pickerDraft.pickerRowOverflow, false, `draft picker vw=${vw} must not overflow horizontally`);
    }

    const relayNarrow = await renderScenario({
      vw: 400,
      vh: 700,
      maxH: 480,
      locale: "en",
      data: { ...baseData, notifications: { ...baseData.notifications, approved_draft: 1 } },
    });
    assert.ok(relayNarrow.relayTitleWidth !== null && relayNarrow.relayTitleWidth >= 120, `relayTitleWidth=${relayNarrow.relayTitleWidth}`);
  } finally {
    await browser.close();
    for (const cleanup of appliedCleanups.splice(0)) cleanup();
    for (const cleanup of effectCleanups.splice(0)) cleanup();
    instance.apply({ locale: null, effect() {}, slots: { inject() {}, register() { return () => {}; } } });
    globalThis.window = prevWindow;
    globalThis.document = prevDoc;
    if (prevNavDesc) Object.defineProperty(globalThis, "navigator", prevNavDesc);
    else Reflect.deleteProperty(globalThis, "navigator");
    store.set({
      pinned: false,
      anchorRect: null,
      viewportWidth: null,
      pickerMode: null,
      pickerQuery: "",
      activeScopeTime: "today",
      activeScopeFilter: "p0p1",
      focusExpanded: false,
      scopeExpanded: false,
      minimalTab: "focus",
      selectedSearchIndex: -1,
      promptFallbackText: null,
    });
  }
});
