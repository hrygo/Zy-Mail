import { act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { MailboxListPanel } from "./MailboxListPanel";

const indexCss = readFileSync(resolve(process.cwd(), "webui/src/index.css"), "utf8").replace(/\r\n/g, "\n");
const mailWorkspaceCss = readFileSync(resolve(process.cwd(), "webui/src/styles/mail-workspace.css"), "utf8").replace(/\r\n/g, "\n");
const paginationSource = readFileSync(resolve(process.cwd(), "webui/src/components/MailboxPagination.tsx"), "utf8");

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

test("restores scroll after a narrow pane becomes visible and does not rewind background updates", async () => {
  const onScrollTopChange = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const render = async (isVisible: boolean, page = 1) => act(async () => {
    root?.render(<MailboxListPanel
      folder="inbound" mode="mail" onModeChange={vi.fn()} levelFilter="all" onLevelChange={vi.fn()}
      page={page} pageCount={3} total={300} limit={100} onPageChange={vi.fn()} onLimitChange={vi.fn()}
      loading={false} error={null} onRetry={vi.fn()} onClearFilters={vi.fn()} hasRows
      initialScrollTop={220} isVisible={isVisible} onScrollTopChange={onScrollTopChange}
    ><div>邮件列表</div></MailboxListPanel>);
  });
  await render(false);
  const scroll = container.querySelector<HTMLDivElement>(".mailbox-list-scroll")!;
  expect(scroll.scrollTop).toBe(0);
  await render(true);
  expect(scroll.scrollTop).toBe(220);
  await act(() => { scroll.scrollTop = 390; scroll.dispatchEvent(new Event("scroll")); });
  expect(onScrollTopChange).toHaveBeenLastCalledWith(390);
  await render(true);
  expect(scroll.scrollTop).toBe(390);
  await render(true, 2);
  expect(scroll.scrollTop).toBe(0);
  expect(onScrollTopChange).toHaveBeenLastCalledWith(0);
});

test("renders shared mailbox controls, error recovery, and mode switch callbacks", async () => {
  const onModeChange = vi.fn();
  const onLevelChange = vi.fn();
  const onOpenGlobalSearch = vi.fn();
  const onPageChange = vi.fn();
  const onLimitChange = vi.fn();
  const onRetry = vi.fn();
  const onClearFilters = vi.fn();

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <MailboxListPanel
        folder="inbound"
        mode="thread"
        onModeChange={onModeChange}
        levelFilter="all"
        onLevelChange={onLevelChange}
        onOpenGlobalSearch={onOpenGlobalSearch}
        page={1}
        pageCount={2}
        total={3}
        limit={30}
        onPageChange={onPageChange}
        onLimitChange={onLimitChange}
        loading={false}
        error="无法加载会话"
        onRetry={onRetry}
        onClearFilters={onClearFilters}
        hasRows={false}
      >
        <div>rows</div>
      </MailboxListPanel>,
    );
  });

  expect(container.textContent).toContain("会话");
  expect(container.textContent).toContain("逐封");
  expect(container.textContent).toContain("共 3 个会话");
  expect(container.textContent).toContain("重新加载");

  const modeSwitch = container.querySelector(".mailbox-mode-switch");
  expect(modeSwitch?.getAttribute("role")).toBe("radiogroup");
  expect(modeSwitch?.closest(".mailbox-panel__title-row")).not.toBeNull();
  expect(modeSwitch?.querySelector(".mailbox-mode-switch__thumb")).not.toBeNull();

  const mailModeLabel = Array.from(container.querySelectorAll("label")).find((label) => label.textContent?.includes("逐封"));
  await act(async () => mailModeLabel?.click());
  expect(onModeChange).toHaveBeenCalledWith("mail");

  const retryButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("重新加载"));
  await act(async () => retryButton?.click());
  expect(onRetry).toHaveBeenCalledTimes(1);

  expect(container.querySelector(".mailbox-search-trigger")).toBeNull();

  const radios = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
  expect(radios).toHaveLength(2);
  expect(new Set(radios.map((radio) => radio.name)).size).toBe(1);
  expect(radios.find((radio) => radio.value === "thread")?.checked).toBe(true);
});

