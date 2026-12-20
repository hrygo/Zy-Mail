import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const originalFetch = globalThis.fetch;

test.after(() => {
  delete globalThis.window;
  delete globalThis.document;
  globalThis.fetch = originalFetch;
  Reflect.deleteProperty(globalThis, "navigator");
});

let effectCleanups = [];
let nextPanelRefEl = null;
let refCallIndex = 0;
function fakeReact() {
  return {
    createElement(type, props, ...children) {
      return {
        type,
        props: props ?? {},
        children: children.flat(Infinity).filter((child) => child !== null && child !== undefined),
      };
    },
    useState(initial) { return [initial, () => {}]; },
    useEffect(fn) {
      const cleanup = fn();
      if (typeof cleanup === "function") effectCleanups.push(cleanup);
      return cleanup;
    },
    useRef(initial) {
      const idx = refCallIndex++;
      return { current: idx === 0 && nextPanelRefEl !== null ? nextPanelRefEl : initial };
    },
    useCallback(fn) { return fn; },
  };
}

let client = null;
async function loadClient() {
  if (client !== null) return client;
  global.window = {
    innerWidth: 1280,
    innerHeight: 800,
    __ModuleLoader__: {
      load({ id, factory }) {
        assert.equal(id, packageJson.name);
        client = factory(() => fakeReact());
      },
    },
    open() { return {}; },
  };
  await import(new URL("../client.js?responsive", import.meta.url).href);
  assert.ok(client);
  return client;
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

function renderOverlay(instance, data, { keepEffects = false, panelEl = null } = {}) {
  const listeners = new Map();
  global.document = {
    hidden: true,
    activeElement: panelEl,
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
  };
  Object.defineProperty(globalThis, "navigator", {
    value: { clipboard: { writeText: async () => {} } },
    configurable: true,
  });
  instance.__test.store.set({ open: true, busy: false, status: "ready", data, notice: null, lastError: null });
  effectCleanups = [];
  refCallIndex = 0;
  nextPanelRefEl = panelEl;
  let tree;
  try {
    tree = instance.__test.MailOverlay();
  } finally {
    nextPanelRefEl = null;
  }
  const cleanup = () => {
    for (const fn of effectCleanups.splice(0)) fn();
  };
  if (!keepEffects) {
    cleanup();
    return tree;
  }
  return { tree, listeners, cleanup };
}

test("resolvePanelLayout derives normal, compact, minimal, narrow, and search states from effective height budget", async () => {
  const instance = await loadClient();
  const { resolvePanelLayout } = instance.__test;

  const normal = resolvePanelLayout({ maxHeight: 680, viewportWidth: 1280, bannerCount: 0 });
  assert.equal(normal.density, "normal");
  assert.equal(normal.allowOuterScroll, false);
  assert.equal(normal.collapseScopeBarByDefault, false);
  assert.equal(normal.hideCardDescriptions, false);
  assert.equal(normal.hideDockTitle, false);
  assert.equal(normal.maxFocusPreviewItems, 2);
  assert.equal(normal.isNarrow, false);

  const compactByBanner = resolvePanelLayout({ maxHeight: 560, viewportWidth: 1280, bannerCount: 2 });
  assert.equal(compactByBanner.effectiveBudget, 472);
  assert.equal(compactByBanner.density, "compact");
  assert.equal(compactByBanner.collapseScopeBarByDefault, true);
  assert.equal(compactByBanner.hideCardDescriptions, true);
  assert.equal(compactByBanner.hideDockTitle, true);
  assert.equal(compactByBanner.maxFocusPreviewItems, 1);
  assert.equal(compactByBanner.allowOuterScroll, false);

  const minimal = resolvePanelLayout({ maxHeight: 380, viewportWidth: 1280, bannerCount: 0 });
  assert.equal(minimal.density, "minimal");
  assert.equal(minimal.useMinimalTabs, true);
  assert.equal(minimal.allowOuterScroll, true);

  const searching = resolvePanelLayout({ maxHeight: 380, viewportWidth: 1280, isSearching: true });
  assert.equal(searching.hideShortcutsForSearch, true);
  assert.equal(searching.useMinimalTabs, true);

  const compactExpanded = resolvePanelLayout({ maxHeight: 480, viewportWidth: 1280, focusExpanded: true });
  assert.equal(compactExpanded.hideShortcutsForFocusExpand, true);

  const narrow = resolvePanelLayout({ maxHeight: 600, viewportWidth: 460 });
  assert.equal(narrow.panelWidth, 436);
  assert.equal(narrow.isNarrow, true);
  assert.equal(narrow.isUltraNarrow, false);
  assert.equal(narrow.hideDockLabels, false);

  const dockIconOnly = resolvePanelLayout({ maxHeight: 600, viewportWidth: 380 });
  assert.equal(dockIconOnly.panelWidth, 356);
  assert.equal(dockIconOnly.isNarrow, true);
  assert.equal(dockIconOnly.isUltraNarrow, true);
  assert.equal(dockIconOnly.hideDockLabels, true);

  const ultraNarrow = resolvePanelLayout({ maxHeight: 600, viewportWidth: 340 });
  assert.equal(ultraNarrow.panelWidth, 316);
  assert.equal(ultraNarrow.isUltraNarrow, true);
  assert.equal(ultraNarrow.hideDockLabels, true);

  // Minimal mode uses tabs rather than hiding Zone 2 on focusExpanded, and keeps tabs visible during search
  const minimalExpanded = resolvePanelLayout({ maxHeight: 380, viewportWidth: 1280, focusExpanded: true });
  assert.equal(minimalExpanded.density, "minimal");
  assert.equal(minimalExpanded.hideShortcutsForFocusExpand, false);
  assert.equal(minimalExpanded.useMinimalTabs, true);

  const compactScopeTight = resolvePanelLayout({ maxHeight: 440, viewportWidth: 1280, scopeExpanded: true });
  assert.equal(compactScopeTight.density, "compact");
  assert.equal(compactScopeTight.allowOuterScroll, true);

  const fallbackPenalized = resolvePanelLayout({ maxHeight: 480, viewportWidth: 1280, hasFallbackBox: true });
  assert.equal(fallbackPenalized.effectiveBudget, 384);
  assert.equal(fallbackPenalized.density, "minimal");
  assert.equal(fallbackPenalized.allowOuterScroll, true);
});

test("responsive tiers collapse shortcuts during search, simplify compact mode, switch tabs in minimal mode, and adapt narrow headers", async () => {
  const instance = await loadClient();
  const { store } = instance.__test;
  const prevWidth = global.window.innerWidth;

  const state = {
    guide_url: null,
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
    notifications: { mail: 8, priority_mail: 2, action: 1, draft: 0, approved_draft: 0 },
    recent_mails: [
      { id: 3001, level: "P0", sender: "张敏", subject: "Q3 架构评审与演进路线", unread: true, date: "2026-11-24T09:00:00+08:00" },
      { id: 3002, level: "P1", sender: "王磊", subject: "架构治理规范更新", unread: false, date: "2026-11-24T08:30:00+08:00" },
      { id: 3003, level: "P1", sender: "李娜", subject: "常规周报", unread: false, date: "2026-11-24T08:00:00+08:00" },
    ],
  };

  try {
    global.window.innerWidth = 1280;

    // 1. Search mode on short viewport (440px): Zone 2 collapses, custom submit row never shrinks, Zone 1 expands
    store.set({
      pinned: true,
      anchorRect: { left: 24, bottom: 180, maxHeight: 440 },
      pickerMode: null,
      pickerQuery: "架构",
      focusExpanded: false,
      scopeExpanded: false,
      minimalTab: "focus",
    });
    const searchTree = renderOverlay(instance, state);
    assert.equal(find(searchTree, (n) => n.props?.["data-shortcuts-section"] === "true"), null);
    const focusWrap = find(searchTree, (n) => n.props?.["data-focus-mails"] === "true");
    assert.equal(focusWrap.props.style.flex, "1 1 auto");
    const customSubmit = find(searchTree, (n) => n.props?.["data-picker-custom-submit"] === "true");
    assert.ok(customSubmit);
    assert.equal(customSubmit.props.style.flex, "0 0 auto");
    const returnBar = find(searchTree, (n) => n.props?.["data-search-return-shortcuts"] === "true");
    assert.ok(returnBar);
    find(returnBar, (n) => n.type === "button").props.onClick();
    assert.equal(store.pickerQuery, "");

    // 1b. Ultra-short viewport (280px) search mode: Zone 1 uses flex 1 0 auto + overflow visible and list keeps minHeight 72
    store.set({
      anchorRect: { left: 24, bottom: 260, maxHeight: 280 },
      pickerQuery: "架构",
    });
    const ultraShortSearchTree = renderOverlay(instance, state);
    const ultraShortFocusWrap = find(ultraShortSearchTree, (n) => n.props?.["data-focus-mails"] === "true");
    assert.equal(ultraShortFocusWrap.props.style.flex, "1 0 auto");
    assert.equal(ultraShortFocusWrap.props.style.overflow, "visible");
    const ultraShortList = find(ultraShortSearchTree, (n) => n.props?.["data-focus-mails-list"] === "true");
    assert.equal(ultraShortList.props.style.minHeight, 72);
    assert.equal(ultraShortList.props.style.flex, "0 0 auto");

    // 2. Compact tier (480px): scopeBar collapsed by default, Card 2-5 descriptions hidden, dock header hidden, 1 focus preview
    store.set({
      anchorRect: { left: 24, bottom: 140, maxHeight: 480 },
      pickerQuery: "",
      scopeExpanded: false,
      focusExpanded: false,
    });
    const compactTree = renderOverlay(instance, state);
    const compactPanel = find(compactTree, (n) => n.props?.id === "dsh-mail-panel");
    assert.equal(compactPanel.props["data-panel-density"], "compact");
    assert.equal(compactPanel.props.style.overflowY, "hidden");
    assert.equal(find(compactTree, (n) => n.props?.["data-scope-bar"] === "true"), null);
    const card1Box = find(compactTree, (n) => n.props?.["data-card-1-box"] === "true");
    assert.equal(card1Box.props["data-card-1-compact"], "true");
    assert.doesNotMatch(textContent(compactTree), /打开网页工作台/u);
    assert.doesNotMatch(textContent(compactTree), /读线程\+上下文\+给建议/u);
    assert.ok(find(compactTree, (n) => n.props?.["data-focus-mail-row"] === "3001"));
    assert.equal(find(compactTree, (n) => n.props?.["data-focus-mail-row"] === "3002"), null);

    // Clicking scope toggle expands scopeBar cleanly
    const scopeToggle = find(compactTree, (n) => n.props?.["data-scope-toggle"] === "true");
    assert.ok(scopeToggle);
    assert.equal(scopeToggle.props["aria-expanded"], false);
    scopeToggle.props.onClick();
    assert.equal(store.scopeExpanded, true);
    const compactScopeOpenTree = renderOverlay(instance, state);
    assert.ok(find(compactScopeOpenTree, (n) => n.props?.["data-scope-bar"] === "true"));

    // Expanding focus list in compact tier hides Zone 2, switches button label to collapse, and Esc collapses before closing
    store.set({ focusExpanded: true, scopeExpanded: false });
    const compactFocusExpandedRender = renderOverlay(instance, state, { keepEffects: true });
    const compactFocusExpandedTree = compactFocusExpandedRender.tree;
    assert.equal(find(compactFocusExpandedTree, (n) => n.props?.["data-shortcuts-section"] === "true"), null);
    assert.ok(find(compactFocusExpandedTree, (n) => n.props?.["data-focus-mail-row"] === "3003"));
    const collapseBtn = find(compactFocusExpandedTree, (n) => n.props?.["data-focus-mails-more"] === "true");
    assert.match(textContent(collapseBtn), /收起/u);
    const escHandler = compactFocusExpandedRender.listeners.get("keydown");
    escHandler({ key: "Escape", preventDefault() {} });
    assert.equal(store.focusExpanded, false);
    assert.equal(store.open, true);
    compactFocusExpandedRender.cleanup();

    // 3. Minimal tier (380px): WAI-ARIA tablist separates Zone 1 and Zone 2 + outer scroll safety net
    store.set({
      anchorRect: { left: 24, bottom: 140, maxHeight: 380 },
      pickerQuery: "",
      focusExpanded: false,
      scopeExpanded: false,
      minimalTab: "focus",
    });
    const minimalFocusTree = renderOverlay(instance, state);
    const minimalPanel = find(minimalFocusTree, (n) => n.props?.id === "dsh-mail-panel");
    assert.equal(minimalPanel.props["data-panel-density"], "minimal");
    assert.equal(minimalPanel.props["data-outer-scroll"], "true");
    assert.equal(minimalPanel.props.style.overflowY, "auto");
    assert.equal(minimalPanel.props.style.scrollbarWidth, "thin");
    const tabList = find(minimalFocusTree, (n) => n.props?.["data-minimal-tabs"] === "true");
    assert.ok(tabList && tabList.props.role === "tablist");
    const focusPanel = find(minimalFocusTree, (n) => n.props?.["data-focus-mails"] === "true");
    assert.ok(focusPanel && focusPanel.props.role === "tabpanel");
    assert.equal(find(minimalFocusTree, (n) => n.props?.["data-shortcuts-section"] === "true"), null);

    // Regression: searching in minimal mode keeps tabs mounted, and clicking shortcuts tab clears query and shows Zone 2
    store.set({ pickerQuery: "架构" });
    const minimalSearchTree = renderOverlay(instance, state);
    assert.ok(find(minimalSearchTree, (n) => n.props?.["data-minimal-tabs"] === "true"));
    assert.equal(find(minimalSearchTree, (n) => n.props?.["data-search-return-shortcuts"] === "true"), null);
    const searchShortcutsTab = find(minimalSearchTree, (n) => n.props?.["data-minimal-tab"] === "shortcuts");
    searchShortcutsTab.props.onClick();
    assert.equal(store.pickerQuery, "");
    assert.equal(store.minimalTab, "shortcuts");

    // Regression: focusExpanded=true in minimal mode must NOT blank out shortcuts tab
    store.set({ focusExpanded: true, minimalTab: "shortcuts" });
    const minimalShortcutsExpandedTree = renderOverlay(instance, state);
    assert.equal(find(minimalShortcutsExpandedTree, (n) => n.props?.["data-focus-mails"] === "true"), null);
    const shortcutsPanel = find(minimalShortcutsExpandedTree, (n) => n.props?.["data-shortcuts-section"] === "true");
    assert.ok(shortcutsPanel && shortcutsPanel.props.role === "tabpanel");

    // Keyboard ArrowRight on tablist switches back to focus
    const minimalTabList = find(minimalShortcutsExpandedTree, (n) => n.props?.["data-minimal-tabs"] === "true");
    minimalTabList.props.onKeyDown({ key: "ArrowRight", preventDefault() {}, stopPropagation() {} });
    assert.equal(store.minimalTab, "focus");

    // 4. Narrow viewport (400px): hides overview pill text labels while keeping title tooltip
    global.window.innerWidth = 400;
    store.set({ anchorRect: { left: 12, bottom: 100, maxHeight: 600 }, minimalTab: "focus", focusExpanded: false });
    const narrowTree = renderOverlay(instance, state);
    const narrowPanel = find(narrowTree, (n) => n.props?.id === "dsh-mail-panel");
    assert.equal(narrowPanel.props["data-panel-narrow"], "true");
    const priorityPill = find(narrowTree, (n) => n.props?.["data-overview-pill"] === "priority_mail");
    assert.ok(priorityPill);
    assert.doesNotMatch(textContent(priorityPill), /待处理高优/u);
    assert.match(priorityPill.props.title, /待处理高优 2/u);
  } finally {
    global.window.innerWidth = prevWidth;
    store.set({
      pinned: false,
      anchorRect: null,
      pickerMode: null,
      pickerQuery: "",
      focusExpanded: false,
      scopeExpanded: false,
      minimalTab: "focus",
    });
  }
});

test("keyboard shortcuts guard setup state, switch minimal tabs for search, and clamp ArrowDown to compact preview limit", async () => {
  const instance = await loadClient();
  const { store } = instance.__test;

  const readyState = {
    guide_url: null,
    runtime: { state: "ready" },
    configuration: { state: "ready" },
    session: { state: "ready" },
    webui: { state: "running", url: "http://127.0.0.1:12345/" },
    next_action: { code: "OPEN", command: null, absolute_command: null },
    notifications: { mail: 3, priority_mail: 1, action: 0, draft: 0, approved_draft: 0 },
    recent_mails: [
      { id: 4001, level: "P0", sender: "张敏", subject: "高优评审", unread: true },
      { id: 4002, level: "P1", sender: "王磊", subject: "次优同步", unread: false },
    ],
  };
  const setupState = {
    guide_url: null,
    runtime: { state: "missing" },
    configuration: { state: "pending" },
    session: { state: "pending" },
    webui: { state: "stopped", url: null },
    next_action: { code: "SETUP", command: null, absolute_command: null },
    notifications: null,
    recent_mails: [],
  };

  try {
    // 1. Setup state (!hasLocalWebui): Cmd+F and / must NOT call preventDefault
    let focusedCount = 0;
    const setupPanelEl = {
      contains: (el) => el === setupPanelEl,
      querySelector: () => null,
    };
    store.set({
      anchorRect: { left: 24, bottom: 140, maxHeight: 480 },
      pickerMode: null,
      pickerQuery: "",
      minimalTab: "focus",
      selectedSearchIndex: -1,
    });
    const setupRender = renderOverlay(instance, setupState, { keepEffects: true, panelEl: setupPanelEl });
    const keydownSetup = setupRender.listeners.get("keydown");
    assert.equal(typeof keydownSetup, "function");

    let prevented = false;
    keydownSetup({ key: "f", metaKey: true, preventDefault() { prevented = true; } });
    assert.equal(prevented, false);
    keydownSetup({ key: "/", preventDefault() { prevented = true; } });
    assert.equal(prevented, false);
    setupRender.cleanup();

    // 2. Minimal mode on "shortcuts" tab: ArrowDown skips hidden list, / switches minimalTab to "focus"
    store.set({
      anchorRect: { left: 24, bottom: 140, maxHeight: 380 },
      pickerMode: null,
      pickerQuery: "",
      minimalTab: "shortcuts",
      selectedSearchIndex: -1,
    });
    const minimalShortcutsRender = renderOverlay(instance, readyState, { keepEffects: true, panelEl: setupPanelEl });
    const keydownMinimal = minimalShortcutsRender.listeners.get("keydown");

    let arrowPrevented = false;
    keydownMinimal({ key: "ArrowDown", preventDefault() { arrowPrevented = true; } });
    assert.equal(arrowPrevented, false);
    assert.equal(store.selectedSearchIndex, -1);

    let slashPrevented = false;
    keydownMinimal({ key: "/", preventDefault() { slashPrevented = true; } });
    assert.equal(slashPrevented, true);
    assert.equal(store.minimalTab, "focus");
    minimalShortcutsRender.cleanup();

    // 3. Compact tier (480px, maxFocusPreviewItems = 1): document-level ArrowDown twice clamps to index 0, never 1
    const mockSearchInput = { focus() { focusedCount += 1; } };
    const compactPanelEl = {
      contains: (el) => el === compactPanelEl,
      querySelector: (sel) => (sel === '[data-picker-input="true"]' ? mockSearchInput : null),
    };
    store.set({
      anchorRect: { left: 24, bottom: 140, maxHeight: 480 },
      pickerMode: null,
      pickerQuery: "",
      focusExpanded: false,
      minimalTab: "focus",
      selectedSearchIndex: -1,
    });
    const compactRender = renderOverlay(instance, readyState, { keepEffects: true, panelEl: compactPanelEl });
    const keydownCompact = compactRender.listeners.get("keydown");
    keydownCompact({ key: "ArrowDown", preventDefault() {} });
    assert.equal(store.selectedSearchIndex, 0);
    keydownCompact({ key: "ArrowDown", preventDefault() {} });
    assert.equal(store.selectedSearchIndex, 0);
    assert.equal(focusedCount, 2);
    compactRender.cleanup();
  } finally {
    store.set({
      pinned: false,
      anchorRect: null,
      viewportWidth: null,
      pickerMode: null,
      pickerQuery: "",
      focusExpanded: false,
      scopeExpanded: false,
      minimalTab: "focus",
      selectedSearchIndex: -1,
    });
  }
});

test("horizontal window resize updates store.viewportWidth even when anchorRect stays unchanged", async () => {
  const instance = await loadClient();
  const { store, MailOverlay } = instance.__test;
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  const listeners = {};
  let storeNotifications = 0;
  const unsub = store.subscribe(() => { storeNotifications += 1; });

  try {
    globalThis.window = {
      ...prevWindow,
      innerWidth: 640,
      innerHeight: 720,
      addEventListener: (name, fn) => { listeners[name] = fn; },
      removeEventListener: (name) => { delete listeners[name]; },
      requestAnimationFrame: (cb) => { cb(); return 1; },
      cancelAnimationFrame() {},
    };
    globalThis.document = {
      hidden: false,
      activeElement: null,
      querySelector: () => ({
        getBoundingClientRect: () => ({ left: 12, top: 650, width: 120, height: 32 }),
        parentElement: null,
      }),
      addEventListener() {},
      removeEventListener() {},
    };

    store.set({ open: true, anchorRect: null, viewportWidth: null, data: { next_action: { code: "OPEN" } } });
    effectCleanups = [];
    refCallIndex = 0;
    MailOverlay();
    assert.equal(store.viewportWidth, 640);
    const anchoredRect = { ...store.anchorRect };

    // Resize width horizontally without changing height or left anchor
    storeNotifications = 0;
    globalThis.window.innerWidth = 360;
    listeners.resize({ type: "resize" });
    assert.equal(store.viewportWidth, 360);
    assert.deepEqual(store.anchorRect, anchoredRect);
    assert.equal(storeNotifications, 1);

    for (const cleanup of effectCleanups.splice(0)) cleanup();
  } finally {
    unsub();
    globalThis.window = prevWindow;
    globalThis.document = prevDoc;
    store.set({ open: false, anchorRect: null, viewportWidth: null, data: null });
  }
});
