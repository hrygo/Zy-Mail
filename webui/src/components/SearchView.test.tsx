import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEmptyMailSearchContext, DEFAULT_MAIL_SEARCH_FILTERS } from "../search-state";
import type { Mail } from "../types";
import { SearchView } from "./SearchView";

vi.mock("./MailDetail", () => ({
  MailDetail: ({ id, backLabel, highlightQuery }: { id: number; backLabel?: string; highlightQuery?: string }) => (
    <div data-testid="mock-mail-detail" data-highlight-query={highlightQuery ?? ""}>详情 {id} {backLabel}</div>
  ),
}));

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.clearAllMocks();
});

const results: Mail[] = [
  {
    id: 7,
    subject: "项目预算",
    from_name: "Alice",
    from_addr: "alice@example.com",
    date: "2026-09-14T10:00:00+08:00",
    direction: "inbound",
    is_read: 0,
    has_attachment: 1,
    level: "P0",
    snippet: "预算正文片段",
    match_fields: ["subject"],
  },
];

async function renderSearch(overrides: Partial<React.ComponentProps<typeof SearchView>> = {}) {
  const onSelect = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const props: React.ComponentProps<typeof SearchView> = {
    context: createEmptyMailSearchContext({ query: "项目" }),
    results,
    total: results.length,
    pageCount: 1,
    loading: false,
    error: null,
    search: { mode: "like", degraded: true },
    requestId: "req_search_test",
    recentQueries: [{ id: "old", query: "旧查询", keywordMode: "phrase", filters: { ...DEFAULT_MAIL_SEARCH_FILTERS }, sort: "relevance" }],
    selectedEmailId: null,
    onUseRecentSearch: vi.fn(),
    onFiltersApply: vi.fn(),
    onSortChange: vi.fn(),
    onClearFilters: vi.fn(),
    onPageChange: vi.fn(),
    onRetry: vi.fn(),
    onSelect,
    onBackToResults: vi.fn(),
    onReadChange: vi.fn(),
    onTriageChange: vi.fn(),
    onOpenHumanCompose: vi.fn(),
    ...overrides,
  };
  await act(async () => {
    root?.render(<SearchView {...props} />);
    await Promise.resolve();
  });
  return { onSelect, props };
}

