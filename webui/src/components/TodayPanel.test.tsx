import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TodayPanel, type TodayViewState } from "./TodayPanel";
import { getCstTodayDateStr } from "./today-presentation";
import type { HumanComposeLaunch } from "./ComposeMailView";
import type { FocusCard, FocusSection, TodayFocusFeed } from "../types";
vi.mock("./MailDetail", () => ({
  MailDetail: ({
    id,
    onOpenHumanCompose,
    onOpenDailyReport,
    onReadChange,
    onTriageChange,
    onClassificationChange,
    todaySlot,
  }: {
    id: number;
    onOpenHumanCompose?: (launch: HumanComposeLaunch) => void;
    onOpenDailyReport?: (runId: string) => void;
    onReadChange?: (emailId: number, isRead: boolean) => void;
    onTriageChange?: (emailId: number, state: "open" | "handled" | "snoozed" | "spam") => void;
    onClassificationChange?: (emailId: number, level: "P0" | "P1" | "P2" | null) => void;
    todaySlot?: {
      headerClose?: React.ReactNode;
      primaryActions?: React.ReactNode;
      overflowItems?: React.ReactNode;
      inlineDrawer?: React.ReactNode;
    };
  }) => (
    <div>
      {todaySlot?.headerClose}
      完整邮件 {id}
      <button onClick={() => onOpenHumanCompose?.({ mode: "reply", sourceEmailId: id, replyScope: "sender" })}>
        回复此原文
      </button>
      {onReadChange && (
        <>
          <button type="button" data-testid="mock-mark-read" onClick={() => onReadChange(id, true)}>模拟标为已读</button>
          <button type="button" data-testid="mock-mark-unread" onClick={() => onReadChange(id, false)}>模拟标为未读</button>
        </>
      )}
      {onTriageChange && (
        <button type="button" data-testid="mock-mark-spam" onClick={() => onTriageChange(id, "spam")}>模拟标为垃圾</button>
      )}
      {onClassificationChange && (
        <button type="button" data-testid="mock-change-level" onClick={() => onClassificationChange(id, "P2")}>模拟改判分类</button>
      )}
      {onOpenDailyReport && (
        <button onClick={() => onOpenDailyReport("2026-11-27-001")}>
          查看完整晨报 →
        </button>
      )}
      {todaySlot?.primaryActions}
      {todaySlot?.overflowItems}
      {todaySlot?.inlineDrawer}
    </div>
  ),
}));
vi.mock("./ThreadDetail", () => ({
  ThreadDetail: ({
    anchorEmailId,
    onTriageChange,
    onTriageChanges,
  }: {
    anchorEmailId: number;
    onTriageChange?: (emailId: number, state: "open" | "handled" | "snoozed" | "spam") => void;
    onTriageChanges?: (emailIds: number[], state: "open" | "handled" | "snoozed" | "spam") => void;
  }) => (
    <div>
      完整会话 {anchorEmailId}
      {onTriageChange && (
        <button type="button" data-testid="mock-thread-mark-spam" onClick={() => onTriageChange(anchorEmailId, "spam")}>
          模拟会话标垃圾
        </button>
      )}
      {onTriageChanges && (
        <button type="button" data-testid="mock-thread-restore-spam" onClick={() => onTriageChanges([anchorEmailId, anchorEmailId + 1], "open")}>
          模拟会话批量移出垃圾
        </button>
      )}
    </div>
  ),
}));
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const task: FocusCard = {
  key: "action:501",
  title: "确认验收范围",
  section: "today",
  reasons: ["due_today"],
  situation: null,
  actions: [
    {
      id: 501,
      version: 2,
      email_id: 101,
      description: "确认验收范围",
      status: "pending",
      priority: "high",
      deadline: "2026-09-08",
      planned_for: null,
      snoozed_until: null,
      situation_id: null,
    },
  ],
  email_ids: [101],
  thread_ids: [],
};
const mail: FocusCard = {
  key: "email:102",
  title: "验收材料更新",
  section: "review",
  reasons: ["direct_mail"],
  situation: null,
  actions: [],
  email_ids: [102],
  thread_ids: [],
  mail: {
    id: 102,
    subject: "验收材料更新",
    from_name: "项目组",
    date: "2026-09-08T09:00:00+08:00",
    snippet: "请核对附件",
    triage_version: 3,
  },
};
const response = (data: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => data }) as Response;
function feed(
  section: FocusSection,
  items = section === "today" ? [task] : section === "review" ? [mail] : [],
): TodayFocusFeed {
  return {
    schema_version: 1,
    as_of: "2026-09-08T09:00:00+08:00",
    timezone: "Asia/Shanghai",
    snapshot_version: "s1",
    section,
    items,
    total: items.length,
    action_count: items.reduce((n, c) => n + c.actions.length, 0),
    next_offset: null,
    counts: {
      today: { work_count: 1, action_count: 1 },
      review: { work_count: 1, action_count: 0 },
      tracking: { work_count: 0, action_count: 0 },
    },
  };
}
function stub(
  handler?: (url: URL, init?: RequestInit) => Response | undefined,
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const custom = handler?.(url, init);
      if (custom) return custom;
      if (url.pathname === "/api/action-items") return response({ items: [] });
      if (url.pathname === "/api/today/focus")
        return response(feed(url.searchParams.get("section") as FocusSection));
      if (url.pathname === "/api/today")
        return response({
          generated_at: "2026-09-08T09:00:00+08:00",
          situations: { items: [] },
        });
      return response({});
    }),
  );
}
async function render(onOpenActions?: () => void) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<TodayPanel onOpenActions={onOpenActions} />));
}
async function click(label: string) {
  const b = Array.from(container.querySelectorAll("button")).find((btn) => {
    const raw = btn.textContent?.trim() || "";
    const normalized = raw.replace(/^✓\s*/, "").trim();
    return (
      raw === label ||
      normalized === label ||
      (btn.classList.contains("today-row-select") &&
        btn.querySelector(".today-row-title-text")?.textContent?.trim() === label)
    );
  });
  expect(b, label).toBeDefined();
  await act(async () => b!.click());
}
function resetBrowserState() {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.removeItem("zymail_today_active_tab");
      window.localStorage.removeItem("zymail_today_filter_category");
      window.localStorage.removeItem("zymail_today_split_pinned");
    }
  } catch {
    // ignore storage errors
  }
  try {
    if (typeof window !== "undefined" && window.history?.replaceState) {
      window.history.replaceState(null, "", "/");
    }
  } catch {
    // ignore history errors
  }
}
afterEach(async () => {
  if (root) await act(() => root.unmount());
  container?.remove();
  vi.unstubAllGlobals();
  resetBrowserState();
});
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetBrowserState();
});
describe("Today daily workspace", () => {
  it("opens schedule settings before the first daily report exists", async () => {
    stub((url) => {
      if (url.pathname === "/api/today/work-summary") return response({ latest_report: null });
      if (url.pathname === "/api/daily-reports") return response({ items: [] });
      if (url.pathname === "/api/daily-schedule/status") return response({
        status: "disabled", has_plan_hint: false, expired: false,
        provider: null, verified_at: null, mailbox_hint: "a***@example.com",
      });
    });
    await render();
    await click("晨报");
    await click("定时设置");
    expect(container.textContent).toContain("复制设置消息");
    await click("返回晨报");
    expect(container.querySelector(".today-report-empty-card")).not.toBeNull();
  });
  it("shows both sections without automatically opening detail", async () => {
    stub();
    await render();
    expect(container.textContent).toContain("今天要做");
    expect(container.textContent).toContain("新进展");
    expect(container.textContent).toContain(task.title);
    expect(container.textContent).toContain(mail.title);
    expect(container.querySelector('[aria-label="工作详情"]')).toBeNull();
    expect(container.textContent).not.toContain("未选择任何工作");
  });
  it("keeps empty today visible when progress exists", async () => {
    stub((url) =>
      url.pathname === "/api/today/focus" &&
      url.searchParams.get("section") === "today"
        ? response(feed("today", []))
        : undefined,
    );
    await render();
    expect(container.textContent).toContain("今天暂无已安排事项");
    expect(container.textContent).toContain(mail.title);
  });
  it("retries failure in place without switching to legacy dashboard", async () => {
    let failed = true;
    stub((url) =>
      url.pathname === "/api/today/focus" &&
      url.searchParams.get("section") === "today" &&
      failed
        ? response({ message: "暂时无法读取今日工作" }, 500)
        : undefined,
    );
    await render();
    expect(container.textContent).toContain("暂时无法读取今日工作");
    expect(container.textContent).toContain(mail.title);
    expect(container.querySelector(".today-bento-grid")).toBeNull();
    failed = false;
    await click("重试");
    expect(container.textContent).toContain(task.title);
  });
  it("reads mail in place and returns to work detail", async () => {
    stub();
    await render();
    await click(task.title);
    await click("查看相关邮件");
    expect(container.textContent).toContain("完整邮件 101");
    await click("返回工作详情");
    expect(
      container.querySelector('[aria-label="工作详情"]')?.textContent,
    ).toContain(task.title);
  });
  it("restores the selected work, reader, filters and scroll positions across a compose handoff", async () => {
    stub();
    const initialViewState: TodayViewState = {
      tracking: false,
      selectedKey: task.key,
      reading: { id: 101, mode: "mail" },
      filterCategory: "action",
      listScrollTop: 180,
      detailScrollTop: 90,
      loadedCounts: { today: 1, review: 1, tracking: 0 },
    };
    const onViewStateChange = vi.fn();
    const onOpenHumanCompose = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<TodayPanel initialViewState={initialViewState} onViewStateChange={onViewStateChange} onOpenHumanCompose={onOpenHumanCompose} />));
    expect(container.textContent).toContain("完整邮件 101");
    expect(container.querySelector(".today-list-scroll")?.scrollTop).toBe(180);
    expect(container.querySelector(".today-inspector")?.scrollTop).toBe(90);
    const list = container.querySelector(".today-list-scroll") as HTMLElement;
    await act(() => {
      list.scrollTop = 260;
      list.dispatchEvent(new Event("scroll"));
    });
    await click("回复此原文");
    expect(onOpenHumanCompose).toHaveBeenCalledExactlyOnceWith({ mode: "reply", sourceEmailId: 101, replyScope: "sender" });
    const savedState = onViewStateChange.mock.calls.at(-1)![0] as TodayViewState;
    expect(savedState).toMatchObject({ ...initialViewState, listScrollTop: 260 });
    await act(() => root.unmount());
    root = createRoot(container);
    await act(async () => root.render(<TodayPanel initialViewState={savedState} onViewStateChange={onViewStateChange} />));
    expect(container.textContent).toContain("完整邮件 101");
    expect(container.querySelector(".today-list-scroll")?.scrollTop).toBe(260);
    expect(container.querySelector(".today-inspector")?.scrollTop).toBe(90);
    await click("返回工作详情");
    expect(container.querySelector('[aria-label="工作详情"]')?.textContent).toContain(task.title);
  });

  it("reloads the previously visible pages before deciding a restored selection is missing", async () => {
    const laterTask: FocusCard = { ...task, key: "action:502", title: "第二页待办", actions: [{ ...task.actions[0], id: 502, email_id: 201, description: "第二页待办" }], email_ids: [201] };
    stub((url) => {
      if (url.pathname !== "/api/today/focus" || url.searchParams.get("section") !== "today") return undefined;
      return Number(url.searchParams.get("offset")) === 1
        ? response({ ...feed("today", [laterTask]), total: 2, next_offset: null })
        : response({ ...feed("today", [task]), total: 2, next_offset: 1 });
    });
    const initialViewState: TodayViewState = {
      tracking: false, selectedKey: laterTask.key, reading: null, filterCategory: "all", listScrollTop: 300, detailScrollTop: 0,
      loadedCounts: { today: 2, review: 1, tracking: 0 },
    };
    const onViewStateChange = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<TodayPanel initialViewState={initialViewState} onViewStateChange={onViewStateChange} />));
    expect(container.querySelector('[aria-label="工作详情"]')?.textContent).toContain("第二页待办");
    expect(onViewStateChange).toHaveBeenLastCalledWith(expect.objectContaining({ selectedKey: laterTask.key, loadedCounts: expect.objectContaining({ today: 2, review: 1, tracking: 0 }) }));
    expect(container.querySelector(".today-list-scroll")?.scrollTop).toBe(300);
  });

  it("returns to the refreshed work list when the former selection has actually left the feed", async () => {
    stub();
    const initialViewState: TodayViewState = {
      tracking: false, selectedKey: "email:no-longer-pending", reading: { id: 999, mode: "mail" }, filterCategory: "all", listScrollTop: 0, detailScrollTop: 0,
      loadedCounts: { today: 1, review: 1, tracking: 0 },
    };
    const onViewStateChange = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<TodayPanel initialViewState={initialViewState} onViewStateChange={onViewStateChange} />));
    expect(container.querySelector(".today-inspector")).toBeNull();
    expect(onViewStateChange).toHaveBeenLastCalledWith(expect.objectContaining({ selectedKey: null, reading: null }));
    expect(document.activeElement).toBe(container.querySelector(".today-overview"));
  });
  it("completes with version protection and offers local undo", async () => {
    let completed = false;
    stub((url, init) => {
      if (url.pathname.endsWith("/501/complete")) {
        completed = true;
        return response({
          success: true,
          actionItem: { id: 501, version: 3 },
          warning: "本地已完成，飞书未同步",
        });
      }
      if (
        url.pathname === "/api/today/focus" &&
        url.searchParams.get("section") === "today" &&
        completed
      )
        return response(feed("today", []));
      if (
        url.pathname === "/api/action-items/501" &&
        init?.method === "PATCH"
      ) {
        completed = false;
        return response({ success: true, actionItem: { id: 501, version: 4 } });
      }
    });
    await render();
    await click(task.title);
    await click("完成此待办");
    const call = vi
      .mocked(fetch)
      .mock.calls.find(([u]) => String(u).endsWith("/501/complete"));
    expect(call?.[1]?.headers).toMatchObject({ "x-zymail-ui": "1" });
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ version: 2 });
    expect(container.textContent).toContain("本地已完成，飞书未同步");
    await click("撤销");
    expect(container.textContent).toContain(task.title);
    const undo = vi
      .mocked(fetch)
      .mock.calls.find(([u]) => String(u) === "/api/action-items/501");
    expect(JSON.parse(String(undo?.[1]?.body))).toMatchObject({
      version: 3,
      status: "pending",
    });
  });
  it("loads tracking on demand and returns to the overview", async () => {
    stub();
    await render();
    expect(
      vi
        .mocked(fetch)
        .mock.calls.some(([u]) => String(u).includes("section=tracking")),
    ).toBe(false);
    await click("持续跟踪");
    expect(container.textContent).toContain("暂无持续跟踪事项");
    await click("聚焦");
    expect(container.textContent).toContain(task.title);
    expect(container.textContent).toContain(mail.title);
  });
  it("keeps already loaded pages visible after refresh", async () => {
    const cards = Array.from({ length: 25 }, (_, i) => ({
      ...task,
      key: `action:${i}`,
      title: `工作 ${i + 1}`,
    }));
    stub((url) => {
      if (
        url.pathname !== "/api/today/focus" ||
        url.searchParams.get("section") !== "today"
      )
        return;
      const offset = Number(url.searchParams.get("offset") || 0),
        size = Number(url.searchParams.get("page_size") || 20);
      return response({
        ...feed("today", cards.slice(offset, offset + size)),
        total: 25,
        next_offset: offset + size < 25 ? offset + size : null,
      });
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<TodayPanel version={1} />));
    expect(container.textContent).not.toContain("工作 25");
    await click("加载更多");
    expect(container.textContent).toContain("工作 25");
    await act(async () => root.render(<TodayPanel version={2} />));
    expect(container.textContent).toContain("工作 25");
  });
  it("keeps previous content silently on version refresh failure without wiping the feed", async () => {
    let failed = false;
    stub((url) =>
      failed && url.pathname === "/api/today/focus"
        ? response({ message: "网络暂不可用" }, 500)
        : undefined,
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<TodayPanel version={1} />));
    failed = true;
    await act(async () => {
      root.render(<TodayPanel version={2} />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain(task.title);
    expect(container.textContent).not.toContain("无法加载");
  });
  it("undoes mail disposition with the returned version rather than overwriting newer edits", async () => {
    let handled = false;
    stub((url, init) => {
      if (url.pathname === "/api/emails/102/triage") {
        handled = JSON.parse(String(init?.body)).state === "handled";
        return response({
          success: true,
          triage: { version: handled ? 4 : 5 },
        });
      }
      if (
        url.pathname === "/api/today/focus" &&
        url.searchParams.get("section") === "review" &&
        handled
      )
        return response(feed("review", []));
    });
    await render();
    await click(mail.title);
    await click("已处理");
    await click("撤销");
    const calls = vi
      .mocked(fetch)
      .mock.calls.filter(([u]) => String(u) === "/api/emails/102/triage");
    expect(JSON.parse(String(calls[0][1]?.body))).toMatchObject({
      state: "handled",
      version: 3,
    });
    expect(JSON.parse(String(calls[1][1]?.body))).toMatchObject({
      state: "open",
      version: 4,
    });
    expect(container.textContent).toContain(mail.title);
  });

  it("handles mail immediately, preserves linked work, and offers a direct path to actions", async () => {
    const linked = { id: 601, version: 4, email_id: 102, description: "核对合同", status: "pending", feishu_linked: true };
    let handled = false;
    stub((url, init) => {
      if (url.pathname === "/api/action-items" && url.searchParams.get("email_id") === "102")
        return response({ items: [linked] });
      if (url.pathname === "/api/emails/102/triage") {
        handled = true;
        return response({ success: true, triage: { version: 4 }, related_pending_count: 1, completed_actions: [] });
      }
      if (url.pathname === "/api/today/work-summary")
        return response({ pending_actions_total: 1, completed_actions_today: 0, handled_mails_today: handled ? 1 : 0 });
      if (url.pathname === "/api/today/focus" && url.searchParams.get("section") === "review" && handled)
        return response(feed("review", []));
    });
    const onOpenActions = vi.fn();
    await render(onOpenActions);
    await click(mail.title);
    await click("已处理");
    expect(container.textContent).not.toContain("邮件处理后，待办怎么安排？");
    const call = vi.mocked(fetch).mock.calls.find(([u]) => String(u) === "/api/emails/102/triage");
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({ state: "handled", version: 3 });
    expect(JSON.parse(String(call?.[1]?.body))).not.toHaveProperty("complete_actions");
    expect(container.textContent).toContain("还有 1 项关联待办未完成");
    expect(container.textContent).toContain("今日聚焦 1/");
    expect(container.textContent).not.toContain("全部未完成待办");
    await click("查看待办");
    expect(onOpenActions).toHaveBeenCalledWith(102);
  });
  it("promotes work-summary alerts via onWorkSummaryChange without duplicating alerts inside Today subnav", async () => {
    stub((url) => {
      if (url.pathname === "/api/today/work-summary") {
        return response({
          pending_actions_total: 2,
          completed_actions_today: 0,
          handled_mails_today: 0,
          awaiting_drafts_count: 2,
          unverified_deliveries_count: 1,
          unverified_target: "done",
          failed_jobs_count: 1,
          session_needs_action: true,
          session_message: "邮箱会话需重新认证",
          latest_report: { title: "今日日报", date: getCstTodayDateStr() },
        });
      }
      return undefined;
    });
    const onWorkSummaryChange = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root.render(
        <TodayPanel
          onWorkSummaryChange={onWorkSummaryChange}
        />,
      ),
    );

    expect(container.querySelector(".today-cockpit__alerts")).toBeNull();
    expect(container.querySelector(".today-briefing-btn")?.getAttribute("title")).toContain("今日日报 已就绪");
    expect(onWorkSummaryChange).toHaveBeenCalledWith(
      expect.objectContaining({
        awaiting_drafts_count: 2,
        unverified_deliveries_count: 1,
        unverified_target: "done",
        failed_jobs_count: 1,
      }),
    );

    const summaryCallsBefore = vi
      .mocked(fetch)
      .mock.calls.filter(([u]) => String(u).includes("/api/today/work-summary")).length;
    const nextCallback = vi.fn();
    await act(async () =>
      root!.render(
        <TodayPanel
          onWorkSummaryChange={nextCallback}
          onLatestReportDate={vi.fn()}
        />,
      ),
    );
    const summaryCallsAfter = vi
      .mocked(fetch)
      .mock.calls.filter(([u]) => String(u).includes("/api/today/work-summary")).length;
    expect(summaryCallsAfter).toBe(summaryCallsBefore);
  });

  it("opens TodayPlanDrawer via '规划今天' and plans an action for today", async () => {
    const upcomingTask: FocusCard = {
      key: "action:701",
      title: "明日发版评审",
      section: "upcoming",
      reasons: ["upcoming"],
      situation: null,
      actions: [
        {
          id: 701,
          version: 1,
          email_id: 105,
          description: "明日发版评审",
          status: "pending",
          priority: "normal",
          deadline: "2099-09-09",
          planned_for: null,
          snoozed_until: null,
          situation_id: null,
        },
      ],
      email_ids: [105],
      thread_ids: [],
    };
    stub((url, init) => {
      if (url.pathname === "/api/today/focus" && url.searchParams.get("section") === "upcoming") {
        return response(feed("upcoming", [upcomingTask]));
      }
      if (url.pathname === "/api/action-items/701" && init?.method === "PATCH") {
        return response({ success: true, actionItem: { id: 701, version: 2 } });
      }
      return undefined;
    });
    await render();
    const planOpenBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("规划今天"),
    );
    expect(planOpenBtn).toBeDefined();
    await act(async () => planOpenBtn?.click());

    const dialog = container.querySelector('[role="dialog"][aria-label="规划今天的工作"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("明日发版评审");

    const targetLi = Array.from(dialog?.querySelectorAll("li") || []).find((li) =>
      li.textContent?.includes("明日发版评审"),
    );
    const addTodayBtn = Array.from(targetLi?.querySelectorAll("button") || []).find((b) =>
      b.textContent?.trim() === "加入今天",
    );
    expect(addTodayBtn).toBeDefined();
    await act(async () => addTodayBtn?.click());

    const patchCall = vi
      .mocked(fetch)
      .mock.calls.find(([u, init]) => String(u) === "/api/action-items/701" && init?.method === "PATCH");
    expect(patchCall).toBeDefined();
    expect(JSON.parse(String(patchCall?.[1]?.body))).toMatchObject({
      version: 1,
      planned_for: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    });
  });

  it("filters cards with category chips without rendering a queue search box or hijacking '/'", async () => {
    stub();
    await render();
    expect(container.textContent).toContain("确认验收范围");
    expect(container.textContent).toContain("验收材料更新");
    const queueSearch = container.querySelector('input[aria-label="快搜当前队列"]') as HTMLInputElement | null;
    expect(queueSearch).toBeNull();

    // '/' propagates to the app-level GlobalMailSearch shortcut instead of being intercepted in Today.
    const slashEvent = new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true });
    await act(async () => {
      window.dispatchEvent(slashEvent);
    });
    expect(slashEvent.defaultPrevented).toBe(false);

    // Open funnel filter popover, then click category '紧急/逾期'
    const filterBtn = container.querySelector(".zy-filter-popover__trigger") as HTMLButtonElement;
    expect(filterBtn).not.toBeNull();
    await act(async () => filterBtn.click());
    const urgentChip = Array.from(document.querySelectorAll("button")).find((b) =>
      b.getAttribute("aria-label")?.startsWith("紧急/逾期"),
    );
    expect(urgentChip).toBeDefined();
    await act(async () => urgentChip?.click());

    expect(container.textContent).toContain("确认验收范围");
    expect(container.textContent).not.toContain("验收材料更新");
    expect(container.querySelector(".today-active-filter-chip")?.textContent).toContain("紧急/逾期");

    // Click category chip '待办'
    const actionChip = Array.from(document.querySelectorAll("button")).find((b) =>
      b.getAttribute("aria-label")?.startsWith("待办"),
    );
    expect(actionChip).toBeDefined();
    await act(async () => actionChip?.click());

    expect(container.textContent).toContain("确认验收范围");
    expect(container.textContent).not.toContain("验收材料更新");

    // Click category chip '待我回复'
    const replyChip = Array.from(document.querySelectorAll("button")).find((b) =>
      b.getAttribute("aria-label")?.startsWith("待我回复"),
    );
    expect(replyChip).toBeDefined();
    await act(async () => replyChip?.click());

    expect(container.textContent).toContain("验收材料更新");
    expect(container.textContent).not.toContain("确认验收范围");
  });

  it("supports keyboard navigation with j/k to navigate focus cards", async () => {
    stub();
    await render();
    // Press j to navigate
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "j" }));
    });
    // Detail should open
    expect(container.querySelector(".today-work-detail")).not.toBeNull();
    expect(container.textContent).toContain("确认验收范围");
    expect(container.textContent).not.toContain("AI 决策面板");
  });
});

