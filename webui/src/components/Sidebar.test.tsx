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

function renderSidebar(isCollapsed = false) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  return act(async () => {
    root?.render(
      <Sidebar
        view="search"
        folder="inbound"
        dashboard={null}
        isCollapsed={isCollapsed}
        onToggleCollapse={vi.fn()}
        onNavigateToday={vi.fn()}
        onNavigateMail={vi.fn()}
        onNavigateCompose={vi.fn()}
        onNavigateMailDrafts={vi.fn()}
        onNavigateActions={vi.fn()}
        onNavigatePriorityRules={vi.fn()}
        onNavigateProtectedRecipients={vi.fn()}
        onNavigateJobs={vi.fn()}
        onNavigateWorkspace={vi.fn()}
      />,
    );
  });
}

describe("Sidebar", () => {
  it("separates the human compose CTA from the flat destination list", async () => {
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
    expect(nav?.querySelectorAll("[aria-haspopup]")).toHaveLength(0);
  });

  it("keeps the collapsed compose action named and discoverable", async () => {
    await renderSidebar(true);
    const compose = container?.querySelector<HTMLButtonElement>('[data-testid="sidebar-compose"]');

    expect(compose?.getAttribute("aria-label")).toBe("写邮件");
    expect(compose?.getAttribute("title")).toBe("写邮件 (⌘N)");
  });

  it("shows unread indicator only when there are unread emails in collapsed mode", async () => {
    // 1. When only total cnt > 0 but unread_cnt is 0
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <Sidebar
          view="search"
          folder="inbound"
          dashboard={{
            total: 10,
            unreadTotal: 0,
            byDirection: [
              { direction: "inbound", cnt: 10, unread_cnt: 0 },
              { direction: "outbound", cnt: 5, unread_cnt: 0 },
            ],
          }}
          isCollapsed={true}
          onToggleCollapse={vi.fn()}
          onNavigateToday={vi.fn()}
          onNavigateMail={vi.fn()}
          onNavigateCompose={vi.fn()}
          onNavigateMailDrafts={vi.fn()}
          onNavigateActions={vi.fn()}
          onNavigatePriorityRules={vi.fn()}
          onNavigateProtectedRecipients={vi.fn()}
          onNavigateJobs={vi.fn()}
          onNavigateWorkspace={vi.fn()}
        />,
      );
    });

    let inboundDot = container?.querySelector(".sidebar-nav__unread-indicator--inbound");
    let outboundDot = container?.querySelector(".sidebar-nav__unread-indicator--outbound");
    expect(inboundDot).toBeNull();
    expect(outboundDot).toBeNull();

    // 2. When inbound unread_cnt > 0
    await act(() => root?.unmount());
    container.remove();

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <Sidebar
          view="search"
          folder="inbound"
          dashboard={{
            total: 10,
            unreadTotal: 2,
            byDirection: [
              { direction: "inbound", cnt: 10, unread_cnt: 2 },
              { direction: "outbound", cnt: 5, unread_cnt: 0 },
            ],
          }}
          isCollapsed={true}
          onToggleCollapse={vi.fn()}
          onNavigateToday={vi.fn()}
          onNavigateMail={vi.fn()}
          onNavigateCompose={vi.fn()}
          onNavigateMailDrafts={vi.fn()}
          onNavigateActions={vi.fn()}
          onNavigatePriorityRules={vi.fn()}
          onNavigateProtectedRecipients={vi.fn()}
          onNavigateJobs={vi.fn()}
          onNavigateWorkspace={vi.fn()}
        />,
      );
    });

    inboundDot = container?.querySelector(".sidebar-nav__unread-indicator--inbound");
    outboundDot = container?.querySelector(".sidebar-nav__unread-indicator--outbound");
    expect(inboundDot).not.toBeNull();
    expect(inboundDot?.getAttribute("title")).toBe("未读 2 封");
    expect(outboundDot).toBeNull();
  });

  it("renders secondary section in an upward drawer under Settings & More toggle", async () => {
    const onNavigateSpam = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <Sidebar
          view="mail"
          folder="inbound"
          triageFilter="spam"
          dashboard={{
            total: 15,
            unreadTotal: 3,
            spamCount: 4,
            spamUnread: 1,
            byDirection: [{ direction: "inbound", cnt: 15, unread_cnt: 3 }],
          }}
          isCollapsed={false}
          onToggleCollapse={vi.fn()}
          onNavigateToday={vi.fn()}
          onNavigateMail={vi.fn()}
          onNavigateSpam={onNavigateSpam}
          onNavigateCompose={vi.fn()}
          onNavigateMailDrafts={vi.fn()}
          onNavigateActions={vi.fn()}
          onNavigatePriorityRules={vi.fn()}
          onNavigateProtectedRecipients={vi.fn()}
          onNavigateJobs={vi.fn()}
          onNavigateWorkspace={vi.fn()}
        />,
      );
    });

    // 1. Check divider and more container
    const divider = container?.querySelector(".sidebar-nav__divider");
    const moreContainer = container?.querySelector(".sidebar-more-container");
    const toggleButton = container?.querySelector<HTMLButtonElement>('[data-testid="sidebar-more-toggle"]');
    expect(divider).not.toBeNull();
    expect(moreContainer).not.toBeNull();
    expect(toggleButton).not.toBeNull();
    expect(toggleButton?.getAttribute("aria-label")).toContain("管理与支持");
    expect(toggleButton?.textContent).toContain("管理与支持");

    // Because triageFilter is spam, drawer is automatically open
    const drawer = container?.querySelector(".sidebar-more-drawer");
    expect(drawer).not.toBeNull();

    // 2. Check all 4 secondary items have secondary class
    const secondaryButtons = container?.querySelectorAll(".sidebar-nav__item--secondary");
    expect(secondaryButtons?.length).toBe(4);

    const buttonTexts = Array.from(secondaryButtons || []).map((b) => b.textContent?.trim());
    expect(buttonTexts.some((t) => t?.includes("垃圾邮件"))).toBe(true);
    expect(buttonTexts.some((t) => t?.includes("优先级规则"))).toBe(true);
    expect(buttonTexts.some((t) => t?.includes("收件人保护"))).toBe(true);
    expect(buttonTexts.some((t) => t?.includes("同步与状态"))).toBe(true);

    // 3. Check spam button has spam badge and is active
    const spamButton = Array.from(secondaryButtons || []).find((b) => b.textContent?.includes("垃圾邮件")) as HTMLButtonElement | undefined;
    expect(spamButton?.className).toContain("sidebar-nav__item--active");
    expect(spamButton?.textContent).toContain("4");

    // 4. Click spam button calls onNavigateSpam
    spamButton?.click();
    expect(onNavigateSpam).toHaveBeenCalled();

    // 5. Inbound is NOT active when triageFilter is spam
    const allButtons = container?.querySelectorAll("button");
    const inboxButton = Array.from(allButtons || []).find((b) => b.textContent?.includes("收件箱"));
    expect(inboxButton?.className).not.toContain("sidebar-nav__item--active");
  });

  it("toggles drawer open and closed in expanded sidebar", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <Sidebar
          view="mail"
          folder="inbound"
          triageFilter="all"
          dashboard={null}
          isCollapsed={false}
          onToggleCollapse={vi.fn()}
          onNavigateToday={vi.fn()}
          onNavigateMail={vi.fn()}
          onNavigateCompose={vi.fn()}
          onNavigateMailDrafts={vi.fn()}
          onNavigateActions={vi.fn()}
          onNavigatePriorityRules={vi.fn()}
          onNavigateProtectedRecipients={vi.fn()}
          onNavigateJobs={vi.fn()}
          onNavigateWorkspace={vi.fn()}
        />,
      );
    });

    const toggleButton = container?.querySelector<HTMLButtonElement>('[data-testid="sidebar-more-toggle"]');
    expect(toggleButton).not.toBeNull();
    // Default: drawer is closed
    expect(container?.querySelector(".sidebar-more-drawer")).toBeNull();

    // Click to open drawer
    await act(async () => {
      toggleButton?.click();
    });
    expect(container?.querySelector(".sidebar-more-drawer")).not.toBeNull();

    // Click to close drawer
    await act(async () => {
      toggleButton?.click();
    });
    expect(container?.querySelector(".sidebar-more-drawer")).toBeNull();
  });

  it("opens popover in collapsed mode and closes on backdrop click", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <Sidebar
          view="mail"
          folder="inbound"
          triageFilter="all"
          dashboard={null}
          isCollapsed={true}
          onToggleCollapse={vi.fn()}
          onNavigateToday={vi.fn()}
          onNavigateMail={vi.fn()}
          onNavigateCompose={vi.fn()}
          onNavigateMailDrafts={vi.fn()}
          onNavigateActions={vi.fn()}
          onNavigatePriorityRules={vi.fn()}
          onNavigateProtectedRecipients={vi.fn()}
          onNavigateJobs={vi.fn()}
          onNavigateWorkspace={vi.fn()}
        />,
      );
    });

    const toggleButton = container?.querySelector<HTMLButtonElement>('[data-testid="sidebar-more-toggle"]');
    expect(toggleButton).not.toBeNull();
    expect(container?.querySelector(".sidebar-more-popover")).toBeNull();

    // Click toggle in collapsed mode -> opens popover
    await act(async () => {
      toggleButton?.click();
    });
    expect(container?.querySelector(".sidebar-more-popover")).not.toBeNull();
    const backdrop = container?.querySelector<HTMLDivElement>(".sidebar-more-popover-backdrop");
    expect(backdrop).not.toBeNull();

    // Click backdrop closes popover
    await act(async () => {
      backdrop?.click();
    });
    expect(container?.querySelector(".sidebar-more-popover")).toBeNull();
  });

  it("shows awaiting drafts badge in expanded mode and indicator in collapsed mode", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    // 1. Expanded mode with awaiting drafts
    await act(async () => {
      root?.render(
        <Sidebar
          view="mail"
          folder="inbound"
          dashboard={{
            total: 10,
            unreadTotal: 0,
            awaitingDraftsCount: 3,
          }}
          isCollapsed={false}
          onToggleCollapse={vi.fn()}
          onNavigateToday={vi.fn()}
          onNavigateMail={vi.fn()}
          onNavigateCompose={vi.fn()}
          onNavigateMailDrafts={vi.fn()}
          onNavigateActions={vi.fn()}
          onNavigatePriorityRules={vi.fn()}
          onNavigateProtectedRecipients={vi.fn()}
          onNavigateJobs={vi.fn()}
          onNavigateWorkspace={vi.fn()}
        />,
      );
    });

    const awaitingBadge = container?.querySelector(".sidebar-nav__badge--awaiting");
    expect(awaitingBadge).not.toBeNull();
    expect(awaitingBadge?.textContent).toBe("3 待确认");
    expect(awaitingBadge?.closest("button")?.getAttribute("aria-label")).toBe("草稿箱，3 封待确认");

    // 2. Collapsed mode with awaiting drafts
    await act(() => root?.unmount());
    container.remove();

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <Sidebar
          view="mail"
          folder="inbound"
          dashboard={{
            total: 10,
            unreadTotal: 0,
            awaitingDraftsCount: 2,
          }}
          isCollapsed={true}
          onToggleCollapse={vi.fn()}
          onNavigateToday={vi.fn()}
          onNavigateMail={vi.fn()}
          onNavigateCompose={vi.fn()}
          onNavigateMailDrafts={vi.fn()}
          onNavigateActions={vi.fn()}
          onNavigatePriorityRules={vi.fn()}
          onNavigateProtectedRecipients={vi.fn()}
          onNavigateJobs={vi.fn()}
          onNavigateWorkspace={vi.fn()}
        />,
      );
    });

    const draftDot = container?.querySelector(".sidebar-nav__unread-indicator--drafts");
    expect(draftDot).not.toBeNull();
    expect(draftDot?.closest("button")?.getAttribute("aria-label")).toBe("草稿箱，2 封待确认");
  });

  it("shows today focus badge and overdue alert styling when counts exist", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <Sidebar
          view="search"
          folder="inbound"
          dashboard={{
            total: 10,
            unreadTotal: 0,
            todayFocusCount: 4,
            todayOverdueCount: 2,
          }}
          isCollapsed={false}
          onToggleCollapse={vi.fn()}
          onNavigateToday={vi.fn()}
          onNavigateMail={vi.fn()}
          onNavigateCompose={vi.fn()}
          onNavigateMailDrafts={vi.fn()}
          onNavigateActions={vi.fn()}
          onNavigatePriorityRules={vi.fn()}
          onNavigateProtectedRecipients={vi.fn()}
          onNavigateJobs={vi.fn()}
          onNavigateWorkspace={vi.fn()}
        />,
      );
    });

    const todayBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("今日"),
    );
    expect(todayBtn?.textContent).toContain("4");
    expect(todayBtn?.querySelector(".sidebar-nav__badge--alert")).not.toBeNull();

    await act(async () => {
      root?.render(
        <Sidebar
          view="search"
          folder="inbound"
          dashboard={{
            total: 10,
            unreadTotal: 0,
            todayFocusCount: 3,
            todayOverdueCount: 0,
          }}
          isCollapsed={true}
          onToggleCollapse={vi.fn()}
          onNavigateToday={vi.fn()}
          onNavigateMail={vi.fn()}
          onNavigateCompose={vi.fn()}
          onNavigateMailDrafts={vi.fn()}
          onNavigateActions={vi.fn()}
          onNavigatePriorityRules={vi.fn()}
          onNavigateProtectedRecipients={vi.fn()}
          onNavigateJobs={vi.fn()}
          onNavigateWorkspace={vi.fn()}
        />,
      );
    });

    const collapsedToday = Array.from(container.querySelectorAll("button")).find((b) =>
      b.getAttribute("title")?.includes("今日工作台"),
    );
    expect(collapsedToday?.getAttribute("title")).toBe("今日工作台 (3)");
    expect(collapsedToday?.querySelector(".sidebar-nav__unread-indicator--inbound")).not.toBeNull();
  });

  it("closes collapsed more popover on Escape, restores focus, and exposes unread count in collapsed inbox title", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <Sidebar
          view="mail"
          folder="inbound"
          dashboard={{
            total: 20,
            unreadTotal: 4,
            byDirection: [
              { direction: "inbound", cnt: 15, unread_cnt: 4 },
              { direction: "outbound", cnt: 5, unread_cnt: 0 },
            ],
          }}
          isCollapsed={true}
          onToggleCollapse={vi.fn()}
          onNavigateToday={vi.fn()}
          onNavigateMail={vi.fn()}
          onNavigateCompose={vi.fn()}
          onNavigateMailDrafts={vi.fn()}
          onNavigateActions={vi.fn()}
          onNavigatePriorityRules={vi.fn()}
          onNavigateProtectedRecipients={vi.fn()}
          onNavigateJobs={vi.fn()}
          onNavigateWorkspace={vi.fn()}
        />,
      );
    });

    const collapseBtn = container.querySelector<HTMLButtonElement>(".sidebar-nav__collapse");
    expect(collapseBtn?.getAttribute("aria-label")).toBe("展开导航");

    const inboxBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.getAttribute("title")?.startsWith("收件箱"),
    );
    expect(inboxBtn?.getAttribute("title")).toBe("收件箱 (4 未读)");

    const moreBtn = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-more-toggle"]');
    expect(moreBtn).not.toBeNull();

    await act(async () => {
      moreBtn?.click();
    });
    expect(container.querySelector(".sidebar-more-popover")).not.toBeNull();

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector(".sidebar-more-popover")).toBeNull();
    expect(document.activeElement).toBe(moreBtn);
  });

  it("fuses sync status and service health into unified Management & Support menu items without duplicate logs button or nested popovers", async () => {
    const onOpenStatus = vi.fn();
    const onNavigateJobs = vi.fn();
    const onSync = vi.fn();
    const recentIso = new Date(Date.now() - 30_000).toISOString();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <Sidebar
          view="today"
          folder="inbound"
          dashboard={{ total: 20, unreadTotal: 2, spamCount: 5 }}
          health={{
            sessionState: "healthy",
            sync: {
              inbound: { last_success_at: recentIso, failed: false },
            },
          }}
          syncRunning={false}
          activeJobType={null}
          onSync={onSync}
          onOpenStatus={onOpenStatus}
          onNavigateToday={vi.fn()}
          onNavigateMail={vi.fn()}
          onNavigateCompose={vi.fn()}
          onNavigateMailDrafts={vi.fn()}
          onNavigateActions={vi.fn()}
          onNavigatePriorityRules={vi.fn()}
          onNavigateProtectedRecipients={vi.fn()}
          onNavigateJobs={onNavigateJobs}
          onNavigateWorkspace={vi.fn()}
        />,
      );
    });

    // Collapsed by default: secondary items hidden, passive status dot visible on toggle
    expect(container.querySelector(".sidebar-more-drawer")).toBeNull();
    const moreToggle = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-more-toggle"]');
    expect(moreToggle?.querySelector(".sidebar-hub__status-dot--healthy")).not.toBeNull();

    // Expand Management & Support drawer
    await act(async () => {
      moreToggle?.click();
    });

    const drawer = container.querySelector(".sidebar-more-drawer");
    expect(drawer).not.toBeNull();
    // Duplicate >_ button and nested sync popover widget are removed
    expect(drawer?.querySelector('[aria-label="查看任务执行日志"]')).toBeNull();
    expect(drawer?.querySelector(".sync-status-widget")).toBeNull();
    expect(drawer?.querySelector(".sidebar-hub__group-divider")).not.toBeNull();

    const secondaryItems = drawer?.querySelectorAll<HTMLButtonElement>(".sidebar-nav__item--secondary");
    expect(secondaryItems?.length).toBe(4);

    const statusItem = drawer?.querySelector<HTMLButtonElement>('[data-testid="sidebar-status-item"]');
    expect(statusItem?.textContent).toContain("同步与状态");
    expect(statusItem?.querySelector(".sidebar-nav__badge--status-healthy")?.textContent).toContain("正常");
    await act(async () => {
      statusItem?.click();
    });
    expect(onOpenStatus).toHaveBeenCalledTimes(1);

    // Collapse again: all 4 items fold away completely
    await act(async () => {
      moreToggle?.click();
    });
    expect(container.querySelector(".sidebar-more-drawer")).toBeNull();
  });

  it("renders the same unified 4 items in collapsed popover and surfaces error state on toggle and status badge", async () => {
    const onOpenStatus = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <Sidebar
          view="today"
          folder="inbound"
          dashboard={null}
          health={{ sessionState: "needs_action" }}
          syncRunning={false}
          activeJobType={null}
          isCollapsed={true}
          onSync={vi.fn()}
          onOpenStatus={onOpenStatus}
          onNavigateToday={vi.fn()}
          onNavigateMail={vi.fn()}
          onNavigateCompose={vi.fn()}
          onNavigateMailDrafts={vi.fn()}
          onNavigateActions={vi.fn()}
          onNavigatePriorityRules={vi.fn()}
          onNavigateProtectedRecipients={vi.fn()}
          onNavigateJobs={vi.fn()}
          onNavigateWorkspace={vi.fn()}
        />,
      );
    });

    const moreToggle = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-more-toggle"]');
    expect(moreToggle?.querySelector(".sidebar-hub__status-dot--error")).not.toBeNull();

    await act(async () => {
      moreToggle?.click();
    });

    const popover = container.querySelector(".sidebar-more-popover");
    expect(popover).not.toBeNull();
    expect(popover?.querySelector(".sidebar-hub__group-divider")).not.toBeNull();
    expect(popover?.querySelectorAll(".sidebar-nav__item--secondary")).toHaveLength(4);

    const statusItem = popover?.querySelector<HTMLButtonElement>('[data-testid="sidebar-status-item"]');
    expect(statusItem?.querySelector(".sidebar-nav__badge--status-error")?.textContent).toContain("异常");

    await act(async () => {
      statusItem?.click();
    });
    expect(onOpenStatus).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".sidebar-more-popover")).toBeNull();
  });

  it("BUG-06: surfaces warning 待更新 badge when systemOverall is stale even if sessionState is healthy", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <Sidebar
          view="today"
          folder="inbound"
          dashboard={null}
          health={{ sessionState: "healthy" }}
          systemOverall="stale"
          syncRunning={false}
          activeJobType={null}
          isCollapsed={false}
          onSync={vi.fn()}
          onOpenStatus={vi.fn()}
          onNavigateToday={vi.fn()}
          onNavigateMail={vi.fn()}
          onNavigateCompose={vi.fn()}
          onNavigateMailDrafts={vi.fn()}
          onNavigateActions={vi.fn()}
          onNavigatePriorityRules={vi.fn()}
          onNavigateProtectedRecipients={vi.fn()}
          onNavigateJobs={vi.fn()}
          onNavigateWorkspace={vi.fn()}
        />,
      );
    });

    const moreToggle = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-more-toggle"]');
    await act(async () => {
      moreToggle?.click();
    });

    const statusBadge = container.querySelector('[data-testid="sidebar-status-item"] .sidebar-nav__badge--status-pending');
    expect(statusBadge?.textContent).toContain("待更新");
    expect(container.querySelector('[data-testid="sidebar-status-item"]')?.textContent).not.toContain("正常");
  });

  it("mutes the compose button to secondary style while inside compose view", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <Sidebar
          view="compose"
          folder="inbound"
          dashboard={null}
          isCollapsed={false}
          onToggleCollapse={vi.fn()}
          onNavigateToday={vi.fn()}
          onNavigateMail={vi.fn()}
          onNavigateCompose={vi.fn()}
          onNavigateMailDrafts={vi.fn()}
          onNavigateActions={vi.fn()}
          onNavigatePriorityRules={vi.fn()}
          onNavigateProtectedRecipients={vi.fn()}
          onNavigateJobs={vi.fn()}
          onNavigateWorkspace={vi.fn()}
        />,
      );
    });

    const compose = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-compose"]');
    expect(compose?.className).toContain("btn-secondary");
    expect(compose?.textContent).toContain("新建一封");
    expect(container.querySelector(".sidebar-nav__topbar .brand-banner-silver")).toBeNull();
  });

  it("shows amber unverified delivery dot on Drafts and avoids conflicting sidebar-nav__header class on topbar", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <Sidebar
          view="today"
          folder="inbound"
          dashboard={{ total: 10, unreadTotal: 0, awaitingDraftsCount: 1 }}
          unverifiedDeliveriesCount={2}
          isCollapsed={false}
          onToggleCollapse={vi.fn()}
          onNavigateToday={vi.fn()}
          onNavigateMail={vi.fn()}
          onNavigateCompose={vi.fn()}
          onNavigateMailDrafts={vi.fn()}
          onNavigateActions={vi.fn()}
          onNavigatePriorityRules={vi.fn()}
          onNavigateProtectedRecipients={vi.fn()}
          onNavigateJobs={vi.fn()}
          onNavigateWorkspace={vi.fn()}
        />,
      );
    });

    const topbar = container.querySelector(".sidebar-nav__topbar");
    expect(topbar).not.toBeNull();
    expect(topbar?.classList.contains("sidebar-nav__header")).toBe(false);
    expect(container.querySelector(".sidebar-nav__collapse")?.getAttribute("title")).toContain("⌘\\");

    const dot = container.querySelector(".sidebar-nav__unverified-dot");
    expect(dot).not.toBeNull();
    const draftsBtn = dot?.closest("button");
    expect(draftsBtn?.getAttribute("aria-label")).toBe("草稿箱，1 封待确认，2 封投递待核验");

    await act(async () => {
      root?.render(
        <Sidebar
          view="today"
          folder="inbound"
          dashboard={{ total: 10, unreadTotal: 0, awaitingDraftsCount: 0 }}
          unverifiedDeliveriesCount={1}
          isCollapsed={true}
          onToggleCollapse={vi.fn()}
          onNavigateToday={vi.fn()}
          onNavigateMail={vi.fn()}
          onNavigateCompose={vi.fn()}
          onNavigateMailDrafts={vi.fn()}
          onNavigateActions={vi.fn()}
          onNavigatePriorityRules={vi.fn()}
          onNavigateProtectedRecipients={vi.fn()}
          onNavigateJobs={vi.fn()}
          onNavigateWorkspace={vi.fn()}
        />,
      );
    });

    const collapsedDot = container.querySelector(".sidebar-nav__unverified-dot--collapsed");
    expect(collapsedDot).not.toBeNull();
    expect(collapsedDot?.closest("button")?.getAttribute("aria-label")).toBe("草稿箱，1 封投递待核验");
  });

  it("renders settings gear trigger in expanded and collapsed footer without altering the 4 secondary items", async () => {
    const onOpenSettings = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <Sidebar
          view="settings"
          folder="inbound"
          dashboard={null}
          isCollapsed={false}
          onOpenSettings={onOpenSettings}
          onToggleCollapse={vi.fn()}
          onNavigateToday={vi.fn()}
          onNavigateMail={vi.fn()}
          onNavigateCompose={vi.fn()}
          onNavigateMailDrafts={vi.fn()}
          onNavigateActions={vi.fn()}
          onNavigatePriorityRules={vi.fn()}
          onNavigateProtectedRecipients={vi.fn()}
          onNavigateJobs={vi.fn()}
          onNavigateWorkspace={vi.fn()}
        />,
      );
    });

    const settingsBtn = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-settings-trigger"]');
    expect(settingsBtn).not.toBeNull();
    expect(settingsBtn?.getAttribute("aria-current")).toBe("page");
    expect(settingsBtn?.getAttribute("title")).toBe("偏好设置 (⌘,)");
    await act(async () => {
      settingsBtn?.click();
    });
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    await act(async () => {
      container?.querySelector<HTMLButtonElement>('[data-testid="sidebar-more-toggle"]')?.click();
    });
    expect(container.querySelectorAll(".sidebar-nav__item--secondary")).toHaveLength(4);

    await act(async () => {
      root?.render(
        <Sidebar
          view="today"
          folder="inbound"
          dashboard={null}
          isCollapsed={true}
          onOpenSettings={onOpenSettings}
          onToggleCollapse={vi.fn()}
          onNavigateToday={vi.fn()}
          onNavigateMail={vi.fn()}
          onNavigateCompose={vi.fn()}
          onNavigateMailDrafts={vi.fn()}
          onNavigateActions={vi.fn()}
          onNavigatePriorityRules={vi.fn()}
          onNavigateProtectedRecipients={vi.fn()}
          onNavigateJobs={vi.fn()}
          onNavigateWorkspace={vi.fn()}
        />,
      );
    });
    const collapsedBtn = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-settings-trigger"]');
    expect(collapsedBtn?.classList.contains("sidebar-hub__settings-trigger--collapsed")).toBe(true);
    expect(collapsedBtn?.getAttribute("aria-current")).toBeNull();
  });

  it("shows direct session relogin CTA only when expanded and session needs_action", async () => {
    const onOpenStatus = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    const baseProps = {
      view: "today" as const,
      folder: "inbound" as const,
      dashboard: null,
      onOpenStatus,
      onNavigateToday: vi.fn(),
      onNavigateMail: vi.fn(),
      onNavigateCompose: vi.fn(),
      onNavigateMailDrafts: vi.fn(),
      onNavigateActions: vi.fn(),
      onNavigatePriorityRules: vi.fn(),
      onNavigateProtectedRecipients: vi.fn(),
      onNavigateJobs: vi.fn(),
      onNavigateWorkspace: vi.fn(),
    };

    await act(async () => {
      root?.render(<Sidebar {...baseProps} health={{ sessionState: "needs_action" }} />);
    });
    const reloginBtn = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-session-relogin"]');
    expect(reloginBtn).not.toBeNull();
    expect(reloginBtn?.textContent).toContain("会话待重登 · 点击重新登录");
    await act(async () => {
      reloginBtn?.click();
    });
    expect(onOpenStatus).toHaveBeenCalledTimes(1);

    await act(async () => {
      root?.render(<Sidebar {...baseProps} health={{ sessionState: "healthy" }} />);
    });
    expect(container.querySelector('[data-testid="sidebar-session-relogin"]')).toBeNull();

    await act(async () => {
      root?.render(<Sidebar {...baseProps} health={{ sessionState: "needs_action" }} isCollapsed={true} />);
    });
    expect(container.querySelector('[data-testid="sidebar-session-relogin"]')).toBeNull();
  });

  it("shows direct sync status labels in the expanded footer toggle", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    const baseProps = {
      view: "today" as const,
      folder: "inbound" as const,
      dashboard: null,
      onOpenStatus: vi.fn(),
      onNavigateToday: vi.fn(),
      onNavigateMail: vi.fn(),
      onNavigateCompose: vi.fn(),
      onNavigateMailDrafts: vi.fn(),
      onNavigateActions: vi.fn(),
      onNavigatePriorityRules: vi.fn(),
      onNavigateProtectedRecipients: vi.fn(),
      onNavigateJobs: vi.fn(),
      onNavigateWorkspace: vi.fn(),
    };

    const twoMinutesAgo = new Date(Date.now() - 2 * 60_000).toISOString();
    await act(async () => {
      root?.render(
        <Sidebar
          {...baseProps}
          health={{
            sessionState: "healthy",
            sync: { inbound: { last_success_at: twoMinutesAgo, failed: false } },
          }}
        />,
      );
    });
    const toggle = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-more-toggle"]');
    expect(toggle?.textContent).toContain("已同步 · 2 分钟前");
    expect(toggle?.getAttribute("aria-label")).toContain("管理与支持");

    await act(async () => {
      root?.render(
        <Sidebar
          {...baseProps}
          syncRunning={true}
          health={{ sessionState: "healthy" }}
        />,
      );
    });
    expect(toggle?.textContent).toContain("同步中…");

    await act(async () => {
      root?.render(
        <Sidebar
          {...baseProps}
          health={{
            sessionState: "healthy",
            sync: { inbound: { failed: true } },
          }}
        />,
      );
    });
    expect(toggle?.textContent).toContain("同步异常");

    await act(async () => {
      root?.render(
        <Sidebar
          {...baseProps}
          health={{ sessionState: "needs_action" }}
        />,
      );
    });
    expect(toggle?.textContent).toContain("会话待重登");
  });
});