test("keeps existing rows visible beside retry feedback", async () => {
  const onRetry = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <MailboxListPanel
        folder="inbound"
        mode="thread"
        onModeChange={vi.fn()}
        levelFilter="all"
        onLevelChange={vi.fn()}
        onOpenGlobalSearch={vi.fn()}
        page={1}
        pageCount={1}
        total={1}
        limit={100}
        onPageChange={vi.fn()}
        onLimitChange={vi.fn()}
        loading={false}
        error="网络暂时不可用"
        onRetry={onRetry}
        onClearFilters={vi.fn()}
        hasRows
      >
        <div data-testid="retained-row">Retained row</div>
      </MailboxListPanel>,
    );
  });

  expect(container.querySelector("[data-testid='retained-row']")?.textContent).toBe("Retained row");
  expect(container.textContent).toContain("网络暂时不可用");
  const retryButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("重新加载"));
  expect(retryButton).toBeDefined();
  await act(async () => retryButton?.click());
  expect(onRetry).toHaveBeenCalledTimes(1);
});

test("shows compact updating feedback while retained rows refresh", async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <MailboxListPanel
        folder="inbound"
        mode="thread"
        onModeChange={vi.fn()}
        levelFilter="all"
        onLevelChange={vi.fn()}
        onOpenGlobalSearch={vi.fn()}
        page={1}
        pageCount={1}
        total={1}
        limit={100}
        onPageChange={vi.fn()}
        onLimitChange={vi.fn()}
        loading
        error={null}
        onRetry={vi.fn()}
        onClearFilters={vi.fn()}
        hasRows
      >
        <div data-testid="retained-row">Retained row</div>
      </MailboxListPanel>,
    );
  });

  expect(container.querySelector("[data-testid='retained-row']")?.textContent).toBe("Retained row");
  expect(container.querySelector(".mailbox-loading")?.textContent).toContain("正在更新列表");
});

test("renders initial loading skeletons before the first mailbox result", async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <MailboxListPanel
        folder="inbound"
        mode="thread"
        onModeChange={vi.fn()}
        levelFilter="all"
        onLevelChange={vi.fn()}
        onOpenGlobalSearch={vi.fn()}
        page={1}
        pageCount={1}
        total={0}
        limit={30}
        onPageChange={vi.fn()}
        onLimitChange={vi.fn()}
        loading
        error={null}
        onRetry={vi.fn()}
        onClearFilters={vi.fn()}
        hasRows={false}
      >
        <div data-testid="premature-rows">rows</div>
      </MailboxListPanel>,
    );
  });

  expect(container.querySelector(".mailbox-skeletons")).not.toBeNull();
  expect(container.querySelector("[data-testid='premature-rows']")).toBeNull();
});

test("renders a filtered empty state with a clear action", async () => {
  const onClearFilters = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <MailboxListPanel
        folder="inbound"
        mode="thread"
        onModeChange={vi.fn()}
        levelFilter="all"
        onLevelChange={vi.fn()}
        readStatusFilter="unread"
        onReadStatusChange={vi.fn()}
        onOpenGlobalSearch={vi.fn()}
        page={1}
        pageCount={1}
        total={0}
        limit={30}
        onPageChange={vi.fn()}
        onLimitChange={vi.fn()}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        onClearFilters={onClearFilters}
        hasRows={false}
      >
        <div>rows</div>
      </MailboxListPanel>,
    );
  });

  expect(container.textContent).toContain("暂无符合条件的会话");
  const clearButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("清除筛选"));
  expect(clearButton).toBeDefined();
  await act(async () => clearButton?.click());
  expect(onClearFilters).toHaveBeenCalledTimes(1);
});

