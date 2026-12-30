import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TodayWorkDetail } from "./TodayWorkDetail";
import { FocusCard } from "../types";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

const mockCard: FocusCard = {
  key: "situation:sit-101",
  section: "today",
  title: "数据库主备切换演练",
  reasons: ["due_today"],
  situation: {
    situation_id: "sit-101",
    version: 4,
    title: "数据库主备切换演练",
    status: "active",
    priority: "P0",
    deadline_at: "2026-09-08T18:00:00+08:00",
    next_follow_up_at: "2026-09-08T14:00:00+08:00",
    waiting_on: "DBA 负责人确认",
    reviewed_inbound_id: 12,
    latest_inbound_id: 15,
    email_ids: [301, 302],
    thread_ids: ["th-300"],
  },
  actions: [
    {
      id: 601,
      version: 2,
      email_id: 301,
      description: "核对切换步骤",
      status: "pending",
      priority: "high",
      deadline: "2026-09-08",
      situation_id: "sit-101",
      planned_for: null,
      snoozed_until: null,
    },
  ],
  email_ids: [301, 302],
  thread_ids: ["th-300"],
};

describe("TodayWorkDetail Component", () => {
  it("triggers review with the observed inbound ID when clicking '我已了解'", async () => {
    const onReview = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TodayWorkDetail
          card={mockCard}
          onReviewSituation={onReview}
        />
      );
    });

    // Button visible because latest_inbound_id 15 > reviewed_inbound_id 12
    const reviewBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("我已了解")
    );
    expect(reviewBtn).toBeDefined();

    await act(async () => {
      reviewBtn?.click();
    });

    expect(onReview).toHaveBeenCalledWith("sit-101", 4, 15);
  });

  it("supports planning for today and snoozing an action item", async () => {
    const onPlan = vi.fn();
    const onSnooze = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TodayWorkDetail
          card={mockCard}
          onPlanAction={onPlan}
          onSnoozeAction={onSnooze}
        />
      );
    });

    const planBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("安排今天")
    );
    expect(planBtn).toBeDefined();
    await act(async () => {
      planBtn?.click();
    });
    expect(onPlan).toHaveBeenCalledWith(601, 2);

    const snoozeTrigger = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("推迟")
    );
    expect(snoozeTrigger).toBeDefined();
    await act(async () => {
      snoozeTrigger?.click();
    });
    const tomorrowBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("明天上午")
    );
    expect(tomorrowBtn).toBeDefined();
    await act(async () => {
      tomorrowBtn?.click();
    });
    expect(onSnooze).toHaveBeenCalledWith(601, 2, expect.any(String));
  });

  it("supports attaching and detaching an action item to/from a situation", async () => {
    const onAttach = vi.fn();
    const onDetach = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TodayWorkDetail
          card={mockCard}
          onAttachAction={onAttach}
          onDetachAction={onDetach}
        />
      );
    });

    // Currently attached to sit-101
    const detachBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("解除归属")
    );
    expect(detachBtn).toBeDefined();

    await act(async () => {
      detachBtn?.click();
    });
    expect(onDetach).toHaveBeenCalledWith(601, 2);
  });

  it("displays friendly chinese error and pending action list when ending tracking is blocked", async () => {
    const onCompleteSituation = vi.fn().mockRejectedValue({
      code: "SITUATION_HAS_PENDING_ACTIONS",
      message: "Cannot complete situation with pending action items",
      details: {
        pending_actions: [{ id: 601, description: "核对切换步骤" }],
      },
    });

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TodayWorkDetail
          card={mockCard}
          onCompleteSituation={onCompleteSituation}
        />
      );
    });

    const endBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("结束跟踪")
    );
    expect(endBtn).toBeDefined();

    await act(async () => {
      endBtn?.click();
    });

    expect(onCompleteSituation).toHaveBeenCalledWith("sit-101", 4);
    expect(container.textContent).not.toContain("Cannot complete situation");
    expect(container.textContent).toContain("无法结束跟踪：当前事项下仍有未完成的待办事项");
    expect(container.textContent).toContain("核对切换步骤");
    expect(container.textContent).toContain("（#601）");
  });

  it("warns about local-only reopen when reopening a feishu-linked action", async () => {
    const cardWithDoneFeishuAction: FocusCard = {
      ...mockCard,
      actions: [
        {
          id: 602,
          version: 5,
          email_id: 301,
          description: "已完成的飞书关联任务",
          status: "done",
          priority: "normal",
          deadline: null,
          situation_id: null,
          planned_for: null,
          snoozed_until: null,
        },
      ],
    };

    const onReopen = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TodayWorkDetail
          card={cardWithDoneFeishuAction}
          onReopenAction={onReopen}
        />
      );
    });

    const reopenBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("重新打开")
    );
    expect(reopenBtn).toBeDefined();

    await act(async () => {
      reopenBtn?.click();
    });

    expect(onReopen).toHaveBeenCalledWith(602, 5);
    // Warning displayed
    expect(container.textContent).toContain("重新打开仅恢复本地");
  });

  it("opens the human compose flow when clicking reply", async () => {
    const onOpenHumanCompose = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<TodayWorkDetail card={{ ...mockCard, email_ids: [301] }} onOpenHumanCompose={onOpenHumanCompose} />);
    });

    const replyBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("回复邮件"),
    );
    expect(replyBtn).toBeDefined();

    await act(async () => {
      replyBtn?.click();
    });

    expect(onOpenHumanCompose).toHaveBeenCalledWith({
      mode: "reply",
      sourceEmailId: mockCard.email_ids[0],
      replyScope: "sender",
    });
  });

  it("falls back to opening the related mail when the compose navigator is absent", async () => {
    const onSelectMailById = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<TodayWorkDetail card={{ ...mockCard, email_ids: [301] }} onSelectMailById={onSelectMailById} />);
    });

    const replyBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("回复邮件"),
    );
    expect(replyBtn).toBeDefined();

    await act(async () => {
      replyBtn?.click();
    });

    expect(onSelectMailById).toHaveBeenCalledWith(mockCard.email_ids[0]);
  });

  it("requires an explicit source for work linked to several mails and replies to that exact source", async () => {
    const onOpenHumanCompose = vi.fn();
    const onSelectMailById = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(() => root?.render(<TodayWorkDetail card={mockCard} onOpenHumanCompose={onOpenHumanCompose} onSelectMailById={onSelectMailById} />));
    const choose = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === "选择回复来源")!;
    await act(() => choose.click());
    expect(onOpenHumanCompose).not.toHaveBeenCalled();
    expect(onSelectMailById).not.toHaveBeenCalled();
    expect(choose.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("关联待办：核对切换步骤");
    await act(() => (container?.querySelector('[aria-label="查看相关邮件 2 的原文"]') as HTMLButtonElement).click());
    expect(onSelectMailById).toHaveBeenCalledWith(302);
    await act(() => (container?.querySelector('[aria-label="回复相关邮件 2"]') as HTMLButtonElement).click());
    expect(onOpenHumanCompose).toHaveBeenCalledExactlyOnceWith({ mode: "reply", sourceEmailId: 302, replyScope: "sender" });
  });

  it("keeps reply navigation disabled while the selected work is being updated", async () => {
    const onOpenHumanCompose = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(() => root?.render(<TodayWorkDetail card={mockCard} busy onOpenHumanCompose={onOpenHumanCompose} />));
    const choose = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === "选择回复来源")!;
    expect(choose.disabled).toBe(true);
    const reply = container.querySelector('[aria-label="回复相关邮件 2"]') as HTMLButtonElement;
    expect(reply.disabled).toBe(true);
    await act(() => reply.click());
    expect(onOpenHumanCompose).not.toHaveBeenCalled();
  });

  it("does not render duplicate '处理并完成待办…' button when mail has no pending actions", async () => {
    const directMailCard: FocusCard = {
      key: "email:888",
      section: "review",
      title: "关于推进年度培训考核线上填报工作的通知",
      reasons: ["direct_mail"],
      situation: null,
      actions: [],
      email_ids: [888],
      thread_ids: [],
      mail: {
        id: 888,
        subject: "关于推进年度培训考核线上填报工作的通知",
        from_name: "示例发件人",
        from_addr: "sender@example.com",
        date: "2026-09-21T15:47:00+08:00",
        snippet: "原文摘录内容",
      },
    };

    const onTriageMail = vi.fn();
    const onHandleMailWithActions = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TodayWorkDetail
          card={directMailCard}
          onTriageMail={onTriageMail}
          onHandleMailWithActions={onHandleMailWithActions}
        />,
      );
    });

    const buttons = Array.from(container.querySelectorAll("button"));
    const handleButton = buttons.find((b) => b.textContent?.includes("标记已处理"));
    const handleWithActionsButton = buttons.find((b) => b.textContent?.includes("处理并完成待办"));

    expect(handleButton).toBeDefined();
    expect(handleWithActionsButton).toBeUndefined();

    // Clicking 标记已处理 triggers triage
    await act(async () => {
      handleButton?.click();
    });
    expect(onTriageMail).toHaveBeenCalledWith(888, "handled");
  });

  it("renders '处理并完成待办…' button when mail has pending actions", async () => {
    const mailWithActionsCard: FocusCard = {
      key: "email:999",
      section: "review",
      title: "关于推进年度培训考核线上填报工作的通知",
      reasons: ["direct_mail"],
      situation: null,
      actions: [
        {
          id: 701,
          version: 1,
          email_id: 999,
          description: "组织专题学习并落实议题线上审批...",
          status: "pending",
          priority: "high",
          deadline: "2026-09-26",
          situation_id: null,
          planned_for: null,
          snoozed_until: null,
        },
      ],
      email_ids: [999],
      thread_ids: [],
      mail: {
        id: 999,
        subject: "关于推进年度培训考核线上填报工作的通知",
        from_name: "示例发件人",
        from_addr: "sender@example.com",
        date: "2026-09-21T15:47:00+08:00",
        snippet: "原文摘录内容",
      },
    };

    const onTriageMail = vi.fn();
    const onHandleMailWithActions = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TodayWorkDetail
          card={mailWithActionsCard}
          onTriageMail={onTriageMail}
          onHandleMailWithActions={onHandleMailWithActions}
        />,
      );
    });

    const buttons = Array.from(container.querySelectorAll("button"));
    const handleButton = buttons.find((b) => b.textContent?.includes("标记已处理"));
    const handleWithActionsButton = buttons.find((b) => b.textContent?.includes("处理并完成待办"));

    expect(handleButton).toBeDefined();
    expect(handleWithActionsButton).toBeDefined();

    await act(async () => {
      handleWithActionsButton?.click();
    });
    expect(onHandleMailWithActions).toHaveBeenCalledWith(999);
  });

  it("renders prominent complete situation action when a situation has no actions", async () => {
    const cardWithoutActions: FocusCard = {
      ...mockCard,
      actions: [],
    };
    const onCompleteSituation = vi.fn().mockResolvedValue(undefined);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TodayWorkDetail
          card={cardWithoutActions}
          onCompleteSituation={onCompleteSituation}
        />,
      );
    });

    expect(container.textContent).toContain("正在等待 DBA 负责人确认 反馈");
    const completeBtn = container.querySelector(".today-btn-action-complete") as HTMLButtonElement;
    expect(completeBtn).toBeDefined();
    expect(completeBtn.textContent).toContain("结束跟踪");

    await act(async () => {
      completeBtn.click();
    });
    expect(onCompleteSituation).toHaveBeenCalledWith("sit-101", 4);
  });

  it("supports + 转为待办 form, 跳过此待办 inline confirmation, email_summaries, and renderInlineMail", async () => {
    const onCreateAction = vi.fn().mockResolvedValue(undefined);
    const onSkipAction = vi.fn().mockResolvedValue(undefined);
    const mailCardWithSummary: FocusCard = {
      key: "email:888",
      section: "review",
      title: "季度预算审批",
      reasons: ["direct_mail"],
      situation: null,
      actions: [],
      email_ids: [888],
      thread_ids: ["th-888"],
      mail: {
        id: 888,
        subject: "季度预算审批",
        from_name: "CFO",
        from_addr: "cfo@example.com",
        date: "2026-09-08T09:30:00+08:00",
        snippet: "请审批",
      },
      email_summaries: [
        {
          id: 888,
          subject: "季度预算审批",
          from_name: "CFO",
          from_addr: "cfo@example.com",
          date: "2026-09-08T09:30:00+08:00",
        },
      ],
    };

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    // 1. Direct mail card: renderInlineMail + "+ 转为待办" + email_summaries
    await act(async () => {
      root?.render(
        <TodayWorkDetail
          card={mailCardWithSummary}
          onCreateAction={onCreateAction}
          renderInlineMail={(id, slot) => (
            <div>
              {slot?.headerClose}
              {slot?.primaryActions}
              {slot?.overflowItems}
              {slot?.inlineDrawer}
              <div data-testid="inline-mail">内联正文 #{id}</div>
            </div>
          )}
        />,
      );
    });

    expect(container.querySelector('[data-testid="inline-mail"]')?.textContent).toBe("内联正文 #888");
    expect(container.querySelector(".today-inline-context-bar")).toBeNull();
    expect(container.querySelector(".today-detail-title")).toBeNull();
    const openCreateBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("+ 转为待办"),
    );
    expect(openCreateBtn).toBeDefined();
    await act(async () => {
      openCreateBtn?.click();
    });

    const descInput = container.querySelector("#today-new-action-desc") as HTMLInputElement;
    expect(descInput).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(descInput, "反馈预算明细");
      descInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const form = container.querySelector("form.today-inline-create-form") as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(onCreateAction).toHaveBeenCalledWith(888, {
      description: "反馈预算明细",
      deadline: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      priority: "normal",
    });

    // 2. Action card: "跳过此待办" inline confirmation + email_summaries subject
    const cardWithSummaries: FocusCard = {
      ...mockCard,
      email_summaries: [
        {
          id: 301,
          subject: "切换窗口通知邮件",
          from_name: "运维",
          from_addr: "ops@example.com",
          date: "2026-09-08T08:00:00+08:00",
        },
      ],
    };
    await act(async () => {
      root?.render(
        <TodayWorkDetail
          card={cardWithSummaries}
          onSkipAction={onSkipAction}
        />,
      );
    });
    expect(container.textContent).toContain("切换窗口通知邮件");

    const skipBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("跳过此待办"),
    );
    expect(skipBtn).toBeDefined();
    await act(async () => {
      skipBtn?.click();
    });
    const confirmSkipBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("确认跳过"),
    );
    expect(confirmSkipBtn).toBeDefined();
    await act(async () => {
      confirmSkipBtn?.click();
    });
    expect(onSkipAction).toHaveBeenCalledWith(601, 2);
  });

  it("supports '+ 跟踪进展（等回复）' from direct mail overflow slot", async () => {
    const onTrackProgress = vi.fn().mockResolvedValue(undefined);
    const directCard: FocusCard = {
      key: "email:889",
      section: "review",
      title: "季度安全演练方案确认",
      reasons: ["direct_mail"],
      situation: null,
      actions: [],
      email_ids: [889],
      thread_ids: ["th-889"],
      mail: {
        id: 889,
        subject: "季度安全演练方案确认",
        from_name: "李四",
        from_addr: "lisi@example.com",
        date: "2026-09-08T10:00:00+08:00",
        thread_id: "th-889",
        level: "P0",
      },
    };
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TodayWorkDetail
          card={directCard}
          onTrackProgress={onTrackProgress}
          renderInlineMail={(id, slot) => (
            <div>
              {slot?.overflowItems}
              {slot?.inlineDrawer}
              <div data-testid="inline-mail">#{id}</div>
            </div>
          )}
        />,
      );
    });

    const trackBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("+ 跟踪进展（等回复）"),
    );
    expect(trackBtn).toBeDefined();
    await act(async () => trackBtn?.click());

    const form = container.querySelector("form.track-progress-form") as HTMLFormElement;
    expect(form).not.toBeNull();
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(onTrackProgress).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "季度安全演练方案确认",
        waiting_on: "李四",
        email_ids: [889],
        thread_ids: ["th-889"],
      }),
    );
  });

  it("expands situation metadata drawer by default when a waiting or follow-up situation resurfaces", async () => {
    const resurfacedCard: FocusCard = {
      key: "situation:sit_resurfaced",
      section: "review",
      title: "季度预算会签",
      reasons: ["new_mail"],
      situation: {
        situation_id: "sit_resurfaced",
        version: 2,
        title: "季度预算会签",
        description: "",
        priority: "P1",
        status: "waiting",
        deadline_at: null,
        next_follow_up_at: "2026-09-12T09:00:00+08:00",
        waiting_on: "财务部",
        reviewed_inbound_id: 100,
        latest_inbound_id: 102,
        email_ids: [100],
        thread_ids: ["th-budget"],
      },
      actions: [],
      email_ids: [100],
      thread_ids: ["th-budget"],
    };

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <TodayWorkDetail
          card={resurfacedCard}
          onUpdateSituation={vi.fn()}
        />,
      );
    });

    const details = container.querySelector("details.today-more") as HTMLDetailsElement;
    expect(details).not.toBeNull();
    expect(details.open).toBe(true);
    expect(container.textContent).toContain("更新等待/跟进信息");
  });

  it("provides one-click follow-up compose for waiting situations without auto-sending", async () => {
    const onOpenHumanCompose = vi.fn();
    const waitingCard: FocusCard = {
      key: "situation:sit_wait_followup",
      section: "waiting",
      title: "等待法务审核协议",
      reasons: ["waiting"],
      situation: {
        situation_id: "sit_wait_followup",
        version: 1,
        title: "等待法务审核协议",
        status: "waiting",
        priority: "P1",
        deadline_at: null,
        next_follow_up_at: "2026-09-12T09:00:00+08:00",
        waiting_on: "法务部",
        reviewed_inbound_id: 1,
        latest_inbound_id: 1,
        email_ids: [410],
        thread_ids: ["th-410"],
      },
      actions: [],
      email_ids: [410],
      thread_ids: ["th-410"],
    };

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <TodayWorkDetail
          card={waitingCard}
          onUpdateSituation={vi.fn()}
          onCompleteSituation={vi.fn()}
          onOpenHumanCompose={onOpenHumanCompose}
        />,
      );
    });

    const nudgeBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "起草催办邮件",
    );
    expect(nudgeBtn).toBeDefined();
    // TD-003: exactly one primary CTA (起草催办邮件) and one 结束跟踪 button
    const primaryButtons = Array.from(container.querySelectorAll("button.btn-primary"));
    expect(primaryButtons.map((b) => b.textContent?.trim())).toEqual(["起草催办邮件"]);
    const endTrackingButtons = Array.from(container.querySelectorAll("button")).filter(
      (b) => b.textContent?.trim() === "结束跟踪",
    );
    expect(endTrackingButtons).toHaveLength(1);
    await act(async () => nudgeBtn?.click());
    expect(onOpenHumanCompose).toHaveBeenCalledWith({
      mode: "reply",
      sourceEmailId: 410,
      replyScope: "sender",
    });
  });

  it("renders queue position controls with boundary guards and unified close label", async () => {
    const onSelectPrev = vi.fn();
    const onSelectNext = vi.fn();
    const onClose = vi.fn();
    const card: FocusCard = {
      key: "action:queue-1",
      section: "today",
      title: "审阅季度预算",
      reasons: ["due_today"],
      situation: null,
      actions: [],
      email_ids: [],
      thread_ids: [],
    };

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    // First item in a 3-item queue: Prev disabled, Next enabled
    await act(async () => {
      root?.render(
        <TodayWorkDetail
          card={card}
          queuePosition={{ index: 0, total: 3 }}
          onSelectPrev={onSelectPrev}
          onSelectNext={onSelectNext}
          onClose={onClose}
        />,
      );
    });

    const pos = container.querySelector(".today-detail-queue-pos");
    expect(pos?.textContent?.trim()).toBe("1 / 3");
    expect(pos?.getAttribute("aria-label")).toBe("第 1 条，共 3 条");
    const prevBtn = container.querySelector('button[aria-label="上一条工作"]') as HTMLButtonElement;
    const nextBtn = container.querySelector('button[aria-label="下一条工作"]') as HTMLButtonElement;
    const closeBtn = container.querySelector('button[aria-label="关闭工作详情"]') as HTMLButtonElement;
    expect(prevBtn.disabled).toBe(true);
    expect(nextBtn.disabled).toBe(false);
    expect(closeBtn).not.toBeNull();
    await act(async () => nextBtn.click());
    expect(onSelectNext).toHaveBeenCalledTimes(1);

    // Last item in queue: Next disabled, Prev enabled
    await act(async () => {
      root?.render(
        <TodayWorkDetail
          card={card}
          queuePosition={{ index: 2, total: 3 }}
          onSelectPrev={onSelectPrev}
          onSelectNext={onSelectNext}
          onClose={onClose}
        />,
      );
    });
    expect((container.querySelector('button[aria-label="上一条工作"]') as HTMLButtonElement).disabled).toBe(false);
    expect((container.querySelector('button[aria-label="下一条工作"]') as HTMLButtonElement).disabled).toBe(true);

    // Out-of-bounds or single-item queue hides queue navigation
    await act(async () => {
      root?.render(
        <TodayWorkDetail
          card={card}
          queuePosition={{ index: -1, total: 3 }}
          onSelectPrev={onSelectPrev}
          onSelectNext={onSelectNext}
        />,
      );
    });
    expect(container.querySelector(".today-detail-queue-nav")).toBeNull();

    await act(async () => {
      root?.render(
        <TodayWorkDetail
          card={card}
          queuePosition={{ index: 0, total: 1 }}
          onSelectPrev={onSelectPrev}
          onSelectNext={onSelectNext}
        />,
      );
    });
    expect(container.querySelector(".today-detail-queue-nav")).toBeNull();
  });

  it("closes open more-actions dropdown on Escape before bubbling and shows scannable situation summary", async () => {
    const cardA: FocusCard = {
      ...mockCard,
      key: "situation:a",
      situation: {
        ...mockCard.situation!,
        situation_id: "sit-a",
        priority: "P1",
        waiting_on: "法务部",
      },
    };
    const cardB: FocusCard = {
      ...mockCard,
      key: "situation:b",
      title: "第二条工作",
      actions: [{ ...mockCard.actions[0], id: 802, description: "第二条待办" }],
    };

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <TodayWorkDetail
          card={cardA}
          onCompleteAction={vi.fn()}
          onPlanAction={vi.fn()}
          onSelectMailById={vi.fn()}
        />,
      );
    });

    // Scannable situation summary inside <details>
    const situationMeta = container.querySelector(".today-more-summary-meta");
    expect(situationMeta?.textContent).toContain("重要");
    expect(situationMeta?.textContent ?? "").not.toMatch(/\bP[012]\b/);
    expect(container.querySelector(".today-metadata-grid")?.textContent ?? "").not.toMatch(/\bP[012]\b/);
    expect(situationMeta?.textContent).toContain("等待 法务部");

    // Open dropdown and press Escape -> dropdown closes, event is defaultPrevented, focus returns to summary
    const dropdown = container.querySelector<HTMLDetailsElement>(".today-more-dropdown");
    expect(dropdown).not.toBeNull();
    dropdown!.open = true;
    const escEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => {
      window.dispatchEvent(escEvent);
    });
    expect(dropdown?.open).toBe(false);
    expect(escEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(dropdown?.querySelector("summary"));

    // Switching cards remounts keyed dropdowns cleanly
    dropdown!.open = true;
    await act(async () => {
      root?.render(
        <TodayWorkDetail
          card={cardB}
          onCompleteAction={vi.fn()}
          onPlanAction={vi.fn()}
          onSelectMailById={vi.fn()}
        />,
      );
    });
    const nextDropdown = container.querySelector<HTMLDetailsElement>(".today-more-dropdown");
    expect(nextDropdown?.open).toBe(false);
  });

  it("shows an inline + 新增待办 toggle in the 下一步 section for non-mail cards with actions", async () => {
    const onCreateAction = vi.fn().mockResolvedValue(undefined);
    const cardWithAction: FocusCard = {
      key: "sit:inline-add",
      section: "today",
      title: "季度评审准备",
      reasons: ["due_today"],
      email_ids: [88],
      thread_ids: [],
      situation: {
        situation_id: "sit-88",
        version: 1,
        title: "季度评审准备",
        status: "active",
        priority: "P1",
        waiting_on: null,
        deadline_at: "2026-12-30T18:00:00+08:00",
        next_follow_up_at: null,
        email_ids: [88],
        thread_ids: [],
        reviewed_inbound_id: 88,
        latest_inbound_id: 88,
      },
      mail: null,
      actions: [
        {
          id: 501,
          version: 1,
          email_id: 88,
          description: "整理会议纪要",
          status: "pending",
          priority: "normal",
          deadline: "2026-12-30T18:00:00+08:00",
          planned_for: "2026-12-30",
          snoozed_until: null,
          situation_id: "sit-88",
        },
      ],
    };

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <TodayWorkDetail
          card={cardWithAction}
          onCompleteAction={vi.fn()}
          onCreateAction={onCreateAction}
        />,
      );
    });

    const addBtn = container.querySelector<HTMLButtonElement>('[data-testid="today-detail-inline-add-action"]');
    expect(addBtn?.textContent).toContain("+ 新增待办");
    await act(async () => {
      addBtn?.click();
    });
    expect(addBtn?.textContent).toContain("收起");
    expect(container.querySelector("input, textarea")).not.toBeNull();
  });
});