describe("SearchView", () => {
  it("renders global result metadata and filters without exposing search implementation details", async () => {
    const { props } = await renderSearch();

    expect(container?.textContent).toContain("搜索结果");
    expect(container?.textContent).toContain("项目预算");
    expect(container?.textContent).toContain("命中主题");
    expect(container?.textContent).not.toContain("基础搜索");
    expect(container?.textContent).toContain("共 1 封");
    expect(Array.from(container?.querySelectorAll("button") || []).some((button) => button.textContent?.trim() === "发件")).toBe(false);
    expect(props.onFiltersApply).not.toHaveBeenCalled();
  });

  it("distinguishes empty, loading-retained, no-result, and error states", async () => {
    await renderSearch({
      context: createEmptyMailSearchContext(),
      results: [],
      total: 0,
      recentQueries: [{ id: "old", query: "旧查询", keywordMode: "phrase", filters: { ...DEFAULT_MAIL_SEARCH_FILTERS }, sort: "relevance" }],
    });
    expect(container?.textContent).toContain("输入关键词，或添加筛选条件");
    expect(container?.textContent).toContain("旧查询");

    await act(async () => root?.unmount());
    root = undefined;
    await renderSearch({ loading: true });
    expect(container?.textContent).toContain("正在更新，以下为上次结果");
    expect(container?.textContent).toContain("项目预算");
    expect(container?.querySelector<HTMLButtonElement>('.search-view__pagination button:last-child')?.disabled).toBe(true);

    await act(async () => root?.unmount());
    root = undefined;
    await renderSearch({ loading: true, results: [], total: 0 });
    expect(container?.querySelector(".search-view__skeleton")).not.toBeNull();

    await act(async () => root?.unmount());
    root = undefined;
    await renderSearch({ loading: false, results: [], total: 0 });
    expect(container?.textContent).toContain("没有找到匹配邮件");
    expect(container?.textContent).not.toContain("清除条件");

    await act(async () => root?.unmount());
    root = undefined;
    await renderSearch({ error: "搜索服务暂不可用", requestId: "req_error" });
    expect(container?.textContent).toContain("搜索服务暂不可用");
    expect(container?.textContent).toContain("req_error");
    expect(container?.querySelector('[role="alert"]')).not.toBeNull();
  });

  it("opens a selected result detail and exposes a back-to-results action", async () => {
    const onSelect = vi.fn();
    await renderSearch({ onSelect });
    const resultButton = container?.querySelector<HTMLButtonElement>(".mail-row__select");

    await act(async () => resultButton?.click());
    expect(onSelect).toHaveBeenCalledWith(results[0]);
  });

  it("loads a selected related mail that is not present on the current result page", async () => {
    await renderSearch({ selectedEmailId: 99 });
    expect(container?.querySelector('[data-testid="mock-mail-detail"]')?.textContent).toContain("详情 99");
  });

  it("persists list read actions through the command callback while detail uses the change callback", async () => {
    const onReadRequest = vi.fn();
    const onReadChange = vi.fn();
    const onTriageRequest = vi.fn();
    const onTriageChange = vi.fn();
    await renderSearch({ onReadRequest, onReadChange, onTriageRequest, onTriageChange });

    await act(async () => container?.querySelector<HTMLButtonElement>(".mail-row__read-toggle")?.click());
    expect(onReadRequest).toHaveBeenCalledWith(results[0], true);
    expect(onReadChange).not.toHaveBeenCalled();

    await act(async () => root?.unmount());
    root = undefined;
    await renderSearch({ selectedEmailId: 7, onReadRequest, onReadChange, onTriageRequest, onTriageChange });
    expect(onReadChange).not.toHaveBeenCalled();
    expect(onTriageChange).not.toHaveBeenCalled();
  });

  it("keeps a single scope readout and applies edited filters only on apply", async () => {
    const onFiltersApply = vi.fn();
    await renderSearch({
      context: createEmptyMailSearchContext({
        query: "预算",
        filters: { direction: "outbound", hasAttachment: "all" },
      }),
      onFiltersApply,
    });

    expect(container?.textContent).toContain("发件");
    expect(Array.from(container?.querySelectorAll("button") || []).some((button) => button.textContent?.trim() === "收件")).toBe(false);
    const more = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.includes("筛选"));
    await act(async () => more?.click());
    const attachment = container?.querySelector<HTMLSelectElement>('select[name="hasAttachment"]');
    expect(attachment).not.toBeNull();
    await act(async () => {
      if (!attachment) return;
      attachment.value = "true";
      attachment.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => {
      Array.from(container?.querySelectorAll("button") || [])
        .find((button) => button.textContent?.trim() === "应用筛选")
        ?.click();
      await Promise.resolve();
    });
    expect(onFiltersApply).toHaveBeenCalledWith(expect.objectContaining({ direction: "outbound", hasAttachment: "true" }));
  });

  it("shows a start state for scope-only browsing instead of an unbounded result request", async () => {
    await renderSearch({
      context: createEmptyMailSearchContext({ filters: { direction: "inbound" } }),
      results: [],
      total: 0,
    });
    expect(container?.textContent).toContain("输入关键词，或添加筛选条件");
  });

  it("offers a single explicit action to clear recent searches", async () => {
    const onClearRecentQueries = vi.fn();
    await renderSearch({
      context: createEmptyMailSearchContext(),
      results: [],
      total: 0,
      onClearRecentQueries,
    });
    const clear = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.trim() === "清除历史");
    await act(async () => clear?.click());
    expect(onClearRecentQueries).toHaveBeenCalledTimes(1);
  });

  it("restores the recorded result scroll position and row focus", async () => {
    const context = createEmptyMailSearchContext({ query: "预算", scrollTop: 120 });
    await renderSearch({ context });
    const scroll = container?.querySelector<HTMLElement>(".search-view__results-scroll");
    expect(scroll?.scrollTop).toBe(120);
  });

  it("waits for asynchronous result rows before restoring a returning journey's scroll", async () => {
    const context = createEmptyMailSearchContext({ query: "预算", scrollTop: 240 });
    const { props } = await renderSearch({ context, results: [], total: 0 });
    expect(container?.querySelector(".search-view__results-scroll")).toBeNull();

    await act(async () => root?.render(<SearchView {...props} loading />));
    expect(container?.querySelector<HTMLElement>(".search-view__results-scroll")?.scrollTop).toBe(0);

    await act(async () => root?.render(<SearchView {...props} results={results} total={results.length} />));
    expect(container?.querySelector<HTMLElement>(".search-view__results-scroll")?.scrollTop).toBe(240);
  });

  it("does not replay the return snapshot when background results refresh after user scrolling", async () => {
    const onScrollTopChange = vi.fn();
    const context = createEmptyMailSearchContext({ query: "预算", scrollTop: 120 });
    const { props } = await renderSearch({ context, onScrollTopChange });
    const scroll = container?.querySelector<HTMLElement>(".search-view__results-scroll")!;
    await act(async () => {
      scroll.scrollTop = 480;
      scroll.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    expect(onScrollTopChange).toHaveBeenLastCalledWith(480);

    await act(async () => root?.render(<SearchView {...props} loading />));
    const refreshed = [...results, { ...results[0], id: 8 }];
    await act(async () => root?.render(<SearchView {...props} results={refreshed} total={refreshed.length} />));
    expect(container?.querySelector(".search-view__results-scroll")).toBe(scroll);
    expect(scroll.scrollTop).toBe(480);
  });

  it("uses a previous-detail back label when the detail navigation stack is not empty", async () => {
    await renderSearch({ selectedEmailId: 99, detailBackLabel: "返回上一封" });
    expect(container?.textContent).toContain("返回上一封");
  });

  it("closes the filter panel with Escape without applying edits", async () => {
    const onFiltersApply = vi.fn();
    await renderSearch({ onFiltersApply });
    const filterButton = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.includes("筛选"));
    await act(async () => filterButton?.click());
    const sender = container?.querySelector<HTMLInputElement>('input[name="sender"]');
    expect(sender).not.toBeNull();
    await act(async () => {
      if (!sender) return;
      sender.value = "Alice";
      sender.dispatchEvent(new Event("change", { bubbles: true }));
      filterButton?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await Promise.resolve();
    });
    expect(container?.querySelector(".search-view__advanced-filters")).toBeNull();
    expect(onFiltersApply).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(filterButton);
  });

  it("closes the filter panel when clicking outside", async () => {
    const onFiltersApply = vi.fn();
    await renderSearch({ onFiltersApply });
    const filterButton = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.includes("筛选"));
    await act(async () => filterButton?.click());
    expect(container?.querySelector(".search-view__advanced-filters")).not.toBeNull();

    await act(async () => {
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      await Promise.resolve();
    });
    expect(container?.querySelector(".search-view__advanced-filters")).toBeNull();
    expect(onFiltersApply).not.toHaveBeenCalled();
  });

  it("saves search presets locally and shows matched attachment shortcut card in detail pane", async () => {
    const store = new Map<string, string>();
    const storageMock: Storage = {
      get length() { return store.size; },
      clear: () => store.clear(),
      getItem: (key) => store.get(key) ?? null,
      key: (index) => Array.from(store.keys())[index] ?? null,
      removeItem: (key) => { store.delete(key); },
      setItem: (key, value) => { store.set(key, String(value)); },
    };
    const originalStorageDescriptor = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", { configurable: true, value: storageMock });
    try {
      const onSelectMailById = vi.fn();
      const withAttachment = [{
        ...results[0],
        id: 77,
        has_attachment: 1,
        match_fields: ["attachment_name" as const],
        match_excerpt: { field: "attachment_name" as const, text: "budget.pdf", highlight_start: 0, highlight_end: 6, attachment_name: "budget.pdf" },
      }];
      await renderSearch({
        results: withAttachment,
        total: 1,
        selectedEmailId: 77,
        selectedTab: "body",
        onSelectMailById,
      });

      const queryLine = container?.querySelector(".search-view__query");
      expect(queryLine?.textContent).not.toContain("不含垃圾邮件");

      const saveBtn = container?.querySelector<HTMLButtonElement>('[data-testid="search-save-preset-btn"]');
      expect(saveBtn?.textContent).toBe("存为常用");
      await act(async () => saveBtn?.click());
      expect(saveBtn?.textContent).toBe("已存常用");
      expect(store.get("zymail_saved_searches_v1")).toContain("项目");
      expect(container?.querySelector(".search-view__saved-bar")?.textContent).toContain("项目");

      const attCard = container?.querySelector('[data-testid="search-matched-attachments-card"]');
      expect(attCard?.textContent).toContain("budget.pdf");
      await act(async () => attCard?.querySelector("button")?.click());
      expect(onSelectMailById).toHaveBeenCalledWith(77, "attachments");
    } finally {
      if (originalStorageDescriptor) {
        Object.defineProperty(window, "localStorage", originalStorageDescriptor);
      } else {
        delete (window as { localStorage?: Storage }).localStorage;
      }
    }
  });

  it("uses a focus-trapped bottom-sheet filter dialog in a narrow content container", async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    class TestResizeObserver {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element) {
        this.callback([{ target, contentRect: { width: 390, height: 700 } } as ResizeObserverEntry], this);
      }
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = TestResizeObserver as unknown as typeof ResizeObserver;
    try {
      const onFiltersApply = vi.fn();
      await renderSearch({ onFiltersApply });
      const filterButton = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.includes("筛选"));
      await act(async () => filterButton?.click());
      const dialog = container?.querySelector('[role="dialog"]');
      expect(dialog?.getAttribute("aria-modal")).toBe("true");
      expect(container?.querySelector(".search-view__filter-backdrop")).not.toBeNull();
      expect(dialog?.contains(document.activeElement)).toBe(true);

      await act(async () => {
        container?.querySelector(".search-view__advanced-filters")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await Promise.resolve();
      });
      expect(container?.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(filterButton);
      expect(onFiltersApply).not.toHaveBeenCalled();
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it("states in the scope description that the default range excludes spam", async () => {
    await renderSearch({
      context: createEmptyMailSearchContext({ query: "项目", filters: { ...DEFAULT_MAIL_SEARCH_FILTERS } }),
    });
    expect(container?.querySelector(".search-view__filter-summary")).toBeNull();
    expect(container?.querySelector('[data-testid="search-scope-token"]')?.textContent).toBe("范围：全部邮件（不含垃圾邮件）");

    await act(async () => root?.unmount());
    root = undefined;
    await renderSearch({
      context: createEmptyMailSearchContext({
        query: "项目",
        filters: { ...DEFAULT_MAIL_SEARCH_FILTERS, includeSpam: true },
      }),
    });
    expect(container?.querySelector(".search-view__filter-summary")).toBeNull();
    expect(container?.querySelector('[data-testid="search-scope-token"]')?.textContent).toBe("范围：全部邮件（含垃圾邮件）");
  });

  it("explains that clearing filters keeps the keyword and the mail range", async () => {
    await renderSearch({
      context: createEmptyMailSearchContext({
        query: "项目",
        filters: { ...DEFAULT_MAIL_SEARCH_FILTERS, hasAttachment: "true" },
      }),
    });
    const clear = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.trim() === "清除条件");
    expect(clear?.getAttribute("title")).toBe("清除筛选条件，保留关键词和邮件范围");
    const hintId = clear?.getAttribute("aria-describedby");
    expect(hintId && container?.querySelector(`#${hintId}`)?.textContent).toBe("清除筛选条件，保留关键词和邮件范围");
  });

  it("keeps reset search inside the more menu and only runs it on explicit choice", async () => {
    const onResetSearch = vi.fn();
    await renderSearch({ onResetSearch });

    expect(container?.textContent).not.toContain("重置搜索");
    const moreButton = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.trim() === "更多");
    expect(moreButton?.getAttribute("aria-haspopup")).toBe("menu");

    await act(async () => moreButton?.click());
    const menu = container?.querySelector('[role="menu"]');
    expect(menu?.getAttribute("aria-label")).toBe("更多搜索操作");
    expect(onResetSearch).not.toHaveBeenCalled();

    await act(async () => container?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.click());
    expect(onResetSearch).toHaveBeenCalledTimes(1);
    expect(container?.querySelector('[role="menu"]')).toBeNull();
  });

  it("closes the more menu on Escape and returns focus to its trigger", async () => {
    await renderSearch({ onResetSearch: vi.fn() });
    const moreButton = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.trim() === "更多");
    await act(async () => moreButton?.click());
    expect(container?.querySelector('[role="menu"]')).not.toBeNull();

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await Promise.resolve();
    });
    expect(container?.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(moreButton);
  });

  it("opens the more menu from the keyboard and moves focus into it", async () => {
    await renderSearch({ onResetSearch: vi.fn() });
    const moreButton = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.trim() === "更多");

    await act(async () => {
      moreButton?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      await new Promise((resolve) => window.requestAnimationFrame(() => resolve(null)));
    });
    const item = container?.querySelector<HTMLElement>('[role="menuitem"]');
    expect(container?.querySelector('[role="menu"]')).not.toBeNull();
    expect(document.activeElement).toBe(item);

    await act(async () => {
      item?.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(item);

    await act(async () => {
      item?.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(item);
  });

  it("focuses the last item on ArrowUp and activates reset from the focused item", async () => {
    const onResetSearch = vi.fn();
    await renderSearch({ onResetSearch });
    const moreButton = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.trim() === "更多");
    await act(async () => {
      moreButton?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
      await new Promise((resolve) => window.requestAnimationFrame(() => resolve(null)));
    });
    const item = container?.querySelector<HTMLElement>('[role="menuitem"]');
    expect(document.activeElement).toBe(item);

    // jsdom does not translate Enter into a click on a native button; the browser
    // does, so activation is exercised through the item's click handler.
    await act(async () => {
      item?.click();
      await Promise.resolve();
    });
    expect(onResetSearch).toHaveBeenCalledTimes(1);
    expect(container?.querySelector('[role="menu"]')).toBeNull();
  });

  it("offers widening a no-result search back to all mail only when the scope is narrowed", async () => {
    const onFiltersApply = vi.fn();
    await renderSearch({
      context: createEmptyMailSearchContext({
        query: "预算",
        filters: { ...DEFAULT_MAIL_SEARCH_FILTERS, direction: "inbound" },
      }),
      results: [],
      total: 0,
      onFiltersApply,
    });
    const widen = Array.from(container?.querySelectorAll("button") || []).find((button) => button.textContent?.trim() === "改搜全部邮件");
    await act(async () => widen?.click());
    expect(onFiltersApply).toHaveBeenCalledWith(expect.objectContaining({ direction: "all", hasAttachment: "all" }));

    await act(async () => root?.unmount());
    root = undefined;
    onFiltersApply.mockClear();
    await renderSearch({
      context: createEmptyMailSearchContext({
        query: "预算",
        filters: { ...DEFAULT_MAIL_SEARCH_FILTERS },
      }),
      results: [],
      total: 0,
      onFiltersApply,
    });
    expect(Array.from(container?.querySelectorAll("button") || []).some((button) => button.textContent?.trim() === "改搜全部邮件")).toBe(false);
  });

  it("renders the single-row token filter bar with scope token and accurate numeric filter count", async () => {
    await renderSearch({
      context: createEmptyMailSearchContext({ query: "项目" }),
    });
    expect(container?.querySelector("[data-testid='search-token-bar']")).not.toBeNull();
    expect(container?.querySelector("[data-testid='search-scope-token']")?.textContent).toContain("范围：全部邮件（不含垃圾邮件）");
    expect(container?.querySelector(".search-view__add-filter-btn")?.textContent?.trim()).toBe("+ 添加筛选");

    await act(async () => root?.unmount());
    root = undefined;
    await renderSearch({
      context: createEmptyMailSearchContext({
        query: "项目",
        filters: { ...DEFAULT_MAIL_SEARCH_FILTERS, hasAttachment: "true", level: "P0" },
      }),
    });
    expect(container?.querySelector(".search-view__add-filter-btn")?.textContent?.trim()).toBe("筛选 (2)");
    expect(container?.textContent).not.toContain("筛选(true)");
  });

  it("passes the search query into MailDetail for right-pane keyword highlighting", async () => {
    await renderSearch({
      context: createEmptyMailSearchContext({ query: "预算" }),
      selectedEmailId: 42,
      results: [
        {
          id: 42,
          subject: "年度预算复核",
          from_name: "李敏",
          from_addr: "limin@example.com",
          date: "2026-12-30T10:00:00+08:00",
          direction: "inbound",
          is_read: 1,
          snippet: "附上最新预算说明。",
        },
      ],
      total: 1,
    });

    const detail = container?.querySelector<HTMLElement>('[data-testid="mock-mail-detail"]');
    expect(detail?.getAttribute("data-highlight-query")).toBe("预算");
  });

  it("offers a one-click include-spam rescue button in zero-result state only when spam is excluded", async () => {
    const onFiltersApply = vi.fn();
    await renderSearch({
      context: createEmptyMailSearchContext({ query: "找不到关键词" }),
      results: [],
      total: 0,
      onFiltersApply,
    });

    const rescueBtn = container?.querySelector<HTMLButtonElement>('[data-testid="search-include-spam-btn"]');
    expect(rescueBtn).not.toBeNull();
    expect(rescueBtn?.textContent).toBe("在垃圾邮件中继续搜索");
    await act(async () => {
      rescueBtn?.click();
    });
    expect(onFiltersApply).toHaveBeenCalledWith(
      expect.objectContaining({ direction: "inbound", triageState: "spam", includeSpam: false }),
    );

    await act(async () => root?.unmount());
    root = undefined;
    await renderSearch({
      context: createEmptyMailSearchContext({
        query: "找不到关键词",
        filters: { ...DEFAULT_MAIL_SEARCH_FILTERS, includeSpam: true },
      }),
      results: [],
      total: 0,
      onFiltersApply,
    });
    expect(container?.querySelector('[data-testid="search-include-spam-btn"]')).toBeNull();

    await act(async () => root?.unmount());
    root = undefined;
    await renderSearch({
      context: createEmptyMailSearchContext({
        query: "找不到关键词",
        filters: { ...DEFAULT_MAIL_SEARCH_FILTERS, direction: "inbound", triageState: "spam" },
      }),
      results: [],
      total: 0,
      onFiltersApply,
    });
    expect(container?.querySelector('[data-testid="search-include-spam-btn"]')).toBeNull();
    expect(container?.querySelector('[data-testid="search-scope-token"]')?.textContent).toBe("范围：收件（仅垃圾邮件）");
  });

  it("always narrows to inbound spam across conflicting triageState, level, and outbound scopes", async () => {
    const onFiltersApply = vi.fn();

    for (const [query, filters] of [
      ["报表", { ...DEFAULT_MAIL_SEARCH_FILTERS, triageState: "open" as const }],
      ["", { ...DEFAULT_MAIL_SEARCH_FILTERS, triageState: "open" as const }],
      ["通知", { ...DEFAULT_MAIL_SEARCH_FILTERS, direction: "outbound" as const }],
      ["告警", { ...DEFAULT_MAIL_SEARCH_FILTERS, level: "P0" as const }],
      ["周报", { ...DEFAULT_MAIL_SEARCH_FILTERS, level: "P1" as const }],
    ] as const) {
      await renderSearch({
        context: createEmptyMailSearchContext({ query, filters }),
        results: [],
        total: 0,
        onFiltersApply,
      });
      await act(async () => {
        container?.querySelector<HTMLButtonElement>('[data-testid="search-include-spam-btn"]')?.click();
      });
      expect(onFiltersApply).toHaveBeenLastCalledWith(
        expect.objectContaining({ direction: "inbound", level: "all", triageState: "spam", includeSpam: false }),
      );
      await act(async () => root?.unmount());
      root = undefined;
    }
  });

  it("aligns scope wording, filter chips, checkbox state, and empty-state actions with backend spam SQL semantics", async () => {
    const onFiltersApply = vi.fn();

    // Outbound cannot contain spam; UI must report exclusion, suppress conflicting chip, and offer spam rescue
    await renderSearch({
      context: createEmptyMailSearchContext({
        query: "合同",
        filters: { ...DEFAULT_MAIL_SEARCH_FILTERS, direction: "outbound", includeSpam: true },
      }),
      results: [],
      total: 0,
      onFiltersApply,
    });
    expect(container?.querySelector('[data-testid="search-scope-token"]')?.textContent).toBe("范围：发件（不含垃圾邮件）");
    expect(container?.textContent).not.toContain("包含垃圾邮件");
    expect(container?.querySelector('[data-testid="search-include-spam-btn"]')).not.toBeNull();
    await act(async () => {
      container?.querySelector<HTMLButtonElement>(".search-view__add-filter-btn")?.click();
    });
    const outboundCheckbox = container?.querySelector<HTMLInputElement>('input[name="includeSpam"]');
    expect(outboundCheckbox?.disabled).toBe(true);
    expect(outboundCheckbox?.checked).toBe(false);
    expect(outboundCheckbox?.getAttribute("aria-describedby")).toBe("search-include-spam-hint");
    expect(container?.querySelector("#search-include-spam-hint")?.textContent).toBe("发件范围不含垃圾邮件");
    expect(outboundCheckbox?.closest("label")?.className).toContain("search-view__filter-checkbox--disabled");
    // Outbound drawer disables the spam triage option so impossible outbound+spam cannot be submitted
    const outboundSpamOption = container?.querySelector<HTMLOptionElement>('select[name="triageState"] option[value="spam"]');
    expect(outboundSpamOption?.disabled).toBe(true);
    // Applying filters while outbound has stale includeSpam=true strips it cleanly
    const applyOutboundBtn = Array.from(container?.querySelectorAll("button") || []).find((b) => b.textContent?.trim() === "应用筛选");
    await act(async () => { applyOutboundBtn?.click(); });
    expect(onFiltersApply).toHaveBeenLastCalledWith(
      expect.objectContaining({ direction: "outbound", includeSpam: false }),
    );
    // Clicking "改搜全部邮件" from outbound with stale includeSpam=true must NOT resurrect includeSpam
    const broadenFromOutbound = Array.from(container?.querySelectorAll("button") || []).find((b) => b.textContent?.trim() === "改搜全部邮件");
    await act(async () => { broadenFromOutbound?.click(); });
    expect(onFiltersApply).toHaveBeenLastCalledWith(
      expect.objectContaining({ direction: "all", includeSpam: false }),
    );

    // Non-all triageState overrides includeSpam on the server; UI must still reflect exclusion, suppress chip, disable checkbox, and offer spam rescue
    await act(async () => root?.unmount());
    root = undefined;
    await renderSearch({
      context: createEmptyMailSearchContext({
        query: "合同",
        filters: { ...DEFAULT_MAIL_SEARCH_FILTERS, triageState: "open", includeSpam: true },
      }),
      results: [],
      total: 0,
      onFiltersApply,
    });
    expect(container?.querySelector('[data-testid="search-scope-token"]')?.textContent).toBe("范围：全部邮件（不含垃圾邮件）");
    expect(container?.textContent).not.toContain("包含垃圾邮件");
    expect(container?.querySelector('[data-testid="search-include-spam-btn"]')).not.toBeNull();
    // Removing 待处理 chip must NOT resurrect hidden legacy includeSpam=true
    await act(async () => {
      container?.querySelector<HTMLButtonElement>('button[aria-label="移除待处理"]')?.click();
    });
    expect(onFiltersApply).toHaveBeenLastCalledWith(
      expect.objectContaining({ triageState: "all", includeSpam: false }),
    );
    await act(async () => {
      container?.querySelector<HTMLButtonElement>(".search-view__add-filter-btn")?.click();
    });
    const triageCheckbox = container?.querySelector<HTMLInputElement>('input[name="includeSpam"]');
    expect(triageCheckbox?.disabled).toBe(true);
    expect(triageCheckbox?.checked).toBe(false);
    expect(container?.querySelector("#search-include-spam-hint")?.textContent).toBe("仅处置状态为全部时可用");
    // Switching triageState from open back to all inside drawer keeps includeSpam unchecked (no resurrection)
    const triageSelect = container?.querySelector<HTMLSelectElement>('select[name="triageState"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(triageSelect, "all");
      triageSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(triageCheckbox?.disabled).toBe(false);
    expect(triageCheckbox?.checked).toBe(false);
    // Checking includeSpam, switching to open, and switching back to all keeps includeSpam cleared
    await act(async () => {
      triageCheckbox?.click();
    });
    expect(triageCheckbox?.checked).toBe(true);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(triageSelect, "open");
      triageSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(triageCheckbox?.disabled).toBe(true);
    expect(triageCheckbox?.checked).toBe(false);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(triageSelect, "all");
      triageSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(triageCheckbox?.checked).toBe(false);
    // Selecting spam under direction=all coerces to inbound + triageState=spam + includeSpam=false on apply
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(triageSelect, "spam");
      triageSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const applySpamBtn = Array.from(container?.querySelectorAll("button") || []).find((b) => b.textContent?.trim() === "应用筛选");
    await act(async () => { applySpamBtn?.click(); });
    expect(onFiltersApply).toHaveBeenLastCalledWith(
      expect.objectContaining({ direction: "inbound", triageState: "spam", includeSpam: false }),
    );

    // Spam empty state with a keyword and stale includeSpam=true: "改搜全部邮件" resets both triageState and includeSpam
    await act(async () => root?.unmount());
    root = undefined;
    await renderSearch({
      context: createEmptyMailSearchContext({
        query: "合同",
        filters: { ...DEFAULT_MAIL_SEARCH_FILTERS, direction: "inbound", triageState: "spam", includeSpam: true },
      }),
      results: [],
      total: 0,
      onFiltersApply,
    });
    const broadenBtn = Array.from(container?.querySelectorAll("button") || []).find((b) => b.textContent?.trim() === "改搜全部邮件");
    expect(broadenBtn).toBeDefined();
    await act(async () => {
      broadenBtn?.click();
    });
    expect(onFiltersApply).toHaveBeenLastCalledWith(
      expect.objectContaining({ direction: "all", triageState: "all", includeSpam: false }),
    );

    // Spam empty state with no keyword or other filters: hide "改搜全部邮件" so it cannot collapse to an empty search
    await act(async () => root?.unmount());
    root = undefined;
    await renderSearch({
      context: createEmptyMailSearchContext({
        query: "",
        filters: { ...DEFAULT_MAIL_SEARCH_FILTERS, direction: "inbound", triageState: "spam" },
      }),
      results: [],
      total: 0,
      onFiltersApply,
    });
    expect(Array.from(container?.querySelectorAll("button") || []).some((b) => b.textContent?.trim() === "改搜全部邮件")).toBe(false);
  });

  it("renders bulk-select toggle in result count row and toggles mail-list--batch-active", async () => {
    const onToggleBulkSelect = vi.fn();
    const mailItem = {
      id: 901,
      subject: "测试搜索邮件",
      from_name: "张明",
      from_addr: "zhang@example.com",
      direction: "inbound" as const,
      date: "2027-01-01T09:00:00+08:00",
      is_read: 1,
    };
    await renderSearch({
      context: createEmptyMailSearchContext({ query: "测试" }),
      results: [mailItem],
      total: 1,
      bulkSelectOpen: false,
      onToggleBulkSelect,
    });
    const toggle = container?.querySelector<HTMLButtonElement>('.search-view__result-count [data-testid="mailbox-bulk-select-toggle"]');
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute("aria-pressed")).toBe("false");
    expect(container?.querySelector("ul.mail-list")?.classList.contains("mail-list--batch-active")).toBe(false);
    await act(async () => { toggle?.click(); });
    expect(onToggleBulkSelect).toHaveBeenCalledTimes(1);

    await act(async () => root?.unmount());
    root = undefined;
    await renderSearch({
      context: createEmptyMailSearchContext({ query: "测试" }),
      results: [mailItem],
      total: 1,
      bulkSelectOpen: true,
      onToggleBulkSelect,
    });
    expect(container?.querySelector('.search-view__result-count [data-testid="mailbox-bulk-select-toggle"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(container?.querySelector("ul.mail-list")?.classList.contains("mail-list--batch-active")).toBe(true);

    // Outbound search and loading empty state hide the bulk-select toggle
    await act(async () => root?.unmount());
    root = undefined;
    await renderSearch({
      context: createEmptyMailSearchContext({
        query: "测试",
        filters: { ...DEFAULT_MAIL_SEARCH_FILTERS, direction: "outbound" },
      }),
      results: [{ ...mailItem, direction: "outbound" as const }],
      total: 1,
      bulkSelectOpen: false,
      onToggleBulkSelect,
    });
    expect(container?.querySelector('[data-testid="mailbox-bulk-select-toggle"]')).toBeNull();

    await act(async () => root?.unmount());
    root = undefined;
    await renderSearch({
      context: createEmptyMailSearchContext({ query: "测试" }),
      results: [],
      total: 0,
      loading: true,
      bulkSelectOpen: false,
      onToggleBulkSelect,
    });
    expect(container?.querySelector('[data-testid="mailbox-bulk-select-toggle"]')).toBeNull();

    // Mixed direction="all" results containing ONLY outbound items suppress all bulk surfaces
    await act(async () => root?.unmount());
    root = undefined;
    await renderSearch({
      context: createEmptyMailSearchContext({ query: "测试" }),
      results: [{ ...mailItem, direction: "outbound" as const }],
      total: 1,
      bulkSelectOpen: true,
      selectionBar: <div data-testid="sel-bar" />,
      batchBar: <div data-testid="bat-bar" />,
      onToggleBulkSelect,
    });
    expect(container?.querySelector('[data-testid="mailbox-bulk-select-toggle"]')).toBeNull();
    expect(container?.querySelector('[data-testid="sel-bar"]')).toBeNull();
    expect(container?.querySelector('[data-testid="bat-bar"]')).toBeNull();
    expect(container?.querySelector("ul.mail-list")?.classList.contains("mail-list--batch-active")).toBe(false);

    // Error state on stale results suppresses bulk toggle, selectionBar, and batch-active
    await act(async () => root?.unmount());
    root = undefined;
    await renderSearch({
      context: createEmptyMailSearchContext({ query: "测试" }),
      results: [mailItem],
      total: 1,
      error: "请求失败",
      bulkSelectOpen: true,
      selectionBar: <div data-testid="sel-bar" />,
      batchBar: <div data-testid="bat-bar" />,
      onToggleBulkSelect,
    });
    expect(container?.querySelector('[data-testid="mailbox-bulk-select-toggle"]')).toBeNull();
    expect(container?.querySelector('[data-testid="sel-bar"]')).toBeNull();
    expect(container?.querySelector('[data-testid="bat-bar"]')).toBeNull();
    expect(container?.querySelector("ul.mail-list")?.classList.contains("mail-list--batch-active")).toBe(false);
  });
});