test("keeps mailbox controls at the reviewed touch targets", () => {
  expect(indexCss).toMatch(/\.mailbox-search input,\n\.mailbox-level-filter select,\n\.mailbox-panel__footer select \{[\s\S]*?min-height: 36px;/);
  expect(indexCss).toMatch(/@media \(max-width: 760px\) \{[\s\S]*?\.mailbox-search input,\n\s+\.mailbox-level-filter select,\n\s+\.mailbox-panel__footer select \{[\s\S]*?min-height: 44px;/);
  expect(indexCss).toMatch(/\.mailbox-mode-switch__thumb[\s\S]*?transition/);
});

test("keeps title actions and the filter rail in stable two-row groups", async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <MailboxListPanel
        folder="outbound"
        mode="mail"
        onModeChange={vi.fn()}
        levelFilter="P1"
        onLevelChange={vi.fn()}
        readStatusFilter="unread"
        onReadStatusChange={vi.fn()}
        triageFilter="open"
        onTriageChange={vi.fn()}
        onOpenGlobalSearch={vi.fn()}
        page={1}
        pageCount={1}
        total={0}
        limit={100}
        onPageChange={vi.fn()}
        onLimitChange={vi.fn()}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        onClearFilters={vi.fn()}
        hasRows={false}
      >
        <div>rows</div>
      </MailboxListPanel>,
    );
  });

  const titleRow = container.querySelector(".mailbox-panel__title-row");
  const toolbar = container.querySelector(".mailbox-panel__toolbar");
  const filterStrip = toolbar?.querySelector(".mailbox-filter-strip");
  const inherit = toolbar?.querySelector(".mailbox-search-inherit");
  expect(titleRow?.querySelector(".mailbox-mode-switch")).not.toBeNull();
  expect(titleRow?.querySelector(".mailbox-search-trigger")).toBeNull();
  expect(filterStrip?.contains(inherit ?? null)).toBe(false);
  // Outbound mailbox hides unread & open triage chips, leaving only P0 active
  expect(filterStrip?.querySelector('[data-filter-chip="unread"]')).toBeNull();
  expect(filterStrip?.querySelector('[data-filter-chip="open"]')).toBeNull();
  expect(filterStrip?.querySelectorAll(".mailbox-filter-chip[aria-pressed='true']")).toHaveLength(1);
});

test("uses container-aware single-line toolbar and pagination rules", () => {
  expect(indexCss).toMatch(/\.mailbox-filter-strip\s*\{[^}]*overflow-x:\s*auto;/);
  expect(indexCss).toMatch(/\.mailbox-mode-switch__option > span\s*\{[^}]*white-space:\s*nowrap;/);
  expect(mailWorkspaceCss).toMatch(/\.mail-drafts-list\s*\{[^}]*container-name:\s*mailbox-list;/);

  const index420 = [...indexCss.matchAll(/@container mailbox-list \(max-width: 420px\) \{([\s\S]*?)\n\}/g)]
    .map((m) => m[1])
    .join("\n");
  const index380 = [...indexCss.matchAll(/@container mailbox-list \(max-width: 380px\) \{([\s\S]*?)\n\}/g)]
    .map((m) => m[1])
    .join("\n");
  const index310 = /@container mailbox-list \(max-width: 310px\) \{([\s\S]*?)\n\}/.exec(indexCss)?.[1] ?? "";

  expect(index420).toContain(".mailbox-filter-chip");
  expect(index420).toContain(".mailbox-panel__footer");
  expect(index380).toContain(".mailbox-panel__footer .mailbox-pagination__edge");
  expect(index380).toContain(".mailbox-search-inherit__label");
  expect(index380).toMatch(/display:\s*none;/);
  expect(index310).toContain(".mailbox-panel__footer .mailbox-pagination__range");
  expect(index310).toMatch(/display:\s*none;/);
  expect(paginationSource).not.toMatch(/\bstyle\s*=/);
});

