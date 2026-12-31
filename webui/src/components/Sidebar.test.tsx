import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Sidebar } from "./Sidebar";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

function baseProps(overrides: Partial<React.ComponentProps<typeof Sidebar>> = {}): React.ComponentProps<typeof Sidebar> {
  return {
    view: "search",
    folder: "inbound",
    dashboard: null,
    isCollapsed: false,
    onToggleCollapse: vi.fn(),
    onNavigateToday: vi.fn(),
    onNavigateMail: vi.fn(),
    onNavigateCompose: vi.fn(),
    onNavigateMailDrafts: vi.fn(),
    onNavigateActions: vi.fn(),
    onNavigateWorkspace: vi.fn(),
    ...overrides,
  };
}

function renderSidebar(overrides: Partial<React.ComponentProps<typeof Sidebar>> = {}) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  return act(async () => {
    root?.render(<Sidebar {...baseProps(overrides)} />);
  });
}

describe("Sidebar", () => {
  it("separates the human compose CTA from the flat destination list without any legacy drawer toggle", async () => {
    await renderSidebar();
    const nav = container?.querySelector("nav");
    const buttons = Array.from(nav?.querySelectorAll("button") || []);
    const compose = nav?.querySelector('[data-testid="sidebar-compose"]');

    expect(compose).not.toBeNull();
    expect(compose?.className).toContain("btn-secondary");
    expect(compose?.className).not.toContain("btn-primary");
    expect(buttons.findIndex((button) => button.dataset.testid === "sidebar-compose")).toBeLessThan(
      buttons.findIndex((button) => button.textContent?.includes("今日")),
    );
    expect(nav?.textContent).not.toContain("搜索");
    expect(nav?.querySelector('[data-testid="sidebar-more-toggle"]')).toBeNull();
    expect(nav?.querySelector(".sidebar-more-drawer")).toBeNull();
    expect(nav?.querySelector(".sidebar-more-popover")).toBeNull();
    expect(nav?.querySelectorAll("[aria-haspopup]")).toHaveLength(0);
  });

  it("keeps the collapsed compose action named and discoverable", async () => {
    await renderSidebar({ isCollapsed: true });
    const compose = container?.querySelector<HTMLButtonElement>('[data-testid="sidebar-compose"]');

    expect(compose?.getAttribute("aria-label")).toBe("写邮件");
    expect(compose?.getAttribute("title")).toBe("写邮件 (⌘N)");
  });

  it("shows unread indicator only when there are unread emails in collapsed mode", async () => {
    await renderSidebar({
      isCollapsed: true,
      dashboard: {
        total: 10,
        unreadTotal: 0,
        byDirection: [
          { direction: "inbound", cnt: 10, unread_cnt: 0 },
          { direction: "outbound", cnt: 5, unread_cnt: 0 },
        ],
      },
    });
    expect(container?.querySelector(".sidebar-nav__unread-indicator--inbound")).toBeNull();
    expect(container?.querySelector(".sidebar-nav__unread-indicator--outbound")).toBeNull();

    await act(async () => {
      root?.render(
        <Sidebar
          {...baseProps({
            isCollapsed: true,
            dashboard: {
              total: 10,
              unreadTotal: 2,
              byDirection: [
                { direction: "inbound", cnt: 10, unread_cnt: 2 },
                { direction: "outbound", cnt: 5, unread_cnt: 0 },
              ],
            },
          })}
        />,
      );
    });
    const inboundDot = container?.querySelector(".sidebar-nav__unread-indicator--inbound");
    expect(inboundDot).not.toBeNull();
    expect(inboundDot?.getAttribute("title")).toBe("未读 2 封");
    expect(container?.querySelector(".sidebar-nav__unread-indicator--outbound")).toBeNull();
  });

  it("renders spam as a unified primary destination item inside the semantic nav list", async () => {
    const onNavigateSpam = vi.fn();
    await renderSidebar({
      view: "mail",
      folder: "inbound",
      triageFilter: "spam",
      onNavigateSpam,
      dashboard: {
        total: 15,
        unreadTotal: 3,
        spamCount: 4,
        spamUnread: 1,
        byDirection: [{ direction: "inbound", cnt: 15, unread_cnt: 3 }],
      },
    });

    const navList = container?.querySelector("ul.sidebar-nav__list");
    expect(navList).not.toBeNull();
    const listItems = Array.from(navList?.querySelectorAll(":scope > li.sidebar-nav__list-item") || []);
    expect(listItems).toHaveLength(7);
    expect(navList?.querySelector(".sidebar-destination-divider")).toBeNull();

    const navButtons = listItems.map((li) => li.querySelector<HTMLButtonElement>("button.sidebar-nav__item"));
    for (const btn of navButtons) {
      expect(btn).not.toBeNull();
      expect(btn?.className).not.toContain("sidebar-nav__item--secondary");
      const icon = btn?.querySelector(".sidebar-nav__item-content > svg");
      expect(icon?.getAttribute("width")).toBe("16");
      expect(icon?.getAttribute("height")).toBe("16");
      expect(icon?.getAttribute("stroke-width")).toBe("2");
    }

    const spamButton = container?.querySelector<HTMLButtonElement>('[data-testid="sidebar-spam-item"]');
    expect(spamButton).not.toBeNull();
    expect(spamButton?.className).toContain("sidebar-nav__item--active");
    expect(spamButton?.className).not.toContain("sidebar-nav__item--secondary");
    expect(spamButton?.getAttribute("aria-current")).toBe("page");
    expect(spamButton?.getAttribute("title")).toBeNull();
    expect(spamButton?.textContent).toContain("垃圾邮件");
    const spamBadge = spamButton?.querySelector(":scope > .sidebar-nav__badge");
    expect(spamBadge?.textContent).toBe("4");
    expect(spamBadge?.className).toBe("sidebar-nav__badge");
    expect(container?.querySelector(".sidebar-more-drawer")).toBeNull();
    expect(container?.textContent).not.toContain("优先级规则");
    expect(container?.textContent).not.toContain("收件人保护");
    expect(container?.textContent).not.toContain("管理与支持");

    spamButton?.click();
    expect(onNavigateSpam).toHaveBeenCalledTimes(1);

    const inboxButton = Array.from(container?.querySelectorAll("button") || []).find((b) =>
      b.textContent?.includes("收件箱"),
    );
    expect(inboxButton?.className).not.toContain("sidebar-nav__item--active");

    await act(async () => {
      root?.render(
        <Sidebar
          {...baseProps({
            isCollapsed: true,
            view: "mail",
            folder: "inbound",
            triageFilter: "spam",
            onNavigateSpam,
            dashboard: {
              total: 15,
              unreadTotal: 3,
              spamCount: 4,
              spamUnread: 1,
              byDirection: [{ direction: "inbound", cnt: 15, unread_cnt: 3 }],
            },
          })}
        />,
      );
    });
    const collapsedSpam = container?.querySelector<HTMLButtonElement>('[data-testid="sidebar-spam-item"]');
    expect(collapsedSpam?.children).toHaveLength(1);
    expect(collapsedSpam?.children[0]?.className).toBe("sidebar-nav__item-content");
    expect(collapsedSpam?.querySelector(".sidebar-nav__unread-indicator--outbound")).not.toBeNull();
    expect(collapsedSpam?.getAttribute("title")).toBe("垃圾邮件 (4)");
    expect(collapsedSpam?.getAttribute("aria-label")).toBe("垃圾邮件（4 封）");
  });

  it("shows awaiting drafts badge in expanded mode and indicator in collapsed mode", async () => {
    await renderSidebar({
      view: "mail",
      dashboard: { total: 10, unreadTotal: 0, awaitingDraftsCount: 3 },
    });
    const awaitingBadge = container?.querySelector(".sidebar-nav__badge--awaiting");
    expect(awaitingBadge?.textContent).toBe("3 待确认");
    expect(awaitingBadge?.closest("button")?.getAttribute("aria-label")).toBe("草稿箱，3 封待确认");

    await act(async () => {
      root?.render(
        <Sidebar
          {...baseProps({
            view: "mail",
            isCollapsed: true,
            dashboard: { total: 10, unreadTotal: 0, awaitingDraftsCount: 2 },
          })}
        />,
      );
    });
    const draftDot = container?.querySelector(".sidebar-nav__unread-indicator--drafts");
    expect(draftDot).not.toBeNull();
    expect(draftDot?.closest("button")?.getAttribute("aria-label")).toBe("草稿箱，2 封待确认");
  });

  it("shows today focus badge and overdue alert styling when counts exist", async () => {
    await renderSidebar({
      dashboard: { total: 10, unreadTotal: 0, todayFocusCount: 4, todayOverdueCount: 2 },
    });
    const todayBtn = Array.from(container!.querySelectorAll("button")).find((b) => b.textContent?.includes("今日"));
    expect(todayBtn?.textContent).toContain("4");
    expect(todayBtn?.querySelector(".sidebar-nav__badge--alert")).not.toBeNull();

    await act(async () => {
      root?.render(
        <Sidebar
          {...baseProps({
            isCollapsed: true,
            dashboard: { total: 10, unreadTotal: 0, todayFocusCount: 3, todayOverdueCount: 0 },
          })}
        />,
      );
    });
    const collapsedToday = Array.from(container!.querySelectorAll("button")).find((b) =>
      b.getAttribute("title")?.includes("今日工作台"),
    );
    expect(collapsedToday?.getAttribute("title")).toBe("今日工作台 (3)");
    expect(collapsedToday?.querySelector(".sidebar-nav__unread-indicator--inbound")).not.toBeNull();
  });

  it("collapses footer into a single gear icon with status/update dot and zero duplicate settings icons", async () => {
    const onOpenSettings = vi.fn();
    await renderSidebar({
      isCollapsed: true,
      view: "today",
      onOpenSettings,
      onOpenStatus: vi.fn(),
      health: { sessionState: "needs_action" },
      dashboard: {
        total: 20,
        unreadTotal: 4,
        spamUnread: 1,
        byDirection: [
          { direction: "inbound", cnt: 15, unread_cnt: 4 },
          { direction: "outbound", cnt: 5, unread_cnt: 0 },
        ],
      },
    });

    const footerButtons = container!.querySelectorAll(".sidebar-nav__footer button");
    expect(footerButtons).toHaveLength(1);
    const settingsBtn = container!.querySelector<HTMLButtonElement>('[data-testid="sidebar-settings-trigger"]')!;
    expect(settingsBtn).not.toBeNull();
    expect(settingsBtn.classList.contains("sidebar-hub__settings-trigger--collapsed")).toBe(true);
    expect(settingsBtn.querySelector(".sidebar-hub__status-dot--error")).not.toBeNull();
    expect(container!.querySelector('[data-testid="sidebar-sync-status"]')).toBeNull();
    expect(container!.querySelector('[data-testid="sidebar-more-toggle"]')).toBeNull();

    await act(async () => {
      settingsBtn.click();
    });
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    const inboxBtn = Array.from(container!.querySelectorAll("button")).find((b) =>
      b.getAttribute("title")?.startsWith("收件箱"),
    );
    expect(inboxBtn?.getAttribute("title")).toBe("收件箱 (4 未读)");
  });

  it("renders direct sync status trigger and settings gear trigger in expanded footer", async () => {
    const onOpenStatus = vi.fn();
    const onOpenSettings = vi.fn();
    const twoMinutesAgo = new Date(Date.now() - 2 * 60_000).toISOString();

    await renderSidebar({
      view: "settings",
      onOpenStatus,
      onOpenSettings,
      health: {
        sessionState: "healthy",
        sync: { inbound: { last_success_at: twoMinutesAgo, failed: false } },
      },
      updateBadge: { kind: "available", version: "2.4.0" },
    });

    const statusBtn = container!.querySelector<HTMLButtonElement>('[data-testid="sidebar-sync-status"]')!;
    const settingsBtn = container!.querySelector<HTMLButtonElement>('[data-testid="sidebar-settings-trigger"]')!;
    expect(statusBtn.textContent).toContain("已同步 · 2 分钟前");
    expect(statusBtn.getAttribute("aria-label")).toContain("账户与同步");
    expect(statusBtn.querySelector(".sidebar-hub__status-dot--healthy")).not.toBeNull();
    expect(settingsBtn.getAttribute("aria-current")).toBe("page");
    // Web/CLI expanded footer already shows #software-update-trigger; gear dot is desktop-only.
    expect(settingsBtn.querySelector(".sidebar-hub__update-dot")).toBeNull();

    await act(async () => {
      root?.render(
        <Sidebar
          {...baseProps({
            embedMode: "desktop",
            view: "settings",
            onOpenStatus,
            onOpenSettings,
            health: {
              sessionState: "healthy",
              sync: { inbound: { last_success_at: twoMinutesAgo, failed: false } },
            },
            updateBadge: { kind: "available", version: "2.4.0" },
          })}
        />,
      );
    });
    expect(
      container!.querySelector('[data-testid="sidebar-settings-trigger"] .sidebar-hub__update-dot'),
    ).not.toBeNull();

    await act(async () => {
      root?.render(
        <Sidebar
          {...baseProps({
            view: "settings",
            onOpenStatus,
            onOpenSettings,
            health: {
              sessionState: "healthy",
              sync: { inbound: { last_success_at: twoMinutesAgo, failed: false } },
            },
            updateBadge: { kind: "available", version: "2.4.0" },
          })}
        />,
      );
    });
    const webStatusBtn = container!.querySelector<HTMLButtonElement>('[data-testid="sidebar-sync-status"]')!;
    const webSettingsBtn = container!.querySelector<HTMLButtonElement>('[data-testid="sidebar-settings-trigger"]')!;

    await act(async () => {
      webStatusBtn.click();
      webSettingsBtn.click();
    });
    expect(onOpenStatus).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    await act(async () => {
      root?.render(<Sidebar {...baseProps({ onOpenStatus, syncRunning: true, health: { sessionState: "healthy" } })} />);
    });
    expect(container!.querySelector('[data-testid="sidebar-sync-status"]')?.textContent).toContain("同步中…");

    await act(async () => {
      root?.render(
        <Sidebar
          {...baseProps({ onOpenStatus, health: { sessionState: "healthy", sync: { inbound: { failed: true } } } })}
        />,
      );
    });
    expect(container!.querySelector('[data-testid="sidebar-sync-status"]')?.textContent).toContain("同步异常");

    await act(async () => {
      root?.render(
        <Sidebar
          {...baseProps({ onOpenStatus, health: { sessionState: "healthy" }, systemOverall: "stale" })}
        />,
      );
    });
    expect(container!.querySelector('[data-testid="sidebar-sync-status"]')?.textContent).toContain("部分待更新");

    await act(async () => {
      root?.render(<Sidebar {...baseProps({ onOpenStatus, health: { sessionState: "needs_action" } })} />);
    });
    expect(container!.querySelector('[data-testid="sidebar-sync-status"]')?.textContent).toContain("会话待重登");
  });

  it("mutes the compose button to secondary style while inside compose view", async () => {
    await renderSidebar({ view: "compose" });
    const compose = container?.querySelector<HTMLButtonElement>('[data-testid="sidebar-compose"]');
    expect(compose?.className).toContain("btn-secondary");
    expect(compose?.textContent).toContain("新建一封");
    expect(container?.querySelector(".sidebar-nav__topbar .brand-banner-silver")).toBeNull();
  });

  it("shows amber unverified delivery dot on Drafts and avoids conflicting sidebar-nav__header class on topbar", async () => {
    await renderSidebar({
      view: "today",
      dashboard: { total: 10, unreadTotal: 0, awaitingDraftsCount: 1 },
      unverifiedDeliveriesCount: 2,
    });
    const topbar = container?.querySelector(".sidebar-nav__topbar");
    expect(topbar).not.toBeNull();
    expect(topbar?.classList.contains("sidebar-nav__header")).toBe(false);
    expect(container?.querySelector(".sidebar-nav__collapse")?.getAttribute("title")).toContain("⌘\\");

    const dot = container?.querySelector(".sidebar-nav__unverified-dot");
    expect(dot?.closest("button")?.getAttribute("aria-label")).toBe("草稿箱，1 封待确认，2 封投递待核验");

    await act(async () => {
      root?.render(
        <Sidebar
          {...baseProps({
            view: "today",
            isCollapsed: true,
            dashboard: { total: 10, unreadTotal: 0, awaitingDraftsCount: 0 },
            unverifiedDeliveriesCount: 1,
          })}
        />,
      );
    });
    const collapsedDot = container?.querySelector(".sidebar-nav__unverified-dot--collapsed");
    expect(collapsedDot?.closest("button")?.getAttribute("aria-label")).toBe("草稿箱，1 封投递待核验");
  });

  it("highlights sidebar-sync-status as danger when session needs_action without rendering a duplicate CTA", async () => {
    const onOpenStatus = vi.fn();
    await renderSidebar({ onOpenStatus, health: { sessionState: "needs_action" } });
    expect(container!.querySelector('[data-testid="sidebar-session-relogin"]')).toBeNull();
    const syncBtn = container!.querySelector<HTMLButtonElement>('[data-testid="sidebar-sync-status"]');
    expect(syncBtn).not.toBeNull();
    expect(syncBtn?.classList.contains("sidebar-hub__status-trigger--danger")).toBe(true);
    expect(syncBtn?.textContent).toContain("会话待重登");
    await act(async () => {
      syncBtn?.click();
    });
    expect(onOpenStatus).toHaveBeenCalledTimes(1);

    await act(async () => {
      root?.render(<Sidebar {...baseProps({ onOpenStatus, health: { sessionState: "healthy" } })} />);
    });
    expect(container!.querySelector('[data-testid="sidebar-session-relogin"]')).toBeNull();
    expect(
      container!.querySelector('[data-testid="sidebar-sync-status"]')?.classList.contains("sidebar-hub__status-trigger--danger"),
    ).toBe(false);

    await act(async () => {
      root?.render(
        <Sidebar
          {...baseProps({
            onOpenStatus,
            health: { sessionState: "needs_action" },
            updateBadge: { kind: "available", version: "2.4.0" },
            isCollapsed: true,
          })}
        />,
      );
    });
    expect(container!.querySelector('[data-testid="sidebar-session-relogin"]')).toBeNull();
    const collapsedGear = container!.querySelector<HTMLButtonElement>('[data-testid="sidebar-settings-trigger"]');
    expect(collapsedGear?.getAttribute("aria-label")).toContain("需要重新登录");
    expect(collapsedGear?.getAttribute("aria-label")).toContain("2.4.0");
    expect(collapsedGear?.getAttribute("title")).toContain("需要重新登录");
    expect(collapsedGear?.getAttribute("title")).toContain("2.4.0");
  });
});
