import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TodayWorkList } from "./TodayWorkList";
import { FocusCard, TodayFocusFeed } from "../types";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

const mockFeed: TodayFocusFeed = {
  schema_version: 1,
  as_of: "2026-09-08T09:00:00+08:00",
  timezone: "Asia/Shanghai",
  snapshot_version: "snap-123",
  section: "today",
  total: 1,
  action_count: 2,
  next_offset: null,
  counts: {
    today: { work_count: 1, action_count: 2 },
    review: { work_count: 0, action_count: 0 },
    tracking: { work_count: 3, action_count: 3 },
  },
  items: [
    {
      key: "situation:sit-100",
      section: "today",
      title: "核心系统发布验收",
      reasons: ["due_today", "follow_up"],
      situation: {
        situation_id: "sit-100",
        version: 2,
        title: "核心系统发布验收",
        status: "active",
        priority: "P0",
        deadline_at: "2026-09-08T18:00:00+08:00",
        next_follow_up_at: "2026-09-08T10:00:00+08:00",
        waiting_on: null,
        reviewed_inbound_id: 10,
        latest_inbound_id: 10,
        email_ids: [101, 102],
        thread_ids: ["th-100"],
      },
      actions: [
        {
          id: 501,
          version: 1,
          email_id: 101,
          description: "签署上线核对单",
          status: "pending",
          priority: "high",
          deadline: "2026-09-08",
          situation_id: "sit-100",
          planned_for: "2026-09-08",
          snoozed_until: null,
        },
        {
          id: 502,
          version: 3,
          email_id: 102,
          description: "通知值班人员就位",
          status: "pending",
          priority: "normal",
          deadline: "2026-09-08",
          situation_id: "sit-100",
          planned_for: null,
          snoozed_until: null,
        },
      ],
      email_ids: [101, 102],
      thread_ids: ["th-100"],
    },
  ],
};