test("scrolls only the newly activated filter chip into view within the horizontal rail", async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  const renderPanel = (levelFilter: string, readStatusFilter: string) => (
    <MailboxListPanel
      folder="inbound"
      mode="thread"
      onModeChange={vi.fn()}
      levelFilter={levelFilter}
      onLevelChange={vi.fn()}
      readStatusFilter={readStatusFilter}
      onReadStatusChange={vi.fn()}
      triageFilter="all"
      onTriageChange={vi.fn()}
      onOpenGlobalSearch={vi.fn()}
      page={1}
      pageCount={1}
      total={10}
      limit={30}
      onPageChange={vi.fn()}
      onLimitChange={vi.fn()}
      loading={false}
      error={null}
      onRetry={vi.fn()}
      onClearFilters={vi.fn()}
      hasRows
    >
      <div>rows</div>
    </MailboxListPanel>
  );

  await act(async () => {
    root?.render(renderPanel("all", "unread"));
  });

  const strip = container.querySelector<HTMLDivElement>(".mailbox-filter-strip")!;
  const p1Chip = strip.querySelector<HTMLButtonElement>('[data-filter-chip="P1"]')!;
  Object.defineProperty(strip, "clientWidth", { configurable: true, value: 160 });
  Object.defineProperty(strip, "scrollWidth", { configurable: true, value: 320 });
  Object.defineProperty(p1Chip, "offsetLeft", { configurable: true, value: 220 });
  Object.defineProperty(p1Chip, "offsetWidth", { configurable: true, value: 52 });
  strip.scrollLeft = 0;

  await act(async () => {
    root?.render(renderPanel("P1", "unread"));
  });

  expect(strip.scrollLeft).toBe(112);
});

test("supports direct page jump input on submit/blur", async () => {
  const onPageChange = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <MailboxListPanel
        folder="inbound"
        mode="thread"
        onModeChange={vi.fn()}
        levelFilter="all"
        onLevelChange={vi.fn()}
        onOpenGlobalSearch={vi.fn()}
        page={1}
        pageCount={10}
        total={300}
        limit={30}
        onPageChange={onPageChange}
        onLimitChange={vi.fn()}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        onClearFilters={vi.fn()}
        hasRows
      >
        <div>rows</div>
      </MailboxListPanel>,
    );
  });

  const pageInput = container.querySelector(".pagination-page-input") as HTMLInputElement;
  expect(pageInput).not.toBeNull();
  expect(pageInput.value).toBe("1");

  await act(async () => {
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    nativeSetter?.call(pageInput, "5");
    pageInput.dispatchEvent(new Event("input", { bubbles: true }));
    pageInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });

  expect(onPageChange).toHaveBeenCalledWith(5);
});

test("keeps the complete pagination controls visible for a two-page sent mailbox", async () => {
  const onPageChange = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <MailboxListPanel
        folder="outbound"
        mode="mail"
        onModeChange={vi.fn()}
        levelFilter="all"
        onLevelChange={vi.fn()}
        onOpenGlobalSearch={vi.fn()}
        page={1}
        pageCount={2}
        total={188}
        limit={100}
        onPageChange={onPageChange}
        onLimitChange={vi.fn()}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        onClearFilters={vi.fn()}
        hasRows
      >
        <div>rows</div>
      </MailboxListPanel>,
    );
  });

  const paginationButtons = Array.from(
    container.querySelectorAll<HTMLButtonElement>(".mailbox-pagination button"),
  );
  expect(paginationButtons.map((button) => button.getAttribute("aria-label"))).toEqual([
    "首页",
    "上一页",
    "下一页",
    "末页",
  ]);
  expect(paginationButtons.map((button) => button.disabled)).toEqual([true, true, false, false]);

  await act(async () => paginationButtons.at(-1)?.click());
  expect(onPageChange).toHaveBeenCalledWith(2);
});

