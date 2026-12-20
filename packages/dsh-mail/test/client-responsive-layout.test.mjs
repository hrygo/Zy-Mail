/**
 * dsh-mail panel layout checks: the anchored panel stays inside the viewport,
 * the pinned overlay leaves the composer clickable, and narrow screens shrink
 * the panel instead of overflowing.
 */
import assert from "node:assert/strict";
import test from "node:test";

let caseId = 0;
function fakeReact() {
  return {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false) };
    },
    useState(initial) { return [typeof initial === "function" ? initial() : initial, () => {}]; },
    useEffect(fn) { const cleanup = fn(); return cleanup; },
    useRef(initial) { return { current: initial }; },
    useCallback(fn) { return fn; },
    useMemo(fn) { return fn(); },
  };
}

async function loadClient() {
  const loaded = [];
  globalThis.window = { __ModuleLoader__: { load(def) { loaded.push(def); } }, open() { return { closed: false }; }, innerWidth: 1280, innerHeight: 800 };
  await import(new URL("../client.js?layout=" + (++caseId), import.meta.url).href);
  return loaded[0].factory(() => fakeReact());
}

function sampleData() {
  return {
    schema_version: 2, observed_at: "2026-01-02T03:04:05.000Z",
    runtime: { state: "ready" }, configuration: { state: "ready" }, session: { state: "ready" },
    native_app: { state: "running", installed: true, running: true, platform_supported: true, download_url: "https://github.com/hrygo/Zy-Mail/releases/latest", install_guide_url: "http://127.0.0.1:12345/dsh-mail/install-guide" },
    agent: { config_issues: [], skill_effective: true, skill_in_sync: true, cli: { host_path: "bundled", dsh_shell: "available" } },
    notifications: { mail: 1 }, recent_mails: [{ id: 42, level: "P0", subject: "一个很长很长的主题用来验证不会把面板撑出横向滚动条", sender: "一位名字很长的发件人", unread: true, pending_actions: 2 }],
    review_drafts: [], guide_url: "http://127.0.0.1:12345/dsh-mail/install-guide", download_url: "https://github.com/hrygo/Zy-Mail/releases/latest", next_action: { code: "OPEN" },
  };
}

function find(root, predicate) {
  if (root === null || root === undefined || typeof root !== "object") return null;
  if (predicate(root)) return root;
  for (const child of root.children ?? []) { const hit = find(child, predicate); if (hit) return hit; }
  return null;
}

function render(instance, anchorRect = null, data = sampleData(), patch = {}) {
  const store = instance.__test.store;
  store.listeners.clear();
  instance.__test.resetStore();
  store.set({ open: true, status: "ready", data, anchorRect, ...patch });
  return instance.__test.MailOverlay();
}

test("measureAnchorRect keeps the panel inside a narrow and a short viewport", async () => {
  const instance = await loadClient();
  globalThis.window.innerWidth = 400;
  globalThis.window.innerHeight = 500;
  const rect = instance.__test.measureAnchorRect({ getBoundingClientRect: () => ({ left: 360, bottom: 470 }) });
  assert.equal(rect.left, 8);
  assert.equal(rect.maxHeight, 240);
  assert.equal(rect.bottom, 38);
  globalThis.window.innerWidth = 1280;
  globalThis.window.innerHeight = 900;
  const wide = instance.__test.measureAnchorRect({ getBoundingClientRect: () => ({ left: 300, bottom: 40 }) });
  assert.equal(wide.left, 300);
  assert.equal(wide.maxHeight, 680);
});

test("the anchored panel width and max height never exceed the viewport", async () => {
  const instance = await loadClient();
  const tree = render(instance, { left: 20, bottom: 40, maxHeight: 640 });
  const panel = find(tree, (node) => node.props && node.props["data-panel"] === "true");
  assert.equal(panel.props.style.width, "min(420px, calc(100vw - 24px))");
  assert.equal(panel.props.style.maxHeight, "640px");
  assert.equal(panel.props.style.overflowY, "auto");
  assert.equal(tree.props.style.padding, "0 0 40px 20px");
});

test("without an anchor the panel uses the viewport default and safe padding", async () => {
  const instance = await loadClient();
  const tree = render(instance);
  const panel = find(tree, (node) => node.props && node.props["data-panel"] === "true");
  assert.equal(tree.props.style.padding, "16px");
  assert.equal(panel.props.style.maxHeight, "min(680px, calc(100vh - 32px))");
});

test("a pinned panel makes the overlay pointer-transparent but keeps the panel interactive", async () => {
  const instance = await loadClient();
  const tree = render(instance, null, sampleData(), { pinned: true });
  assert.equal(tree.props.style.pointerEvents, "none");
  const panel = find(tree, (node) => node.props && node.props["data-panel"] === "true");
  assert.equal(panel.props.style.pointerEvents, "auto");
});

test("long mail subjects ellipsize instead of widening the panel", async () => {
  const instance = await loadClient();
  const tree = render(instance);
  const row = find(tree, (node) => node.props && node.props["data-mail-row"] === "42");
  assert.ok(row);
  const subject = row.children.find((child) => typeof child === "object" && child.props && child.props.style && child.props.style.textOverflow === "ellipsis");
  assert.ok(subject, "subject should ellipsize");
  assert.equal(subject.props.style.whiteSpace, "nowrap");
  assert.equal(subject.props.style.overflow, "hidden");
  const search = find(tree, (node) => node.props && node.props["data-dsh-mail-search"] === "true");
  assert.equal(search.props.style.minWidth, 0);
  assert.equal(search.props.style.flex, "1 1 auto");
});

test("the stylesheet honors prefers-reduced-motion and keeps focus visible", async () => {
  const instance = await loadClient();
  const injected = [];
  globalThis.document = {
    head: { appendChild(style) { injected.push(style); } },
    createElement() { return { textContent: "", setAttribute() {}, remove() {} }; },
  };
  try {
    instance.apply({
      locale: { getLocale: () => ({ active: "zh" }), subscribe: () => () => {} },
      effect: (fn) => fn(),
      slots: { inject: (_name, callback) => callback(), register: () => () => {} },
    });
  } finally {
    delete globalThis.document;
  }
  assert.equal(injected.length, 1);
  assert.match(injected[0].textContent, /prefers-reduced-motion/u);
  assert.match(injected[0].textContent, /:focus-visible/u);
});