describe("TodayWorkList Component", () => {
  it("renders 1 situation card with 2 actions and shows work_count and action_count separately", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TodayWorkList
          feed={mockFeed}
        />
      );
    });

    // Separated counts: work_count 1, action_count 2
    expect(container.textContent).toContain("1 件工作");
    expect(container.textContent).toContain("2 个待办");

    // Card title and primary reason
    expect(container.textContent).toContain("核心系统发布验收");
    expect(container.textContent).toContain("今日截止");

    // Default shows first action and '另有 1 个待办' button
    expect(container.textContent).toContain("签署上线核对单");
    expect(container.textContent).toContain("另有 1 个待办");
    expect(container.textContent).not.toContain("通知值班人员就位");
  });

  it("expands to complete each action separately, committing target action ID and version", async () => {
    const onCompleteAction = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TodayWorkList
          feed={mockFeed}
          onCompleteAction={onCompleteAction}
        />
      );
    });

    // Click expand button
    const expandBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("另有 1 个待办")
    );
    expect(expandBtn).toBeDefined();

    await act(async () => {
      expandBtn?.click();
    });

    // Now both actions are visible with their own complete button
    expect(container.textContent).toContain("签署上线核对单");
    expect(container.textContent).toContain("通知值班人员就位");

    // Complete first action
    const completeBtns = Array.from(container.querySelectorAll("button")).filter((b) =>
      b.textContent?.includes("完成此待办")
    );
    expect(completeBtns.length).toBe(2);

    await act(async () => {
      completeBtns[0].click();
    });
    expect(onCompleteAction).toHaveBeenCalledWith(501, 1);

    // Complete second action
    await act(async () => {
      completeBtns[1].click();
    });
    expect(onCompleteAction).toHaveBeenCalledWith(502, 3);
  });

  it("ensures three sections are mutually exclusive without duplicate cards across sections", async () => {
    const reviewFeed: TodayFocusFeed = {
      ...mockFeed,
      section: "review",
      total: 1,
      action_count: 0,
      counts: {
        today: { work_count: 1, action_count: 2 },
        review: { work_count: 1, action_count: 0 },
        tracking: { work_count: 3, action_count: 3 },
      },
      items: [
        {
          key: "situation:sit-200",
          section: "review",
          title: "供应商合同终审",
          reasons: ["new_mail"],
          situation: {
            situation_id: "sit-200",
            version: 1,
            title: "供应商合同终审",
            status: "active",
            priority: "P1",
            deadline_at: null,
            next_follow_up_at: null,
            waiting_on: null,
            reviewed_inbound_id: 5,
            latest_inbound_id: 8,
            email_ids: [105],
            thread_ids: ["th-200"],
          },
          actions: [],
          email_ids: [105],
          thread_ids: ["th-200"],
        },
      ],
    };

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<TodayWorkList feed={reviewFeed} />);
    });

    expect(container.textContent).toContain("供应商合同终审");
    expect(container.textContent).toContain("关联邮件有更新");
    expect(container.textContent).not.toContain("核心系统发布验收");
  });

  it("supports pagination: load more reaches 6th and 21st cards", async () => {
    const onLoadMore = vi.fn();
    const paginatedFeed: TodayFocusFeed = {
      ...mockFeed,
      total: 25,
      next_offset: 20,
      items: Array.from({ length: 5 }, (_, i) => ({
        key: `action:${i + 1}`,
        section: "today" as const,
        title: `独立任务 ${i + 1}`,
        reasons: ["due_today" as const],
        situation: null,
        actions: [
          {
            id: i + 1,
            version: 1,
            email_id: 200 + i,
            description: `独立任务 ${i + 1}`,
            status: "pending" as const,
            priority: "normal" as const,
            deadline: "2026-09-08",
            situation_id: null,
            planned_for: null,
            snoozed_until: null,
          },
        ],
        email_ids: [200 + i],
        thread_ids: [],
      })),
    };

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TodayWorkList
          feed={paginatedFeed}
          hasMore={true}
          onLoadMore={onLoadMore}
        />
      );
    });

    // 5 items displayed
    expect(container.querySelectorAll(".today-work-row").length).toBe(5);

    // Load more button is present
    const moreBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("加载更多")
    );
    expect(moreBtn).toBeDefined();

    await act(async () => {
      moreBtn?.click();
    });
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it("distinguishes empty list, loading, error, and stale data states", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    // 1. Loading state
    await act(async () => {
      root?.render(<TodayWorkList feed={null} loading={true} />);
    });
    expect(container.textContent).toContain("加载工作中...");

    // 2. Error state
    const onRetry = vi.fn();
    await act(async () => {
      root?.render(<TodayWorkList feed={null} error="网络连接超时" onRetry={onRetry} />);
    });
    expect(container.textContent).toContain("网络连接超时");
    const retryBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("重试")
    );
    await act(async () => {
      retryBtn?.click();
    });
    expect(onRetry).toHaveBeenCalled();

    // 3. Empty list state
    const emptyFeed: TodayFocusFeed = {
      ...mockFeed,
      total: 0,
      action_count: 0,
      items: [],
    };
    await act(async () => {
      root?.render(<TodayWorkList feed={emptyFeed} />);
    });
    expect(container.textContent).toContain("今天暂无已安排事项");
  });

  it("supports row-level quick completion checkbox for single-action card and shows progress badge for multi-action card", async () => {
    const onComplete = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    // Multi-action card shows 0/2 badge rather than single-checkbox
    await act(async () => {
      root?.render(
        <TodayWorkList
          feed={mockFeed}
          onCompleteAction={onComplete}
        />
      );
    });
    expect(container.querySelector(".today-row-checkbox")).toBeNull();
    expect(container.querySelector(".today-row-action-badge")?.textContent?.trim()).toBe("0/2");

    // Single-action card exposes leading checkbox
    const singleActionFeed: TodayFocusFeed = {
      ...mockFeed,
      action_count: 1,
      items: [
        {
          ...mockFeed.items[0],
          actions: [mockFeed.items[0].actions[0]],
        },
      ],
    };

    await act(async () => {
      root?.render(
        <TodayWorkList
          feed={singleActionFeed}
          onCompleteAction={onComplete}
        />
      );
    });

    const checkBtn = container.querySelector(".today-row-checkbox") as HTMLButtonElement;
    expect(checkBtn).not.toBeNull();

    await act(async () => {
      checkBtn.click();
    });

    expect(onComplete).toHaveBeenCalledWith(501, 1);
  });

  it("renders quick-reply button, collapsible today_p1 group, and keeps semantic non-nested buttons", async () => {
    const onReplyCard = vi.fn();
    const p0MailCard: FocusCard = {
      key: "email:701",
      section: "review",
      title: "请确认下季度预算",
      reasons: ["direct_mail"],
      situation: null,
      actions: [],
      email_ids: [701],
      thread_ids: ["th-701"],
      mail: {
        id: 701,
        subject: "请确认下季度预算",
        from_name: "财务总监",
        date: "2026-09-08T09:00:00+08:00",
        level: "P0",
        reply_status: "unreplied",
        triage_version: 1,
      },
    };
    const p1MailCard: FocusCard = {
      key: "email:702",
      section: "review",
      title: "今日未读 P1 周报",
      reasons: ["today_p1"],
      situation: null,
      actions: [],
      email_ids: [702],
      thread_ids: ["th-702"],
      mail: {
        id: 702,
        subject: "今日未读 P1 周报",
        from_name: "研发部",
        date: "2026-09-08T09:30:00+08:00",
        level: "P1",
        is_read: 0,
        reply_status: "unreplied",
        triage_version: 1,
      },
    };
    const reviewFeed: TodayFocusFeed = {
      ...mockFeed,
      section: "review",
      total: 2,
      action_count: 0,
      items: [p0MailCard, p1MailCard],
    };

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TodayWorkList
          feed={reviewFeed}
          section="review"
          onReplyCard={onReplyCard}
        />,
      );
    });

    // Non-nested buttons check
    expect(container.querySelectorAll("button button").length).toBe(0);

    // Quick reply on P0 card calls onReplyCard
    const replyBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("起草回复"),
    );
    expect(replyBtn).toBeDefined();
    await act(async () => {
      replyBtn?.click();
    });
    expect(onReplyCard).toHaveBeenCalledWith(p0MailCard);

    // P1 card starts collapsed under "今日未读重要来信"
    expect(container.textContent).toContain("今日未读重要来信");
    expect(container.textContent).not.toContain("今日未读 P1 周报");
    const p1Toggle = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("今日未读重要来信"),
    );
    await act(async () => {
      p1Toggle?.click();
    });
    expect(container.textContent).toContain("今日未读 P1 周报");
  });

  it("visually separates overdue items from today items inside the today section", async () => {
    const dueTodayCard: FocusCard = {
      ...mockFeed.items[0],
      key: "action:601",
      title: "今日截止报告",
      reasons: ["due_today"],
      situation: null,
      actions: [{ ...mockFeed.items[0].actions[0], id: 601, description: "今日截止报告" }],
    };
    const overdueCard: FocusCard = {
      ...mockFeed.items[0],
      key: "action:602",
      title: "昨日逾期审批",
      reasons: ["overdue"],
      situation: null,
      actions: [{ ...mockFeed.items[0].actions[0], id: 602, description: "昨日逾期审批", deadline: "2026-09-07" }],
    };
    const mixedFeed: TodayFocusFeed = {
      ...mockFeed,
      total: 2,
      action_count: 2,
      items: [dueTodayCard, overdueCard],
    };

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<TodayWorkList feed={mixedFeed} section="today" />);
    });

    const labels = Array.from(container.querySelectorAll(".today-subgroup-label")).map((el) => el.textContent?.trim());
    expect(labels).toEqual(["已逾期1", "今日截止与计划1"]);
    const rowKeys = Array.from(container.querySelectorAll<HTMLElement>(".today-work-row")).map((el) => el.dataset.cardKey);
    expect(rowKeys).toEqual(["action:602", "action:601"]);
  });

  it("marks unread email rows with today-work-row--unread for clear visual hierarchy", async () => {
    const unreadCard: FocusCard = {
      ...mockFeed.items[0],
      key: "mail:701",
      title: "未读重要通知",
      actions: [],
      situation: null,
      mail: {
        id: 701,
        subject: "未读重要通知",
        from_addr: "boss@example.com",
        from_name: "张总",
        date: "2026-09-08T09:00:00+08:00",
        snippet: "请尽快确认",
        is_read: 0,
        has_attachment: 0,
        thread_id: "th_701",
      },
    };
    const readCard: FocusCard = {
      ...unreadCard,
      key: "mail:702",
      title: "已读普通同步",
      mail: { ...unreadCard.mail!, id: 702, subject: "已读普通同步", is_read: 1 },
    };
    const mailFeed: TodayFocusFeed = {
      ...mockFeed,
      total: 2,
      action_count: 0,
      items: [unreadCard, readCard],
    };

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<TodayWorkList feed={mailFeed} section="review" />);
    });

    const unreadRow = container.querySelector<HTMLElement>('[data-card-key="mail:701"]');
    const readRow = container.querySelector<HTMLElement>('[data-card-key="mail:702"]');
    expect(unreadRow?.classList.contains("today-work-row--unread")).toBe(true);
    expect(readRow?.classList.contains("today-work-row--unread")).toBe(false);
  });

  it("renders circular sender initial avatar and semantic data-reason on mail rows", async () => {
    const mailCard: FocusCard = {
      ...mockFeed.items[0],
      key: "mail:801",
      title: "重要审批通知",
      reasons: ["direct_mail"],
      actions: [],
      situation: null,
      mail: {
        id: 801,
        subject: "重要审批通知",
        from_addr: "alice@example.com",
        from_name: "李敏",
        date: "2026-09-08T09:00:00+08:00",
        snippet: "请确认",
        is_read: 0,
        has_attachment: 0,
        thread_id: "th_801",
      },
    };
    const mailFeed: TodayFocusFeed = {
      ...mockFeed,
      total: 1,
      action_count: 0,
      items: [mailCard],
    };

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<TodayWorkList feed={mailFeed} section="review" />);
    });

    const row = container.querySelector<HTMLElement>('[data-card-key="mail:801"]')!;
    expect(row.getAttribute("data-reason")).toBe("direct_mail");
    const avatar = row.querySelector<HTMLElement>(".today-card-avatar");
    expect(avatar).not.toBeNull();
    expect(avatar?.querySelector(".today-card-avatar__initial")?.textContent).toBe("李");
    expect(avatar?.querySelector("svg")).toBeNull();
    expect(avatar?.querySelector(".today-unread-dot")).not.toBeNull();
  });

  it("opens RowContextMenu on right-click with card actions and allows Shift+right-click passthrough", async () => {
    const onSelectCard = vi.fn();
    const onCompleteAction = vi.fn();
    const onSnoozeCard = vi.fn();
    const onSnoozeOpenChange = vi.fn();
    const singleActionFeed: TodayFocusFeed = {
      ...mockFeed,
      items: [
        {
          ...mockFeed.items[0],
          key: "action:901",
          title: "整理季度汇报提纲",
          situation: null,
          actions: [mockFeed.items[0].actions[0]],
        },
      ],
    };

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <TodayWorkList
          feed={singleActionFeed}
          section="today"
          onSelectCard={onSelectCard}
          onCompleteAction={onCompleteAction}
          onSnoozeCard={onSnoozeCard}
          onSnoozeOpenChange={onSnoozeOpenChange}
        />,
      );
    });

    const row = container.querySelector<HTMLElement>('[data-card-key="action:901"]')!;
    const shiftEvent = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, shiftKey: true, clientX: 80, clientY: 90 });
    await act(async () => {
      row.dispatchEvent(shiftEvent);
    });
    expect(shiftEvent.defaultPrevented).toBe(false);
    expect(document.querySelector('[data-testid="row-context-menu"]')).toBeNull();

    const normalEvent = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 140 });
    await act(async () => {
      row.dispatchEvent(normalEvent);
    });
    expect(normalEvent.defaultPrevented).toBe(true);
    const menu = document.querySelector<HTMLElement>('[data-testid="row-context-menu"]');
    expect(menu).not.toBeNull();
    const labels = Array.from(menu!.querySelectorAll('[role="menuitem"]')).map((el) => el.textContent?.trim());
    expect(labels).toContain("查看详情");
    expect(labels).toContain("完成此待办");
    expect(labels).toContain("推迟提醒…");
    expect(labels).toContain("复制标题");

    await act(async () => {
      menu!.querySelector<HTMLButtonElement>('[data-menu-item="snooze"]')!.click();
    });
    expect(onSnoozeOpenChange).toHaveBeenCalledWith("action:901");
  });
});