test("keeps P0/P1 directly visible in outbound filter strip and uses thread unit in pagination", async () => {
  const onLevelChange = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <MailboxListPanel
        folder="outbound"
        mode="thread"
        onModeChange={vi.fn()}
        levelFilter="all"
        onLevelChange={onLevelChange}
        onOpenGlobalSearch={vi.fn()}
        page={1}
        pageCount={1}
        total={9}
        limit={100}
        onPageChange={vi.fn()}
        onLimitChange={vi.fn()}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        onClearFilters={vi.fn()}
        hasRows
      >
        <div>rows</div>
      </MailboxListPanel>,
    );
  });

  const p0Chip = container.querySelector('[data-filter-chip="P0"]');
  const p1Chip = container.querySelector('[data-filter-chip="P1"]');
  expect(p0Chip?.className).not.toContain("mailbox-filter-chip--secondary");
  expect(p1Chip?.className).not.toContain("mailbox-filter-chip--secondary");
  expect(container.querySelector(".mailbox-pagination__range")?.textContent).toContain("个会话");

  // P2 item exists in portaled FilterPopover and triggers onLevelChange("P2")
  const filterTrigger = container.querySelector<HTMLButtonElement>(".mailbox-filter-more-btn button, button[aria-haspopup='true']");
  expect(filterTrigger).not.toBeNull();
  await act(async () => filterTrigger!.click());
  const portalPanel = document.body.querySelector(".zy-filter-popover__panel--portal");
  expect(portalPanel).not.toBeNull();
  const p2Item = Array.from(portalPanel!.querySelectorAll<HTMLButtonElement>(".mailbox-filter-popover__item")).find((el) =>
    el.textContent?.includes("常规"),
  );
  expect(p2Item).toBeDefined();
  await act(async () => p2Item!.click());
  expect(onLevelChange).toHaveBeenCalledWith("P2");
});

test("isolates spam view filters, keeps triage=spam on all chip, and renders dedicated empty/notice states", async () => {
  const onTriageChange = vi.fn();
  const onReadStatusChange = vi.fn();
  const onLevelChange = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <MailboxListPanel
        folder="inbound"
        mode="thread"
        onModeChange={vi.fn()}
        levelFilter="P0"
        onLevelChange={onLevelChange}
        readStatusFilter="all"
        onReadStatusChange={onReadStatusChange}
        triageFilter="spam"
        onTriageChange={onTriageChange}
        onOpenGlobalSearch={vi.fn()}
        page={1}
        pageCount={1}
        total={0}
        limit={100}
        onPageChange={vi.fn()}
        onLimitChange={vi.fn()}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        onClearFilters={vi.fn()}
        hasRows={false}
      >
        <div>rows</div>
      </MailboxListPanel>,
    );
  });

  expect(container.querySelector(".mailbox-spam-notice")?.textContent).toContain("已安全隔离");
  expect(container.querySelector('[data-filter-chip="all"]')?.getAttribute("aria-pressed")).toBe("true");
  expect(container.querySelector('[data-filter-chip="unread"]')).not.toBeNull();
  expect(container.querySelector('[data-filter-chip="open"]')).toBeNull();
  expect(container.querySelector('[data-filter-chip="P0"]')).toBeNull();
  expect(container.querySelector('[data-filter-chip="P1"]')).toBeNull();
  expect(container.querySelector(".mailbox-filter-more-btn")).toBeNull();
  expect(container.textContent).toContain("垃圾邮件箱为空");
  expect(container.querySelector(".mailbox-state button")).toBeNull();

  await act(async () => {
    container!.querySelector<HTMLButtonElement>('[data-filter-chip="all"]')?.click();
  });
  expect(onTriageChange).not.toHaveBeenCalled();
  expect(onLevelChange).toHaveBeenCalledWith("all");
  expect(onReadStatusChange).toHaveBeenCalledWith("all");
});

test("uses human-readable 紧急 and 重要 quick-filter labels instead of P0/P1 codes", async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <MailboxListPanel
        folder="inbound"
        mode="mail"
        onModeChange={vi.fn()}
        levelFilter="all"
        onLevelChange={vi.fn()}
        onOpenGlobalSearch={vi.fn()}
        page={1}
        pageCount={1}
        total={2}
        limit={30}
        onPageChange={vi.fn()}
        onLimitChange={vi.fn()}
        loading={false}
        error={null}
        onRetry={vi.fn()}
        onClearFilters={vi.fn()}
        hasRows
      >
        <div>rows</div>
      </MailboxListPanel>,
    );
  });

  const p0Chip = container.querySelector('[data-filter-chip="P0"]');
  const p1Chip = container.querySelector('[data-filter-chip="P1"]');
  expect(p0Chip?.textContent?.trim()).toBe("紧急");
  expect(p1Chip?.textContent?.trim()).toBe("重要");
});