describe("Today restore latch", () => {
  it("stays usable after a failed feed instead of freezing the saved context forever", async () => {
    stub((url) => url.pathname === "/api/today/focus" && url.searchParams.get("section") === "today"
      ? response({ message: "暂时无法读取今日工作" }, 500)
      : undefined);
    const published: TodayViewState[] = [];
    const initial: TodayViewState = {
      tracking: false,
      selectedKey: null,
      reading: null,
      filterCategory: "all",
      listScrollTop: 240,
      detailScrollTop: 120,
      loadedCounts: { today: 20, review: 10, tracking: 0 },
    };
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(
      <TodayPanel initialViewState={initial} onViewStateChange={(state) => published.push(state)} />,
    ));
    expect(container.textContent).toContain("暂时无法读取今日工作");
    await act(async () => { await Promise.resolve(); });
    expect(published.length).toBeGreaterThan(0);
    // The position it never reached is dropped rather than restored from a stale snapshot.
    expect(published.at(-1)?.listScrollTop).toBe(0);
  });

  it("renders upcoming section below review with '+ 今天' planning and switches to 等待中 tab on demand", async () => {
    const upcomingTask: FocusCard = {
      key: "action:801",
      title: "即将到期交付物",
      section: "upcoming",
      reasons: ["upcoming"],
      situation: null,
      actions: [
        {
          id: 801,
          version: 1,
          email_id: 108,
          description: "即将到期交付物",
          status: "pending",
          priority: "normal",
          deadline: "2026-09-10",
          planned_for: null,
          snoozed_until: null,
          situation_id: null,
        },
      ],
      email_ids: [108],
      thread_ids: [],
    };
    const waitingSit: FocusCard = {
      key: "situation:sit-wait",
      title: "等待供应商合同回传",
      section: "waiting",
      reasons: ["waiting"],
      situation: {
        situation_id: "sit-wait",
        version: 1,
        title: "等待供应商合同回传",
        status: "waiting",
        priority: "P1",
        deadline_at: null,
        next_follow_up_at: "2026-09-15T10:00:00+08:00",
        waiting_on: "法务张律师",
        reviewed_inbound_id: 1,
        latest_inbound_id: 1,
        email_ids: [109],
        thread_ids: [],
      },
      actions: [],
      email_ids: [109],
      thread_ids: [],
    };
    stub((url, init) => {
      if (url.pathname === "/api/today/focus" && url.searchParams.get("section") === "upcoming") {
        return response(feed("upcoming", [upcomingTask]));
      }
      if (url.pathname === "/api/today/focus" && url.searchParams.get("section") === "waiting") {
        return response(feed("waiting", [waitingSit]));
      }
      if (url.pathname === "/api/action-items/801" && init?.method === "PATCH") {
        return response({ success: true, actionItem: { id: 801, version: 2 } });
      }
      return undefined;
    });

    await render();
    const upcomingToggle = container.querySelector(".today-upcoming-toggle") as HTMLButtonElement | null;
    expect(upcomingToggle).not.toBeNull();
    expect(upcomingToggle?.getAttribute("aria-expanded")).toBe("false");
    expect(container.textContent).toContain("近期临期（未来 3 天）");
    expect(container.textContent).not.toContain("即将到期交付物");

    await act(async () => {
      upcomingToggle?.click();
    });
    expect(upcomingToggle?.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("即将到期交付物");

    // "+ 今天" quick button plans upcoming item into today
    const planOneBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.trim() === "+ 今天",
    );
    expect(planOneBtn).toBeDefined();
    await act(async () => planOneBtn?.click());
    const patchCall = vi
      .mocked(fetch)
      .mock.calls.find(([u, init]) => String(u) === "/api/action-items/801" && init?.method === "PATCH");
    expect(patchCall).toBeDefined();

    // Waiting tab is NOT loaded upfront, loads on click
    expect(
      vi.mocked(fetch).mock.calls.some(([u]) => String(u).includes("section=waiting")),
    ).toBe(false);
    await click("等待中");
    expect(
      vi.mocked(fetch).mock.calls.some(([u]) => String(u).includes("section=waiting")),
    ).toBe(true);
    expect(container.textContent).toContain("等待供应商合同回传");
  });

  it("opens clickable daily report preview, forwards unverified_target, loads full Plan Today items, and creates waiting situation from waiting candidates", async () => {
    stub((url, init) => {
      if (url.pathname === "/api/today/work-summary") {
        return response({
          pending_actions_total: 2,
          completed_actions_today: 0,
          handled_mails_today: 0,
          awaiting_drafts_count: 1,
          unverified_deliveries_count: 2,
          unverified_target: "done",
          failed_jobs_count: 0,
          session_needs_action: false,
          latest_report: {
            title: `${getCstTodayDateStr()} 晨间日报`,
            date: getCstTodayDateStr(),
            deployed_at: `${getCstTodayDateStr()}T08:00:00Z`,
            status: "deployed",
            file_root: "obsidian-output",
            file_path: "2026-09-08-daily.md",
          },
        });
      }
      if (url.pathname === "/api/files/content") {
        return {
          ok: true,
          status: 200,
          text: async () => "# 2026-09-08 日报\n- 重点关注 2 项",
          json: async () => ({}),
        } as Response;
      }
      if (url.pathname === "/api/action-items") {
        return response({
          items: [
            {
              id: 950,
              version: 1,
              email_id: 300,
              description: "第21项超页待办",
              subject: "跨页邮件来源",
              status: "pending",
              priority: "normal",
              deadline: "2026-09-12",
              planned_for: null,
              snoozed_until: null,
              situation_id: null,
            },
          ],
        });
      }
      if (url.pathname === "/api/today/waiting-candidates") {
        return response({
          items: [
            {
              email_id: 777,
              thread_id: "th-cand-777",
              subject: "请核对周报数据",
              to_addr: "team@example.com",
              date: "2026-09-08T09:00:00+08:00",
              snippet: "请确认周报",
            },
          ],
        });
      }
      if (url.pathname === "/api/workspace/situations" && init?.method === "POST") {
        return response({ situation: { situation_id: "sit_cand777", version: 1 }, request_id: "req_1" }, 201);
      }
      return undefined;
    });

    const onWorkSummaryChange = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root.render(<TodayPanel onWorkSummaryChange={onWorkSummaryChange} />),
    );

    // 1. work-summary propagates exact unverified_target to parent banner slot
    expect(onWorkSummaryChange).toHaveBeenCalledWith(
      expect.objectContaining({ unverified_deliveries_count: 2, unverified_target: "done" }),
    );

    // 2. Clickable daily report button
    const reportBtn = container.querySelector(".today-briefing-btn") as HTMLButtonElement;
    expect(reportBtn).not.toBeNull();
    await act(async () => reportBtn.click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("# 2026-09-08 日报");
    const closePreview = container.querySelector('[aria-label="关闭日报预览"]') as HTMLButtonElement;
    expect(closePreview).not.toBeNull();
    await act(async () => closePreview.click());

    // 3. Plan Today drawer loads /api/action-items?status=pending full list
    await click("规划今天");
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("第21项超页待办");
    const closePlan = container.querySelector('[aria-label="关闭规划面板"]') as HTMLButtonElement;
    await act(async () => closePlan.click());

    // 4. Waiting tab renders candidates and allows converting one into a waiting situation
    await click("等待中");
    expect(container.textContent).toContain("最近 7 天已发/已回未收到回复的线程");
    expect(container.textContent).toContain("请核对周报数据");
    await click("+ 加入等待");
    const trackForm = container.querySelector("form.track-progress-form") as HTMLFormElement;
    expect(trackForm).not.toBeNull();
    await act(async () => {
      trackForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    const postSit = vi
      .mocked(fetch)
      .mock.calls.find(([u, init]) => String(u) === "/api/workspace/situations" && init?.method === "POST");
    expect(postSit).toBeDefined();
    expect(JSON.parse(String(postSit?.[1]?.body))).toMatchObject({
      status: "waiting",
      waiting_on: "team@example.com",
      email_ids: [777],
      thread_ids: ["th-cand-777"],
    });
  });

  it("advances reviewed_inbound_id before returning a replied situation back to waiting", async () => {
    stub((url, init) => {
      if (url.pathname === "/api/today/focus") {
        const sec = url.searchParams.get("section") || "today";
        return response({
          schema_version: 1,
          as_of: "2026-09-09T10:00:00+08:00",
          timezone: "Asia/Shanghai",
          snapshot_version: `snap-${sec}`,
          section: sec,
          items:
            sec === "review"
              ? [
                  {
                    key: "situation:sit_round2",
                    section: "review",
                    title: "接口联调进展",
                    reasons: ["new_mail"],
                    situation: {
                      situation_id: "sit_round2",
                      version: 2,
                      title: "接口联调进展",
                      description: "",
                      priority: "P1",
                      status: "waiting",
                      deadline_at: null,
                      next_follow_up_at: "2026-09-12T09:00:00+08:00",
                      waiting_on: "partner@example.com",
                      reviewed_inbound_id: 100,
                      latest_inbound_id: 105,
                    },
                    actions: [],
                    email_ids: [100, 105],
                    thread_ids: ["th-round2"],
                    mail: null,
                  },
                ]
              : [],
          total: sec === "review" ? 1 : 0,
          action_count: 0,
          next_offset: null,
          counts: {
            today: { work_count: 0, action_count: 0 },
            upcoming: { work_count: 0, action_count: 0 },
            review: { work_count: 1, action_count: 0 },
            waiting: { work_count: 0, action_count: 0 },
            tracking: { work_count: 0, action_count: 0 },
          },
        });
      }
      if (url.pathname === "/api/workspace/situations/sit_round2/review" && init?.method === "POST") {
        return response({ situation: { situation_id: "sit_round2", version: 3 }, version: 3 });
      }
      if (url.pathname === "/api/workspace/situations/sit_round2" && init?.method === "PATCH") {
        return response({ situation: { situation_id: "sit_round2", version: 4 }, version: 4 });
      }
      return undefined;
    });

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<TodayPanel />));

    await click("接口联调进展");
    await click("更新等待/跟进信息");

    const form = container.querySelector(".today-situation-edit-wrap form") as HTMLFormElement;
    expect(form).not.toBeNull();
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const reviewCall = vi
      .mocked(fetch)
      .mock.calls.find(([u, init]) => String(u) === "/api/workspace/situations/sit_round2/review" && init?.method === "POST");
    const patchCall = vi
      .mocked(fetch)
      .mock.calls.find(([u, init]) => String(u) === "/api/workspace/situations/sit_round2" && init?.method === "PATCH");

    expect(reviewCall).toBeDefined();
    expect(JSON.parse(String(reviewCall?.[1]?.body))).toMatchObject({
      expected_version: 2,
      observed_inbound_id: 105,
    });
    expect(patchCall).toBeDefined();
    expect(JSON.parse(String(patchCall?.[1]?.body))).toMatchObject({
      expected_version: 3,
      status: "waiting",
      waiting_on: "partner@example.com",
    });
  });

  it("blocks background card hotkeys while report preview is open and refreshes work-summary + waiting candidates", async () => {
    stub((url) => {
      if (url.pathname === "/api/today/work-summary") {
        return response({
          pending_actions_total: 1,
          completed_actions_today: 0,
          handled_mails_today: 0,
          awaiting_drafts_count: 0,
          unverified_deliveries_count: 0,
          failed_jobs_count: 0,
          session_needs_action: false,
          latest_report: {
            title: "2026-09-08 晨间日报",
            date: "2026-09-08",
            deployed_at: "2026-09-08T08:00:00Z",
            status: "deployed",
            file_root: "obsidian-output",
            file_path: "2026-09-08-daily.md",
          },
        });
      }
      if (url.pathname === "/api/files/content") {
        return { ok: true, status: 200, text: async () => "# 日报全文", json: async () => ({}) } as Response;
      }
      if (url.pathname === "/api/today/waiting-candidates") {
        return response({ items: [] });
      }
      return undefined;
    });

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<TodayPanel />));

    // Select a card and open the report preview modal
    await click("验收材料更新");
    const reportBtn = container.querySelector(".today-briefing-btn") as HTMLButtonElement;
    await act(async () => reportBtn.click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[aria-label="最新日报预览"]')).not.toBeNull();

    const callsBeforeKey = vi.mocked(fetch).mock.calls.length;
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "e", bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(vi.mocked(fetch).mock.calls.length).toBe(callsBeforeKey);

    // Escape closes ONLY the report preview and leaves inspector card open
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(container.querySelector('[aria-label="最新日报预览"]')).toBeNull();
    expect(container.querySelector(".today-inspector")).not.toBeNull();

    // Switching to waiting tab reloads waiting-candidates without duplicate header refresh button
    expect(container.querySelector("button.today-refresh-btn")).toBeNull();
    await click("等待中");
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(vi.mocked(fetch).mock.calls.some(([u]) => String(u).includes("/api/today/waiting-candidates"))).toBe(true);
  });

  it("supports auto-advance on snooze/skip/complete, keyboard snooze presets (1/2/3), and z/Cmd+Z undo", async () => {
    let taskDone = false;
    let taskSnoozed = false;
    stub((url, init) => {
      if (url.pathname === "/api/today/work-summary") {
        return response({
          pending_actions_total: taskDone ? 0 : 1,
          completed_actions_today: taskDone ? 1 : 0,
          handled_mails_today: 0,
        });
      }
      if (url.pathname.endsWith("/501/complete")) {
        taskDone = true;
        return response({ success: true, actionItem: { id: 501, version: 3 } });
      }
      if (url.pathname === "/api/action-items/501" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        if (body.status === "pending") taskDone = false;
        if (body.snoozed_until) taskSnoozed = true;
        return response({ success: true, actionItem: { id: 501, version: 4 } });
      }
      if (url.pathname === "/api/today/focus" && url.searchParams.get("section") === "today") {
        return response(feed("today", taskDone || taskSnoozed ? [] : [task]));
      }
      return undefined;
    });

    await render();
    // Open detail on task, complete with 'e' -> auto-advances to next card (mail)
    await click(task.title);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "e", bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[aria-label="工作详情"]')?.textContent).toContain("完整邮件 102");

    // Press 'z' to undo locally
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", bubbles: true, cancelable: true }));
    });
    expect(container.textContent).toContain(task.title);

    // Select task again, press 'h' to open snooze menu, press '2' for 明天上午 -> advances to mail
    await click(task.title);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "h", bubbles: true, cancelable: true }));
    });
    expect(container.querySelector(".today-snooze-menu")).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "2", bubbles: true, cancelable: true }));
    });
    const snoozeCall = vi
      .mocked(fetch)
      .mock.calls.find(
        ([u, init]) =>
          String(u) === "/api/action-items/501" &&
          init?.method === "PATCH" &&
          JSON.parse(String(init.body)).snoozed_until,
      );
    expect(snoozeCall).toBeDefined();
    expect(container.querySelector('[aria-label="工作详情"]')?.textContent).toContain("完整邮件 102");
  });

  it("stays on a multi-action card when completing the first of two pending actions", async () => {
    const multiCard: FocusCard = {
      key: "situation:sit-multi",
      title: "多步骤上线准备",
      section: "today",
      reasons: ["due_today"],
      situation: {
        situation_id: "sit-multi",
        version: 1,
        title: "多步骤上线准备",
        status: "active",
        priority: "P0",
        deadline_at: "2026-09-08T18:00:00+08:00",
        next_follow_up_at: null,
        waiting_on: null,
        reviewed_inbound_id: 0,
        latest_inbound_id: 0,
        email_ids: [],
        thread_ids: [],
      },
      actions: [
        {
          id: 901,
          version: 1,
          email_id: 101,
          description: "第一步检查",
          status: "pending",
          priority: "high",
          deadline: "2026-09-08",
          planned_for: null,
          snoozed_until: null,
          situation_id: "sit-multi",
        },
        {
          id: 902,
          version: 1,
          email_id: 101,
          description: "第二步确认",
          status: "pending",
          priority: "normal",
          deadline: "2026-09-08",
          planned_for: null,
          snoozed_until: null,
          situation_id: "sit-multi",
        },
      ],
      email_ids: [101],
      thread_ids: [],
    };
    let firstDone = false;
    stub((url) => {
      if (url.pathname.endsWith("/901/complete")) {
        firstDone = true;
        return response({ success: true, actionItem: { id: 901, version: 2 } });
      }
      if (url.pathname === "/api/today/focus" && url.searchParams.get("section") === "today") {
        const updated: FocusCard = {
          ...multiCard,
          actions: [
            { ...multiCard.actions[0], status: firstDone ? "done" : "pending" },
            multiCard.actions[1],
          ],
        };
        return response(feed("today", [updated]));
      }
      return undefined;
    });

    await render();
    await click("多步骤上线准备");
    const completeBtns = Array.from(container.querySelectorAll(".today-btn-action-complete")) as HTMLButtonElement[];
    await act(async () => completeBtns[0].click());
    // Must stay on multiCard so the user can finish action #2 instead of jumping to mail
    expect(container.querySelector('[aria-label="工作详情"]')?.textContent).toContain("多步骤上线准备");
    expect(container.querySelector('[aria-label="工作详情"]')?.textContent).toContain("第二步确认");
  });

  it("renders mini progress breakdown, contextual filters, merged idle empty state, pinned split, and plan capacity gauge", async () => {
    const waitingSit: FocusCard = {
      key: "situation:sit-w1",
      title: "等待财务盖章",
      section: "waiting",
      reasons: ["waiting"],
      situation: {
        situation_id: "sit-w1",
        version: 1,
        title: "等待财务盖章",
        status: "waiting",
        priority: "P1",
        deadline_at: null,
        next_follow_up_at: "2026-09-12T09:00:00+08:00",
        waiting_on: "财务部",
        reviewed_inbound_id: 1,
        latest_inbound_id: 1,
        email_ids: [110],
        thread_ids: [],
      },
      actions: [],
      email_ids: [110],
      thread_ids: [],
    };
    stub((url) => {
      if (url.pathname === "/api/today/work-summary") {
        return response({
          pending_actions_total: 4,
          completed_actions_today: 2,
          handled_mails_today: 1,
        });
      }
      if (url.pathname === "/api/today/focus" && url.searchParams.get("section") === "waiting") {
        return response(feed("waiting", [waitingSit]));
      }
      if (url.pathname === "/api/today/focus" && url.searchParams.get("section") === "tracking") {
        return response(feed("tracking", []));
      }
      return undefined;
    });

    await render();
    // Mini progress ring + portal popover breakdown
    expect(container.querySelector(".today-progress-ring")).not.toBeNull();
    const progressBtn = container.querySelector(".today-progress-summary") as HTMLButtonElement;
    await act(async () => progressBtn.click());
    const popover = document.querySelector(".today-done-popover");
    expect(popover?.textContent).toContain("已完成待办 2");
    expect(popover?.textContent).toContain("已处理邮件 1");
    expect(popover?.textContent).toContain("待办池 4 项");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });

    // Pinned split toggle selects first item immediately and persists preference
    const splitBtn = container.querySelector(".today-split-toggle") as HTMLButtonElement;
    expect(splitBtn).not.toBeNull();
    await act(async () => splitBtn.click());
    expect(splitBtn.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector('[aria-label="工作详情"]')?.textContent).toContain(task.title);
    await act(async () => splitBtn.click());
    expect(splitBtn.getAttribute("aria-pressed")).toBe("false");

    // Plan Today drawer renders capacity gauge
    await click("规划今天");
    expect(container.querySelector(".today-plan-capacity")?.textContent).toContain("今日已承载 1/5 件工作");
    expect(container.querySelector('[data-testid="today-plan-health"]')?.textContent).toBe("容量健康");
    expect(container.querySelector(".today-plan-drawer__footer")?.textContent).toContain("Esc");
    const closePlan = container.querySelector('[aria-label="关闭规划面板"]') as HTMLButtonElement;
    await act(async () => closePlan.click());

    // Waiting tab funnel filter omits '待我回复'
    await click("等待中");
    const filterBtn = container.querySelector(".zy-filter-popover__trigger") as HTMLButtonElement;
    await act(async () => filterBtn.click());
    const waitingLabels = Array.from(document.querySelectorAll(".today-filter-chip")).map((el) =>
      el.getAttribute("aria-label"),
    );
    expect(waitingLabels.some((label) => label?.startsWith("待我回复"))).toBe(false);

    // Tracking tab with 0 items hides filter button
    await click("持续跟踪");
    expect(container.querySelector(".zy-filter-popover__trigger")).toBeNull();
  });

  it("merges empty today and review sections into a single calm empty card when no work exists", async () => {
    stub((url) => {
      if (url.pathname === "/api/today/work-summary") {
        return response({ pending_actions_total: 0, completed_actions_today: 0, handled_mails_today: 0 });
      }
      if (url.pathname === "/api/today/focus") {
        return response(feed(url.searchParams.get("section") as FocusSection, []));
      }
      return undefined;
    });
    await render();
    expect(container.querySelectorAll(".today-empty")).toHaveLength(1);
    expect(container.textContent).toContain("今天暂无已安排事项");
    expect(container.textContent).toContain("待你回应的新进展也已清空");
    expect(container.querySelector(".today-filter-toolbar")).toBeNull();
  });

  it("blocks card hotkeys while progress popover is open and auto-advances after LinkedActionsDialog confirm", async () => {
    const linkedAction = {
      id: 611,
      version: 1,
      email_id: 102,
      description: "核对合同条款",
      status: "pending" as const,
      priority: "normal" as const,
      deadline: null,
      planned_for: null,
      snoozed_until: null,
      situation_id: null,
    };
    const mailWithAction: FocusCard = {
      ...mail,
      actions: [linkedAction],
    };
    let mailHandled = false;
    stub((url, init) => {
      if (url.pathname === "/api/today/work-summary") {
        return response({ pending_actions_total: mailHandled ? 0 : 2, completed_actions_today: 0, handled_mails_today: mailHandled ? 1 : 0 });
      }
      if (url.pathname === "/api/action-items" && url.searchParams.get("email_id") === "102") {
        return response({ items: [linkedAction] });
      }
      if (url.pathname === "/api/emails/102/triage" && init?.method === "PATCH") {
        mailHandled = true;
        return response({ success: true, triage: { version: 4 }, related_pending_count: 0, completed_actions: [611] });
      }
      if (url.pathname === "/api/today/focus" && url.searchParams.get("section") === "review") {
        return response(feed("review", mailHandled ? [] : [mailWithAction]));
      }
      return undefined;
    });

    await render();
    await click(mail.title);

    // Open portal progress popover -> 'e' must NOT triage selected item
    const progressBtn = container.querySelector(".today-progress-summary") as HTMLButtonElement;
    await act(async () => progressBtn.click());
    expect(document.querySelector('[aria-label="今日已闭环事项"]')).not.toBeNull();

    const triageCallsBefore = vi.mocked(fetch).mock.calls.filter(([u]) => String(u).includes("/triage")).length;
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "e", bubbles: true, cancelable: true }));
    });
    const triageCallsAfter = vi.mocked(fetch).mock.calls.filter(([u]) => String(u).includes("/triage")).length;
    expect(triageCallsAfter).toBe(triageCallsBefore);

    // Close popover with Escape, then trigger 处理并完成待办… -> confirming dialog auto-advances back to task
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('[aria-label="今日已闭环事项"]')).toBeNull();

    await click("处理并完成待办…");
    expect(container.textContent).toContain("核对合同条款");
    const checkbox = container.querySelector('.linked-actions-dialog input[type="checkbox"]') as HTMLInputElement;
    await act(async () => checkbox.click());
    const confirmBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("处理邮件并完成所选 1 项"),
    ) as HTMLButtonElement;
    await act(async () => confirmBtn.click());
    expect(container.querySelector('[aria-label="工作详情"]')?.textContent).toContain(task.title);
  });

  it("renders 3-state daily report capsule, auto-marks reviewed on drawer open, and supports live triage, suggest adoption, and history switching", async () => {
    let report1Reviewed: string | null = null;
    let triage101: string = "open";
    let adoptedAction102: {
      id: number;
      email_id: number;
      description: string;
      status: string;
      priority: string;
      version: number;
    } | null = null;

    const buildHydratedReport = (runId: string) => {
      if (runId === "2026-11-27-001") {
        return {
          run_id: "2026-11-27-001",
          report_date: "2026-11-27",
          batch_seq: 1,
          after_run_id: null,
          source_kind: "daily_workflow",
          report_version: "2",
          title: "2026-11-27 晨间日报",
          summary: "昨日晨报已全部清零。",
          counts: { total: 1, p0: 1, p1: 0, p2: 0 },
          delivery_status: "delivered",
          delivery: {},
          markdown: { file_root: "obsidian-archive", file_path: "2026-11-27-daily.md" },
          generated_at: "2026-11-27T08:00:00+08:00",
          delivered_at: "2026-11-27T08:05:00+08:00",
          reviewed_at: "2026-11-27T09:00:00+08:00",
          progress: {
            total_emails: 1,
            handled_emails: 1,
            priority_total: 1,
            priority_handled: 1,
            unhandled_priority_count: 0,
            created_actions: 0,
            completed_actions: 0,
            suggest_total: 0,
            suggest_adopted: 0,
            suggest_pending_count: 0,
          },
          priorities: [],
          actions: [],
          other_messages: [],
          connections: [
          {
            topic: "发布窗口关联",
            linked_emails: [
              {
                mail_index: 101,
                exists: true,
                subject: "Q4 采购合同终版盖章确认",
                triage_state: triage101,
              },
            ],
          },
        ],
        };
      }
      const priorityHandled = triage101 === "handled" ? 1 : 0;
      const unhandledPriority = 1 - priorityHandled;
      const todayDate = getCstTodayDateStr();
      return {
        run_id: "2026-11-28-001",
        report_date: todayDate,
        batch_seq: 1,
        after_run_id: "2026-11-27-001",
        source_kind: "daily_workflow",
        report_version: "2",
        title: `${todayDate} 晨间日报`,
        summary: "有 1 封 P0 合同需今天确认。",
        counts: { total: 2, p0: 1, p1: 0, p2: 1 },
        delivery_status: "delivered",
        delivery: {},
        markdown: { file_root: "obsidian-output", file_path: "2026-11-28-daily.md" },
        generated_at: "2026-11-28T08:00:00+08:00",
        delivered_at: "2026-11-28T08:05:00+08:00",
        reviewed_at: report1Reviewed,
        progress: {
          total_emails: 2,
          handled_emails: priorityHandled,
          priority_total: 1,
          priority_handled: priorityHandled,
          unhandled_priority_count: unhandledPriority,
          created_actions: adoptedAction102 ? 1 : 0,
          completed_actions: 0,
          suggest_total: 1,
          suggest_adopted: adoptedAction102 ? 1 : 0,
          suggest_pending_count: adoptedAction102 ? 0 : 1,
        },
        priorities: [
          {
            mail_index: 101,
            level: "P0",
            subject: "Q4 采购合同终版盖章确认",
            sender: "法务部 <legal@example.com>",
            date: "2026-11-28T07:50:00+08:00",
            interpretation: "需要今天 17:00 前确认用印清单。",
            reply_stance: "agree_with_conditions",
            suggested_reply: "确认用印清单无误，请按流程安排盖章。",
            risk: "逾期影响本月结算",
            email_live: {
              exists: true,
              subject: "Q4 采购合同终版盖章确认",
              from_name: "法务部",
              from_addr: "legal@example.com",
              date: "2026-11-28T07:50:00+08:00",
              thread_id: "thr-101",
              is_read: 0,
              has_attachment: 0,
              level: "P0",
              triage_state: triage101,
              triage_version: triage101 === "handled" ? 2 : 1,
              reply_status: "unreplied",
              pending_action_count: 0,
            },
          },
        ],
        actions: [
          {
            index: 0,
            mail_index: 102,
            description: "补充 Q1 扩容预算说明",
            outcome: "提交校准表",
            deadline: "2026-11-29T12:00:00+08:00",
            priority: "normal",
            disposition: "suggest",
            responsibility: { kind: "uncertain", rationale: "需确认口径" },
            email_live: {
              exists: true,
              subject: "年度算力预算校准",
              from_name: "财务",
              from_addr: "finance@example.com",
              date: "2026-11-28T07:55:00+08:00",
              thread_id: "thr-102",
              is_read: 1,
              has_attachment: 0,
              level: "P1",
              triage_state: "open",
              triage_version: 1,
              reply_status: "unreplied",
              pending_action_count: adoptedAction102 ? 1 : 0,
            },
            live_action: adoptedAction102,
          },
        ],
        other_messages: [
          {
            mail_index: 103,
            subject: "机房巡检通知",
            sender: "运维",
            interpretation: "仅知会",
            email_live: {
              exists: true,
              subject: "机房巡检通知",
              from_name: "运维",
              from_addr: "ops@example.com",
              date: "2026-11-28T07:45:00+08:00",
              thread_id: "thr-103",
              is_read: 0,
              has_attachment: 0,
              level: "P2",
              triage_state: "open",
              triage_version: 1,
              reply_status: "unreplied",
              pending_action_count: 0,
            },
          },
        ],
        connections: [
          {
            topic: "发布窗口关联",
            linked_emails: [
              {
                mail_index: 101,
                exists: true,
                subject: "Q4 采购合同终版盖章确认",
                triage_state: triage101,
              },
            ],
          },
        ],
      };
    };

    const reviewCalls: string[] = [];
    const triagePayloads: Array<{ url: string; body: unknown }> = [];
    const adoptPayloads: Array<{ url: string; body: unknown }> = [];

    stub((url, init) => {
      if (url.pathname === "/api/today/work-summary") {
        const hydrated = buildHydratedReport("2026-11-28-001");
        return response({
          pending_actions_total: 0,
          completed_actions_today: 0,
          handled_mails_today: triage101 === "handled" ? 1 : 0,
          awaiting_drafts_count: 0,
          unverified_deliveries_count: 0,
          failed_jobs_count: 0,
          session_needs_action: false,
          latest_report: {
            run_id: "2026-11-28-001",
            title: `${getCstTodayDateStr()} 晨间日报`,
            date: getCstTodayDateStr(),
            report_date: getCstTodayDateStr(),
            batch_seq: 1,
            deployed_at: `${getCstTodayDateStr()}T08:05:00+08:00`,
            status: "delivered",
            delivery_status: "delivered",
            summary: "有 1 封 P0 合同需今天确认。",
            counts: { total: 2, p0: 1, p1: 0, p2: 1 },
            has_structured_report: true,
            reviewed_at: report1Reviewed,
            unhandled_priority_count: hydrated.progress.unhandled_priority_count,
            file_root: "obsidian-output",
            file_path: "2026-11-28-daily.md",
          },
        });
      }
      if (url.pathname === "/api/daily-reports") {
        const todayDate = getCstTodayDateStr();
        return response({
          items: [
            {
              run_id: "2026-11-28-001",
              report_date: todayDate,
              batch_seq: 1,
              title: `${todayDate} 晨间日报`,
              summary: "有 1 封 P0 合同需今天确认。",
              counts: { total: 2, p0: 1, p1: 0, p2: 1 },
              delivery_status: "delivered",
              generated_at: "2026-11-28T08:00:00+08:00",
              delivered_at: "2026-11-28T08:05:00+08:00",
              reviewed_at: report1Reviewed,
              progress: buildHydratedReport("2026-11-28-001").progress,
            },
            {
              run_id: "2026-11-27-001",
              report_date: "2026-11-27",
              batch_seq: 1,
              title: "2026-11-27 晨间日报",
              summary: "昨日晨报已全部清零。",
              counts: { total: 1, p0: 1, p1: 0, p2: 0 },
              delivery_status: "delivered",
              generated_at: "2026-11-27T08:00:00+08:00",
              delivered_at: "2026-11-27T08:05:00+08:00",
              reviewed_at: "2026-11-27T09:00:00+08:00",
              progress: buildHydratedReport("2026-11-27-001").progress,
            },
          ],
          has_more: false,
        });
      }
      if (url.pathname === "/api/daily-reports/2026-11-28-001/review" && init?.method === "POST") {
        reviewCalls.push(url.pathname);
        report1Reviewed = "2026-11-28T09:10:00+08:00";
        return response({ success: true, report: buildHydratedReport("2026-11-28-001") });
      }
      if (url.pathname === "/api/daily-reports/2026-11-28-001") {
        return response({ report: buildHydratedReport("2026-11-28-001") });
      }
      if (url.pathname === "/api/daily-reports/2026-11-27-001") {
        return response({ report: buildHydratedReport("2026-11-27-001") });
      }
      if (url.pathname === "/api/emails/101/triage" && init?.method === "PATCH") {
        triagePayloads.push({ url: url.pathname, body: JSON.parse(String(init.body)) });
        triage101 = "handled";
        return response({ success: true, triage: { state: "handled", version: 2 } });
      }
      if (url.pathname === "/api/emails/102/actions" && init?.method === "POST") {
        adoptPayloads.push({ url: url.pathname, body: JSON.parse(String(init.body)) });
        adoptedAction102 = {
          id: 902,
          email_id: 102,
          description: "补充 Q1 扩容预算说明",
          status: "pending",
          priority: "normal",
          version: 1,
        };
        return response({ item: adoptedAction102 });
      }
      if (url.pathname === "/api/files/content") {
        const mdPath = url.searchParams.get("path");
        return {
          ok: true,
          status: 200,
          text: async () => (mdPath === "2026-11-27-daily.md" ? "# 昨日 Markdown 归档" : "# 今日 Markdown 全文"),
          json: async () => ({}),
        } as Response;
      }
      if (url.pathname === "/api/today/focus") {
        return response({ generated_at: "2026-11-28T09:00:00Z", sections: { today: [], waiting: [], snoozed: [], archived: [] } });
      }
      if (url.pathname === "/api/today/waiting-candidates") {
        return response({ results: [] });
      }
      return response({});
    });

    await render();
    const pillBefore = container.querySelector(".today-briefing-btn--unread") as HTMLButtonElement;
    expect(pillBefore).not.toBeNull();
    expect(pillBefore.getAttribute("aria-label")).toContain("1 条未读重点");

    await act(async () => pillBefore.click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Opening with no initialRunId performs only one /api/daily-reports fetch (no self-abort loop)
    const listFetchesAfterOpen = vi.mocked(fetch).mock.calls.filter(([u]) => String(u).startsWith("/api/daily-reports?"));
    expect(listFetchesAfterOpen).toHaveLength(1);
    expect(reviewCalls).toEqual(["/api/daily-reports/2026-11-28-001/review"]);
    expect(container.querySelector('[aria-label="晨报工作台"]')).not.toBeNull();
    expect(container.querySelector(".today-daily-report-drawer")?.textContent).toContain("发布窗口关联");
    expect(container.querySelector(".today-briefing-btn")?.getAttribute("title")).toContain("余 1 项");

    const openMoreMenu = async () => {
      const trigger = container.querySelector(".today-report-more-trigger") as HTMLButtonElement;
      expect(trigger).not.toBeNull();
      await act(async () => trigger.click());
    };
    const expandSummary = async () => {
      const toggle = container.querySelector(".today-report-brief-bar__toggle") as HTMLButtonElement;
      expect(toggle).not.toBeNull();
      await act(async () => toggle.click());
    };

    // View Markdown for report A, then return
    await openMoreMenu();
    await click("查看 Markdown");
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector(".today-report-preview-body")?.textContent).toContain("# 今日 Markdown 全文");
    await click("返回结构化视图");

    // Triage priority item directly inside drawer via collapsed quick button
    await click("已处理");
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(triagePayloads).toHaveLength(1);
    expect((triagePayloads[0].body as { state: string }).state).toBe("handled");

    // Adopt suggest action into action_items
    await click("+ 采纳为待办");
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(adoptPayloads).toHaveLength(1);
    expect((adoptPayloads[0].body as { description: string }).description).toBe("补充 Q1 扩容预算说明");

    // Switch to historical report B -> viewing Markdown must load B's file instead of A's cached text
    const select = container.querySelector(".today-report-history-select") as HTMLSelectElement;
    expect(select).not.toBeNull();
    await act(async () => {
      select.value = "2026-11-27-001";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await expandSummary();
    expect(container.querySelector(".today-daily-report-drawer")?.textContent).toContain("昨日晨报已全部清零");

    await openMoreMenu();
    await click("查看 Markdown");
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector(".today-report-preview-body")?.textContent).toContain("# 昨日 Markdown 归档");

    // Close drawer, open latest report via pill -> must show latest (2026-11-28), not stale B
    await click("关闭");
    const pillAfter = container.querySelector(".today-briefing-btn") as HTMLButtonElement;
    await act(async () => pillAfter.click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector(".today-daily-report-drawer")?.textContent).toContain("Q4 采购合同终版盖章确认");

    // Reverse linkage: expand priority card -> jump to original email -> open MailDetail -> click 查看完整晨报 → to target run_id
    const cardSummary = container.querySelector(".today-report-card__summary") as HTMLElement;
    expect(cardSummary).not.toBeNull();
    await act(async () => cardSummary.click());
    await click("查看原邮件");
    expect(container.textContent).toContain("完整邮件 101");
    await click("查看完整晨报 →");
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await expandSummary();
    expect(container.querySelector(".today-daily-report-drawer")?.textContent).toContain("昨日晨报已全部清零");

    // Background SSE version bump must NOT yank the user away from the currently selected historical report
    await act(async () => {
      root.render(<TodayPanel version={2} />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector(".today-daily-report-drawer")?.textContent).toContain("昨日晨报已全部清零");
  });

  it("updates card unread indicator in real time when inline MailDetail marks mail read or unread, and refreshes on classification change", async () => {
    const unreadMailCard: FocusCard = {
      ...mail,
      mail: { ...mail.mail!, is_read: 0 },
    };
    stub((url) => {
      if (url.pathname === "/api/today/focus" && url.searchParams.get("section") === "review") {
        return response(feed("review", [unreadMailCard]));
      }
      return undefined;
    });
    const onEmailReadChanges = vi.fn();
    const onEmailTriageChange = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<TodayPanel onEmailReadChanges={onEmailReadChanges} onEmailTriageChange={onEmailTriageChange} />));

    const row = () => container.querySelector('[data-card-key="email:102"]');
    expect(row()?.querySelector(".today-unread-dot")).not.toBeNull();

    await click(unreadMailCard.title);
    const markReadBtn = container.querySelector('[data-testid="mock-mark-read"]') as HTMLButtonElement;
    await act(async () => markReadBtn.click());
    expect(row()?.querySelector(".today-unread-dot")).toBeNull();
    expect(onEmailReadChanges).toHaveBeenCalledWith([{ emailId: 102, isRead: true }]);

    const markUnreadBtn = container.querySelector('[data-testid="mock-mark-unread"]') as HTMLButtonElement;
    await act(async () => markUnreadBtn.click());
    expect(row()?.querySelector(".today-unread-dot")).not.toBeNull();
    expect(onEmailReadChanges).toHaveBeenLastCalledWith([{ emailId: 102, isRead: false }]);

    const focusCallsBefore = vi.mocked(fetch).mock.calls.filter(([u]) => String(u).includes("/api/today/focus")).length;
    const changeLevelBtn = container.querySelector('[data-testid="mock-change-level"]') as HTMLButtonElement;
    await act(async () => changeLevelBtn.click());
    const focusCallsAfter = vi.mocked(fetch).mock.calls.filter(([u]) => String(u).includes("/api/today/focus")).length;
    expect(focusCallsAfter).toBeGreaterThan(focusCallsBefore);

    const markSpamBtn = container.querySelector('[data-testid="mock-mark-spam"]') as HTMLButtonElement;
    const focusBeforeSpam = vi.mocked(fetch).mock.calls.filter(([u]) => String(u).includes("/api/today/focus")).length;
    await act(async () => markSpamBtn.click());
    expect(onEmailTriageChange).toHaveBeenCalledWith(102, "spam");
    // When onEmailTriageChange is supplied, TodayPanel delegates refresh to the parent version bump (no duplicate local fetch)
    const focusAfterSpam = vi.mocked(fetch).mock.calls.filter(([u]) => String(u).includes("/api/today/focus")).length;
    expect(focusAfterSpam).toBe(focusBeforeSpam);

    // Standalone TodayPanel (without onEmailTriageChange) falls back to local refresh + work-summary
    await act(async () => root.unmount());
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<TodayPanel />));
    await click(unreadMailCard.title);
    const standaloneFocusBefore = vi.mocked(fetch).mock.calls.filter(([u]) => String(u).includes("/api/today/focus")).length;
    const standaloneSummaryBefore = vi.mocked(fetch).mock.calls.filter(([u]) => String(u).includes("/api/today/work-summary")).length;
    await act(async () => (container.querySelector('[data-testid="mock-mark-spam"]') as HTMLButtonElement).click());
    const standaloneFocusAfter = vi.mocked(fetch).mock.calls.filter(([u]) => String(u).includes("/api/today/focus")).length;
    const standaloneSummaryAfter = vi.mocked(fetch).mock.calls.filter(([u]) => String(u).includes("/api/today/work-summary")).length;
    expect(standaloneFocusAfter).toBeGreaterThan(standaloneFocusBefore);
    expect(standaloneSummaryAfter).toBeGreaterThan(standaloneSummaryBefore);
  });

  it("falls back to a neutral missing-today state instead of displaying a historical daily report as today's", async () => {
    const reviewCalls: string[] = [];
    stub((url, init) => {
      if (url.pathname === "/api/today/work-summary") {
        return response({
          pending_actions_total: 1,
          completed_actions_today: 0,
          handled_mails_today: 2,
          latest_report: {
            run_id: "2026-11-27-001",
            title: "2026-11-27 晨间日报",
            date: "2026-11-27",
            report_date: "2026-11-27",
            has_structured_report: true,
            reviewed_at: null,
            unhandled_priority_count: 1,
          },
        });
      }
      if (url.pathname === "/api/daily-reports") {
        return response({
          items: [
            {
              run_id: "2026-11-27-001",
              report_date: "2026-11-27",
              batch_seq: 1,
              title: "2026-11-27 晨间日报",
              summary: "历史晨报摘要",
              counts: { total: 1, p0: 1, p1: 0, p2: 0 },
              delivery_status: "delivered",
              generated_at: "2026-11-27T08:00:00+08:00",
              delivered_at: "2026-11-27T08:05:00+08:00",
              reviewed_at: null,
              progress: {
                total_emails: 1, handled_emails: 0, priority_total: 1, priority_handled: 0,
                unhandled_priority_count: 1, created_actions: 0, completed_actions: 0,
                suggest_total: 0, suggest_adopted: 0, suggest_pending_count: 0,
              },
            },
          ],
          has_more: false,
        });
      }
      if (url.pathname === "/api/daily-reports/2026-11-27-001/review" && init?.method === "POST") {
        reviewCalls.push(url.pathname);
        return response({ success: true, report: { run_id: "2026-11-27-001", reviewed_at: "2026-12-01T09:00:00+08:00" } });
      }
      if (url.pathname === "/api/daily-reports/2026-11-27-001") {
        return response({
          report: {
            run_id: "2026-11-27-001",
            report_date: "2026-11-27",
            batch_seq: 1,
            after_run_id: null,
            source_kind: "daily_workflow",
            report_version: "2",
            title: "2026-11-27 晨间日报",
            summary: "历史晨报摘要",
            counts: { total: 1, p0: 1, p1: 0, p2: 0 },
            delivery_status: "delivered",
            delivery: {},
            markdown: null,
            generated_at: "2026-11-27T08:00:00+08:00",
            delivered_at: "2026-11-27T08:05:00+08:00",
            reviewed_at: null,
            progress: {
              total_emails: 1, handled_emails: 0, priority_total: 1, priority_handled: 0,
              unhandled_priority_count: 1, created_actions: 0, completed_actions: 0,
              suggest_total: 0, suggest_adopted: 0, suggest_pending_count: 0,
            },
            priorities: [], actions: [], other_messages: [], connections: [],
          },
        });
      }
      if (url.pathname === "/api/today/focus") {
        return response(feed(url.searchParams.get("section") as FocusSection, []));
      }
      return undefined;
    });

    await render();

    // Zero-inbox hides redundant visible '今天要做' header
    expect(container.querySelector("header.today-section-heading")).toBeNull();

    // Command bar briefing button must NOT show stale historical date or unread indicator
    const pill = container.querySelector(".today-briefing-btn") as HTMLButtonElement;
    expect(pill).not.toBeNull();
    expect(pill.getAttribute("title")).toContain("查看晨间日报和定时设置");
    expect(pill.getAttribute("title")).not.toContain("2026-11-27");
    expect(container.querySelector(".today-briefing-btn--unread")).toBeNull();

    // Opening drawer renders today-missing empty card instead of auto-showing historical report
    await act(async () => pill.click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector(".today-report-empty-card")?.textContent).toContain("今日暂未生成晨间日报");
    expect(container.querySelector(".today-daily-report-drawer")?.textContent).not.toContain("历史晨报摘要");
    expect(reviewCalls).toEqual([]);

    // Explicitly choosing historical report loads it with archive badge and notice
    await click("查看最近历史晨报（2026-11-27）");
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector(".today-daily-report-drawer")?.textContent).toContain("历史归档 · 2026-11-27");
    expect(container.querySelector(".today-report-archive-notice")?.textContent).toContain("当前正在查阅历史归档晨报");
    const summaryToggle = container.querySelector(".today-report-brief-bar__toggle") as HTMLButtonElement;
    expect(summaryToggle).not.toBeNull();
    await act(async () => summaryToggle.click());
    expect(container.querySelector(".today-daily-report-drawer")?.textContent).toContain("历史晨报摘要");
  });

  it("supports keyboard navigation on filter pills and offers one-click recovery when a filter has zero matches", async () => {
    const todayActionCard: FocusCard = {
      key: "action:901",
      section: "today",
      title: "提交季度总结",
      reasons: ["due_today"],
      situation: null,
      mail: null,
      actions: [
        {
          id: 901,
          version: 1,
          email_id: 901,
          situation_id: null,
          description: "提交季度总结",
          priority: "normal",
          status: "pending",
          deadline: "2026-12-11",
          planned_for: "2026-12-11",
          snoozed_until: null,
        },
      ],
      email_ids: [],
      thread_ids: [],
    };

    stub((url) => {
      if (url.pathname === "/api/today/focus") {
        const section = url.searchParams.get("section") as FocusSection;
        return response(feed(section, section === "today" ? [todayActionCard] : []));
      }
      return undefined;
    });

    await render();

    const filterTrigger = container.querySelector(".zy-filter-popover__trigger") as HTMLButtonElement;
    expect(filterTrigger).not.toBeNull();
    await act(async () => filterTrigger.click());
    const radioGroup = document.querySelector(".today-filter-chips") as HTMLElement;
    expect(radioGroup).not.toBeNull();
    const radios = Array.from(radioGroup.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    expect(radios.length).toBe(4);
    expect(radios[0].getAttribute("aria-checked")).toBe("true");

    // ArrowRight moves selection to '紧急/逾期' (0 matches) and renders empty-filter recovery CTA
    await act(async () => {
      radios[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    const nextRadios = Array.from(document.querySelectorAll<HTMLButtonElement>('.today-filter-chips [role="radio"]'));
    expect(nextRadios[1].getAttribute("aria-checked")).toBe("true");
    const emptyBox = container.querySelector(".today-filter-empty");
    expect(emptyBox).not.toBeNull();
    expect(emptyBox?.textContent).toContain("查看全部 (1)");

    // Clicking recovery CTA returns to '全部' and restores the visible card
    const resetBtn = emptyBox?.querySelector("button") as HTMLButtonElement;
    await act(async () => resetBtn.click());
    const restoredRadios = Array.from(document.querySelectorAll<HTMLButtonElement>('.today-filter-chips [role="radio"]'));
    expect(restoredRadios[0].getAttribute("aria-checked")).toBe("true");
    expect(container.querySelector(".today-filter-empty")).toBeNull();
    expect(container.textContent).toContain("提交季度总结");

    // Modifier keys should not hijack browser shortcuts on radiogroup
    await act(async () => {
      restoredRadios[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, bubbles: true }));
    });
    expect(restoredRadios[0].getAttribute("aria-checked")).toBe("true");

    // Tablist supports roving tabIndex and ArrowRight switching
    const tablist = container.querySelector('[role="tablist"]') as HTMLElement;
    expect(tablist).not.toBeNull();
    const tabs = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs[0].getAttribute("tabindex")).toBe("0");
    expect(tabs[1].getAttribute("tabindex")).toBe("-1");
    await act(async () => {
      tabs[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(tabs[1].getAttribute("tabindex")).toBe("0");
  });


  it("plan drawer opens without a search box, closes on Escape, and snooze menu supports arrow navigation", async () => {
    const cardA: FocusCard = {
      key: "action:601",
      section: "today",
      title: "季度复盘材料",
      reasons: ["due_today"],
      situation: null,
      actions: [
        {
          id: 601,
          version: 1,
          email_id: 601,
          situation_id: null,
          description: "季度复盘材料",
          priority: "normal",
          status: "pending",
          deadline: "2026-12-14",
          planned_for: "2026-12-14",
          snoozed_until: null,
        },
      ],
      email_ids: [],
      thread_ids: [],
    };
    stub((url) => {
      if (url.pathname === "/api/today/focus") {
        const section = url.searchParams.get("section") as FocusSection;
        return response(feed(section, section === "today" ? [cardA] : []));
      }
      if (url.pathname === "/api/action-items") {
        return response({ items: [] });
      }
      return undefined;
    });

    await render();

    // 1. Test snooze menu keyboard ArrowDown navigation and Escape focus restoration
    const snoozeTrigger = container.querySelector<HTMLButtonElement>(".today-snooze-wrap > button");
    expect(snoozeTrigger).not.toBeNull();
    await act(async () => snoozeTrigger!.click());
    const menuItems = Array.from(container.querySelectorAll<HTMLButtonElement>('.today-snooze-menu [role="menuitem"]'));
    expect(menuItems.length).toBeGreaterThanOrEqual(3);
    await act(async () => {
      container.querySelector(".today-snooze-wrap")?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(menuItems[0]);
    await act(async () => {
      container.querySelector(".today-snooze-wrap")?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(menuItems[1]);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(container.querySelector(".today-snooze-menu")).toBeNull();
    expect(document.activeElement).toBe(snoozeTrigger);

    // 2. Test plan drawer renders without a search box and closes on Escape
    const planBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.trim() === "规划今天",
    );
    await act(async () => {
      planBtn?.click();
      await Promise.resolve();
    });
    expect(container.querySelector(".today-plan-drawer")).not.toBeNull();
    expect(container.querySelector(".today-plan-drawer__search")).toBeNull();
    expect(container.querySelector('input[type="search"]')).toBeNull();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(container.querySelector(".today-plan-drawer")).toBeNull();
  });

  it("renders single-row today-subnav with funnel FilterPopover and keeps header progress/briefing uncluttered", async () => {
    const reviewCard = {
      key: "mail:501",
      section: "review",
      title: "需要回复的邮件",
      reasons: ["direct_mail"],
      primary_reason: "direct_mail",
      summary: "请确认方案",
      email_ids: [501],
      thread_ids: ["t-501"],
      actions: [],
      mail: {
        id: 501,
        subject: "需要回复的邮件",
        from_addr: "alice@example.com",
        date: "2026-12-28T09:00:00+08:00",
        is_read: false,
        triage_state: "open",
        triage_version: 1,
      },
    } as unknown as FocusCard;

    stub((url) => {
      if (url.pathname === "/api/today/focus") {
        const section = url.searchParams.get("section") as FocusSection;
        return response(feed(section, section === "review" ? [reviewCard] : []));
      }
      return undefined;
    });

    await render();

    const header = container.querySelector(".today-overview__header");
    const subnav = header?.querySelector(".today-subnav");
    const scrollArea = container.querySelector(".today-list-scroll");
    expect(header).not.toBeNull();
    expect(subnav).not.toBeNull();
    expect(scrollArea).not.toBeNull();
    expect(subnav?.querySelector('[role="tablist"]')).not.toBeNull();
    expect(subnav?.querySelector(".zy-filter-popover__trigger")).not.toBeNull();
    expect(scrollArea?.querySelector(".today-filter-chips")).toBeNull();
    expect(container.querySelector(".today-cockpit")).toBeNull();
    expect(container.querySelector(".today-progress-ring")).not.toBeNull();
    expect(container.querySelector(".today-briefing-btn")).not.toBeNull();
  });

  it("Sprint 1: closes plan drawer arithmetic with follow_up cards, switches linked A+B drawers, and reflects auto-split state", async () => {
    const overdueCard: FocusCard = {
      key: "action:911",
      title: "逾期事项",
      section: "today",
      reasons: ["overdue"],
      situation: null,
      actions: [{ id: 911, version: 1, email_id: 211, description: "逾期事项", status: "pending", priority: "high", deadline: "2020-01-01", planned_for: null, snoozed_until: null, situation_id: null }],
      email_ids: [211],
      thread_ids: [],
    };
    const dueCard: FocusCard = {
      key: "action:912",
      title: "今日截止事项",
      section: "today",
      reasons: ["due_today"],
      situation: null,
      actions: [{ id: 912, version: 1, email_id: 212, description: "今日截止事项", status: "pending", priority: "normal", deadline: getCstTodayDateStr(), planned_for: null, snoozed_until: null, situation_id: null }],
      email_ids: [212],
      thread_ids: [],
    };
    const followUpCard: FocusCard = {
      key: "action:913",
      title: "持续跟进事项",
      section: "today",
      reasons: ["follow_up"],
      situation: null,
      actions: [{ id: 913, version: 1, email_id: 213, description: "持续跟进事项", status: "pending", priority: "normal", deadline: null, planned_for: getCstTodayDateStr(), snoozed_until: null, situation_id: null }],
      email_ids: [213],
      thread_ids: [],
    };
    stub((url) => {
      if (url.pathname === "/api/today/focus" && url.searchParams.get("section") === "today") {
        return response(feed("today", [overdueCard, dueCard, followUpCard]));
      }
      if (url.pathname === "/api/daily-reports") return response({ items: [] });
      if (url.pathname === "/api/daily-schedule/status") return response({ status: "disabled", has_plan_hint: false, expired: false, provider: null, verified_at: null, mailbox_hint: "a***@example.com" });
      return undefined;
    });
    await render();

    await click("逾期事项");
    const splitBtn = container.querySelector(".today-split-toggle") as HTMLButtonElement;
    expect(splitBtn.getAttribute("aria-pressed")).toBe("true");
    await act(async () => splitBtn.click());
    expect(splitBtn.getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector(".today-inspector")).toBeNull();

    await click("规划今天");
    const capText = container.querySelector(".today-plan-capacity")?.textContent || "";
    expect(capText).toContain("今日已承载 3/5 件工作");
    expect(capText).toContain("逾期 1 · 今日截止 1 · 持续跟进/已安排 1");
    expect(container.querySelector('[data-testid="today-plan-health"]')?.textContent).toBe("容量健康");
    expect(container.querySelector(".today-plan-drawer__footer")?.textContent).toContain("Esc");

    const reportTab = Array.from(container.querySelectorAll<HTMLButtonElement>(".today-drawer-tab")).find((b) =>
      b.textContent?.includes("晨报重点"),
    );
    expect(reportTab).toBeDefined();
    await act(async () => reportTab!.click());
    expect(container.querySelector(".today-daily-report-drawer")).not.toBeNull();
    const planTab = Array.from(container.querySelectorAll<HTMLButtonElement>(".today-drawer-tab")).find((b) =>
      b.textContent?.includes("规划今天"),
    );
    expect(planTab).toBeDefined();
    await act(async () => planTab!.click());
    expect(container.querySelector(".today-plan-drawer")).not.toBeNull();
  });

  it("shows near-limit/overloaded health states and card-vs-action reconciliation note in TodayPlanDrawer", async () => {
    const mkCard = (i: number, actionCount: number, reason: "overdue" | "due_today" = "due_today"): FocusCard => ({
      key: `card:${i}`,
      title: `工作 ${i}`,
      section: "today",
      reasons: [reason],
      situation: null,
      actions: Array.from({ length: actionCount }, (_, k) => ({
        id: i * 10 + k,
        version: 1,
        email_id: i,
        description: `待办 ${i}-${k}`,
        status: "pending",
        priority: "normal",
        deadline: getCstTodayDateStr(),
        planned_for: null,
        snoozed_until: null,
        situation_id: null,
      })),
      email_ids: [i],
      thread_ids: [],
    });

    // 4 cards (near limit), 5 actions + 1 card with 0 actions
    const nearCards = [mkCard(1, 2, "overdue"), mkCard(2, 2), mkCard(3, 1), mkCard(4, 0)];
    stub((url) => {
      if (url.pathname === "/api/today/focus" && url.searchParams.get("section") === "today") {
        return response(feed("today", nearCards));
      }
      if (url.pathname === "/api/daily-reports") return response({ items: [] });
      if (url.pathname === "/api/daily-schedule/status") return response({ status: "disabled", has_plan_hint: false, expired: false, provider: null, verified_at: null, mailbox_hint: "a***@example.com" });
      return undefined;
    });
    await render();
    await click("规划今天");
    expect(container.querySelector(".today-plan-capacity")?.textContent).toContain("今日已承载 4/5 件工作");
    expect(container.querySelector('[data-testid="today-plan-health"]')?.textContent).toBe("接近上限");
    const note = container.querySelector('[data-testid="today-plan-reconcile-note"]')?.textContent ?? "";
    expect(note).toContain("5 条待办动作");
    expect(note).toContain("1 项无待办的邮件/跟进事项");
    await act(async () => {
      (container.querySelector('[aria-label="关闭规划面板"]') as HTMLButtonElement).click();
    });

    // 6 cards (overloaded)
    const overloadedCards = [mkCard(1, 1, "overdue"), mkCard(2, 1), mkCard(3, 1), mkCard(4, 1), mkCard(5, 1), mkCard(6, 1)];
    stub((url) => {
      if (url.pathname === "/api/today/focus" && url.searchParams.get("section") === "today") {
        return response(feed("today", overloadedCards));
      }
      if (url.pathname === "/api/daily-reports") return response({ items: [] });
      if (url.pathname === "/api/daily-schedule/status") return response({ status: "disabled", has_plan_hint: false, expired: false, provider: null, verified_at: null, mailbox_hint: "a***@example.com" });
      return undefined;
    });
    await act(async () => root.unmount());
    container.remove();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await render();
    await click("规划今天");
    expect(container.querySelector(".today-plan-capacity")?.textContent).toContain("今日已承载 6/5 件工作");
    expect(container.querySelector('[data-testid="today-plan-health"]')?.textContent).toBe("已超载");
    expect(container.querySelector(".today-plan-capacity--overloaded")).not.toBeNull();
  });

  it("TD-002: separates overdue items into 今日必办（自动纳入） instead of duplicating in 待选工作", async () => {
    const overdueTask: FocusCard = {
      key: "action:901",
      title: "补交脱敏说明",
      section: "today",
      reasons: ["overdue"],
      situation: null,
      actions: [
        {
          id: 901,
          version: 1,
          email_id: 201,
          description: "补交脱敏说明",
          status: "pending",
          priority: "high",
          deadline: "2020-01-01",
          planned_for: null,
          snoozed_until: null,
          situation_id: null,
        },
      ],
      email_ids: [201],
      thread_ids: [],
    };
    const futureTask: FocusCard = {
      key: "action:902",
      title: "下月文档归档",
      section: "tracking",
      reasons: ["tracking"],
      situation: null,
      actions: [
        {
          id: 902,
          version: 1,
          email_id: 202,
          description: "下月文档归档",
          status: "pending",
          priority: "normal",
          deadline: null,
          planned_for: null,
          snoozed_until: null,
          situation_id: null,
        },
      ],
      email_ids: [202],
      thread_ids: [],
    };
    stub((url) => {
      if (url.pathname === "/api/today/focus" && url.searchParams.get("section") === "today") {
        return response(feed("today", [overdueTask]));
      }
      if (url.pathname === "/api/today/focus" && url.searchParams.get("section") === "tracking") {
        return response(feed("tracking", [futureTask]));
      }
      return undefined;
    });
    await render();
    await click("规划今天");
    const dialog = container.querySelector('[role="dialog"][aria-label="规划今天的工作"]')!;
    const groups = Array.from(dialog.querySelectorAll(".today-plan-group"));
    const mustDoGroup = groups.find((g) => g.textContent?.includes("今日必办（自动纳入）"));
    const candidateGroup = groups.find((g) => g.textContent?.includes("待选工作"));
    expect(mustDoGroup?.textContent).toContain("补交脱敏说明");
    expect(mustDoGroup?.textContent).toContain("已在今日");
    expect(candidateGroup?.textContent).not.toContain("补交脱敏说明");
    expect(candidateGroup?.textContent).toContain("下月文档归档");
  });

  it("TD-009: initializes directly into 等待中 when URL contains ?today=waiting", async () => {
    window.history.replaceState(null, "", "/?today=waiting");
    stub();
    await render();
    const waitingTab = Array.from(container.querySelectorAll('[role="tab"]')).find((b) =>
      b.textContent?.includes("等待中"),
    );
    expect(waitingTab?.getAttribute("aria-selected")).toBe("true");
  });

  it("PR review: hides empty filter toolbar when only collapsed upcoming cards exist and keeps CST midnight UTC deadlines out of 今日必办", async () => {
    const cstToday = getCstTodayDateStr();
    const tomorrowUtcIso = `${cstToday}T17:00:00.000Z`; // CST next day 01:00
    const upcomingTask: FocusCard = {
      key: "action:903",
      title: "明日凌晨一点截止",
      section: "upcoming",
      reasons: ["upcoming"],
      situation: null,
      actions: [
        {
          id: 903,
          version: 1,
          email_id: 203,
          description: "明日凌晨一点截止",
          status: "pending",
          priority: "normal",
          deadline: tomorrowUtcIso,
          planned_for: null,
          snoozed_until: null,
          situation_id: null,
        },
      ],
      email_ids: [203],
      thread_ids: [],
    };
    stub((url) => {
      if (url.pathname === "/api/today/focus" && url.searchParams.get("section") === "today") {
        return response(feed("today", []));
      }
      if (url.pathname === "/api/today/focus" && url.searchParams.get("section") === "review") {
        return response(feed("review", []));
      }
      if (url.pathname === "/api/today/focus" && url.searchParams.get("section") === "upcoming") {
        return response(feed("upcoming", [upcomingTask]));
      }
      return undefined;
    });
    await render();
    expect(container.querySelector(".today-filter-toolbar")).toBeNull();
    await click("规划今天");
    const dialog = container.querySelector('[role="dialog"][aria-label="规划今天的工作"]')!;
    const groups = Array.from(dialog.querySelectorAll(".today-plan-group"));
    const mustDoGroup = groups.find((g) => g.textContent?.includes("今日必办（自动纳入）"));
    const candidateGroup = groups.find((g) => g.textContent?.includes("待选工作"));
    expect(mustDoGroup?.textContent || "").not.toContain("明日凌晨一点截止");
    expect(candidateGroup?.textContent).toContain("明日凌晨一点截止");
  });

  it("PR review: syncs ?today= URL parameter on mount when initialViewState restores a non-default tab", async () => {
    window.history.replaceState(null, "", "/");
    stub();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root.render(
        <TodayPanel
          initialViewState={{
            tracking: true,
            activeTab: "tracking",
            selectedKey: null,
            reading: null,
            filterCategory: "all",
            listScrollTop: 0,
            detailScrollTop: 0,
            loadedCounts: { today: 0, review: 0, tracking: 0 },
          }}
        />,
      ),
    );
    expect(window.location.search).toContain("today=tracking");
  });

  it("BUG-04 & UI-15: Escape closes only open snooze menu in split view and 等待中 tab renders matching H1", async () => {
    window.history.replaceState(null, "", "/");
    stub();
    await render();

    const firstCard = container.querySelector<HTMLElement>("[data-card-key]");
    expect(firstCard).not.toBeNull();
    const openTarget = firstCard!.querySelector<HTMLButtonElement>("button.today-row-select");
    expect(openTarget).not.toBeNull();
    await act(async () => openTarget!.click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const inspector = () => container.querySelector('aside.today-inspector[aria-label="工作处理区"]');
    expect(inspector()).not.toBeNull();

    const snoozeTrigger = container.querySelector<HTMLButtonElement>(".today-snooze-wrap > button");
    expect(snoozeTrigger).not.toBeNull();

    await act(async () => snoozeTrigger!.click());
    expect(container.querySelector(".today-snooze-menu")).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });

    expect(container.querySelector(".today-snooze-menu")).toBeNull();
    expect(inspector()).not.toBeNull();

    await click("等待中");
    expect(container.querySelector("h1")?.textContent?.trim()).toBe("等待中");
  });
});
