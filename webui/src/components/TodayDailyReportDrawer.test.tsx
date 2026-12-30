import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DailyReportActionItem } from "../types";
import { TodayDailyReportDrawer } from "./TodayDailyReportDrawer";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const response = (data: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => data }) as Response;

function makeReport(runId: string, reviewedAt: string | null) {
  return {
    run_id: runId,
    report_date: runId.slice(0, 10),
    batch_seq: 1,
    after_run_id: null,
    source_kind: "daily_workflow",
    report_version: "2",
    title: `${runId.slice(0, 10)} 晨间日报`,
    summary: `摘要 ${runId}`,
    counts: { total: 0, p0: 0, p1: 0, p2: 0 },
    delivery_status: "delivered",
    delivery: {},
    markdown: null,
    generated_at: "2026-11-28T08:00:00+08:00",
    delivered_at: "2026-11-28T08:05:00+08:00",
    reviewed_at: reviewedAt,
    progress: {
      total_emails: 0,
      handled_emails: 0,
      priority_total: 0,
      priority_handled: 0,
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
    connections: [],
  };
}

const noopProps = {
  onClose: vi.fn(),
  onOpenEmail: vi.fn(),
  onReplyEmail: vi.fn(),
  onTriageEmail: vi.fn(),
  onTrackProgress: vi.fn(),
  onCompleteAction: vi.fn(),
  onPlanActionToday: vi.fn(),
  onAdoptSuggestion: vi.fn(),
};

async function openMoreMenu(rootEl: HTMLElement) {
  const moreBtn = rootEl.querySelector(".today-report-more-trigger") as HTMLButtonElement;
  expect(moreBtn).not.toBeNull();
  await act(async () => moreBtn.click());
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
  if (root) await act(() => root.unmount());
  container?.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("TodayDailyReportDrawer refactored UX and state handling", () => {
  it("keeps an initially-reviewed daily report unreviewed when toggled back to unread via more menu", async () => {
    let reviewedAt: string | null = "2026-11-28T09:00:00+08:00";
    const reviewPayloads: Array<{ reviewed: boolean }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname === "/api/daily-reports") {
          return response({ items: [makeReport("2026-11-28-001", reviewedAt)], has_more: false });
        }
        if (url.pathname === "/api/daily-reports/2026-11-28-001/review" && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as { reviewed: boolean };
          reviewPayloads.push(body);
          reviewedAt = body.reviewed ? "2026-11-28T09:10:00+08:00" : null;
          return response({ success: true, report: makeReport("2026-11-28-001", reviewedAt) });
        }
        if (url.pathname === "/api/daily-reports/2026-11-28-001") {
          return response({ report: makeReport("2026-11-28-001", reviewedAt) });
        }
        return response({});
      }),
    );

    const onReviewed = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <TodayDailyReportDrawer
          {...noopProps}
          isOpen={true}
          initialRunId="2026-11-28-001"
          onReviewed={onReviewed}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(reviewPayloads).toEqual([]);
    await openMoreMenu(container);
    const reviewBtn = container.querySelector(".today-report-reviewed-btn") as HTMLButtonElement;
    expect(reviewBtn.textContent).toContain("✓ 已阅");

    await act(async () => reviewBtn.click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(reviewPayloads).toEqual([{ reviewed: false }]);
    expect(onReviewed).toHaveBeenCalledTimes(1);

    await openMoreMenu(container);
    expect(container.querySelector(".today-report-reviewed-btn")?.textContent).toContain("标为已阅");
  });

  it("shows today-missing empty card instead of auto-opening a historical report when initialRunId is null", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname === "/api/daily-reports") {
          return response({ items: [makeReport("2026-11-27-001", null)], has_more: false });
        }
        if (url.pathname === "/api/daily-reports/2026-11-27-001") {
          return response({ report: makeReport("2026-11-27-001", null) });
        }
        return response({});
      }),
    );

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <TodayDailyReportDrawer
          {...noopProps}
          isOpen={true}
          initialRunId={null}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector(".today-report-empty-card")).not.toBeNull();
    expect(container.textContent).toContain("今日暂未生成晨间日报");
    expect(container.textContent).not.toContain("摘要 2026-11-27-001");

    const openHistoryBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("查看最近历史晨报（2026-11-27）"),
    ) as HTMLButtonElement;
    expect(openHistoryBtn).toBeDefined();

    await act(async () => openHistoryBtn.click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector(".today-report-empty-card")).toBeNull();
    expect(container.textContent).toContain("历史归档 · 2026-11-27");
    expect(container.querySelector(".today-report-archive-notice")?.textContent).toContain("2026-11-27");
  });

  it("does not show today-missing empty card when loading daily reports fails and supports retry", async () => {
    let attempt = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname === "/api/daily-reports") {
          attempt += 1;
          if (attempt === 1) {
            return response({ message: "服务暂不可用" }, 500);
          }
          return response({ items: [], has_more: false });
        }
        return response({});
      }),
    );

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <TodayDailyReportDrawer
          {...noopProps}
          isOpen={true}
          initialRunId={null}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector(".today-inline-error")?.textContent).toContain("服务暂不可用");
    expect(container.querySelector(".today-report-empty-card")).toBeNull();
    expect(container.textContent).not.toContain("今日暂未生成晨间日报");

    const retryBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.trim() === "重试",
    ) as HTMLButtonElement;
    expect(retryBtn).toBeDefined();

    await act(async () => retryBtn.click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(attempt).toBe(2);
    expect(container.querySelector(".today-inline-error")).toBeNull();
    expect(container.querySelector(".today-report-empty-card")).not.toBeNull();
  });

  it("keeps historical archive notice visible in Markdown mode for historical reports", async () => {
    const historicalWithMd = {
      ...makeReport("2026-11-27-001", "2026-11-27T09:00:00+08:00"),
      markdown: { file_root: "obsidian-output", file_path: "2026-11-27.md" },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname === "/api/daily-reports") {
          return response({ items: [historicalWithMd], has_more: false });
        }
        if (url.pathname === "/api/daily-reports/2026-11-27-001") {
          return response({ report: historicalWithMd });
        }
        if (url.pathname === "/api/files/content") {
          return { ok: true, status: 200, text: async () => "# 2026-11-27 晨间日报" } as Response;
        }
        return response({});
      }),
    );

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <TodayDailyReportDrawer
          {...noopProps}
          isOpen={true}
          initialRunId="2026-11-27-001"
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await openMoreMenu(container);
    const mdBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("查看 Markdown"),
    ) as HTMLButtonElement;
    expect(mdBtn).toBeDefined();

    await act(async () => mdBtn.click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector(".today-report-archive-notice")?.textContent).toContain("2026-11-27");
    expect(container.querySelector(".today-report-preview-body")?.textContent).toContain("# 2026-11-27 晨间日报");
  });

  it("collapses summary and promoted P2 risks by default, supports expanding and triaging risks, and preserves action.index", async () => {
    const onOpenEmail = vi.fn();
    const onTriageEmail = vi.fn();
    const onAdoptSuggestion = vi.fn<(emailId: number, action: DailyReportActionItem) => Promise<void>>(async () => {});
    const reportDetail = {
      ...makeReport("2026-11-28-002", "2026-11-28T09:00:00+08:00"),
      summary: "今日共3封。重点：①采购合同需确认；②合规台账待核实。证据缺口：附件未解析",
      counts: { total: 3, p0: 1, p1: 1, p2: 1 },
      signals: {
        risk_count: 2,
        action_create_count: 1,
        action_relate_count: 0,
        action_suggest_count: 1,
        action_needs_evidence_count: 0,
        gap_count: 0,
      },
      promoted_p2_risks: [
        {
          mail_index: 103,
          level: "P2" as const,
          subject: "配置名录变更通知",
          risk: "配置名录变更可能影响本季度合规台账",
          email_live: {
            exists: true,
            subject: "配置名录变更通知",
            from_name: "运维",
            from_addr: "ops@example.test",
            date: "2026-11-28T08:20:00+08:00",
            thread_id: "thr-103",
            is_read: 0,
            has_attachment: 0,
            level: "P2" as const,
            triage_state: "open" as const,
            triage_version: 1,
            reply_status: "unreplied" as const,
            pending_action_count: 0,
          },
        },
      ],
      priorities: [
        {
          mail_index: 101,
          level: "P0" as const,
          subject: "P0 采购合同",
          facts: ["合同金额 50 万", "需今日确认"],
          interpretation: "请优先审批采购合同条款",
          email_live: {
            exists: true,
            subject: "P0 采购合同",
            from_name: "法务",
            from_addr: "legal@example.test",
            date: "2026-11-28T08:00:00+08:00",
            thread_id: "thr-101",
            is_read: 0,
            has_attachment: 0,
            level: "P0" as const,
            triage_state: "open" as const,
            triage_version: 1,
            reply_status: "unreplied" as const,
            pending_action_count: 0,
          },
        },
      ],
      actions: [
        {
          index: 2,
          mail_index: 101,
          disposition: "suggest" as const,
          description: "排序首位的原下标 2 建议",
          deadline: "2026-11-29",
          priority: "high" as const,
          outcome: "完成跟进",
          existing_action: null,
          email_live: {
            exists: true,
            subject: "P0 采购合同",
            from_name: "法务",
            from_addr: "legal@example.test",
            date: "2026-11-28T08:00:00+08:00",
            thread_id: "thr-101",
            is_read: 0,
            has_attachment: 0,
            level: "P0" as const,
            triage_state: "open" as const,
            triage_version: 1,
            reply_status: "unreplied" as const,
            pending_action_count: 0,
          },
          live_action: null,
        },
      ],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname === "/api/daily-reports") {
          return response({ items: [reportDetail], has_more: false });
        }
        if (url.pathname === "/api/daily-reports/2026-11-28-002") {
          return response({ report: reportDetail });
        }
        return response({});
      }),
    );

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <TodayDailyReportDrawer
          {...noopProps}
          isOpen={true}
          initialRunId="2026-11-28-002"
          onOpenEmail={onOpenEmail}
          onTriageEmail={onTriageEmail}
          onAdoptSuggestion={onAdoptSuggestion}
          onUndo={vi.fn()}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Signals shown cleanly; zero gap badge hidden; summary and risk details collapsed by default
    expect(container.textContent).toContain("风险 2");
    expect(container.textContent).not.toContain("附件待核");
    expect(container.querySelector(".today-report-brief-bar__list")).toBeNull();
    expect(container.querySelector(".today-report-promoted-risk")).toBeNull();
    expect(container.textContent).toContain("1 条风险提级待核查");

    // Expand summary and verify numbered bullets are parsed cleanly
    const briefToggle = container.querySelector(".today-report-brief-bar__toggle") as HTMLButtonElement;
    await act(async () => briefToggle.click());
    expect(container.querySelectorAll(".today-report-brief-bar__list li")).toHaveLength(2);

    // Expand P0 card to adopt in-place linked suggestion action
    const cardSummary = container.querySelector(".today-report-card__summary") as HTMLElement;
    await act(async () => cardSummary.click());
    const adoptBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("+ 采纳为待办"),
    ) as HTMLButtonElement;
    expect(adoptBtn).toBeTruthy();
    await act(async () => adoptBtn.click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onAdoptSuggestion).toHaveBeenCalledTimes(1);
    expect(onAdoptSuggestion.mock.calls[0]?.[0]).toBe(101);
    expect(onAdoptSuggestion.mock.calls[0]?.[1]?.index).toBe(2);

    // Expand P2 risk banner, triage and open risk email
    const riskToggle = container.querySelector(".today-report-risk-banner__toggle") as HTMLButtonElement;
    await act(async () => riskToggle.click());
    expect(container.textContent).toContain("配置名录变更可能影响本季度合规台账");

    const checkRiskBtn = Array.from(container.querySelectorAll(".today-report-promoted-risk button")).find((btn) =>
      btn.textContent?.includes("已核查"),
    ) as HTMLButtonElement;
    expect(checkRiskBtn).toBeTruthy();
    expect(checkRiskBtn.textContent?.trim()).toBe("标记已核查");
    const footer = container.querySelector(".today-report-footer-hints");
    expect(footer?.textContent).toContain("H");
    expect(footer?.textContent).toContain("Z");
    const replyBtn = Array.from(container.querySelectorAll(".today-report-card__actions button")).find((btn) =>
      btn.textContent?.trim() === "回复邮件",
    );
    expect(replyBtn).toBeTruthy();
    await act(async () => checkRiskBtn.click());
    expect(onTriageEmail).toHaveBeenCalledWith(103, "handled", {
      subject: "配置名录变更通知",
      triage_version: 1,
    });

    const openP2Btn = Array.from(container.querySelectorAll(".today-report-promoted-risk button")).find((btn) =>
      btn.textContent?.includes("查看原邮件"),
    ) as HTMLButtonElement;
    expect(openP2Btn).toBeTruthy();
    await act(async () => openP2Btn.click());
    expect(onOpenEmail).toHaveBeenCalledWith(103);
  });

  it("renders historical reports missing signals and empty-window reports without errors", async () => {
    const legacyDetail = makeReport("2026-11-26-legacy", "2026-11-26T09:00:00+08:00");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname === "/api/daily-reports") {
          return response({ items: [legacyDetail], has_more: false });
        }
        if (url.pathname === "/api/daily-reports/2026-11-26-legacy") {
          return response({ report: legacyDetail });
        }
        return response({});
      }),
    );

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <TodayDailyReportDrawer
          {...noopProps}
          isOpen={true}
          initialRunId="2026-11-26-legacy"
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("本次晨报无紧急或重要重点邮件");
    expect(container.textContent).not.toContain("风险提级");
    expect(container.textContent).not.toContain("风险 ");
    expect(container.textContent).not.toContain("附件待核");
  });

  it("steps back from schedule settings on first Escape before closing the drawer", async () => {
    const onClose = vi.fn();
    const sampleReport = makeReport("2026-11-28-001", null);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
        if (url.pathname === "/api/daily-reports") {
          return response({ items: [sampleReport], has_more: false });
        }
        if (url.pathname === "/api/daily-reports/2026-11-28-001") {
          return response({ report: sampleReport });
        }
        return response({});
      }),
    );

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <TodayDailyReportDrawer
          {...noopProps}
          onClose={onClose}
          isOpen={true}
          initialRunId="2026-11-28-001"
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await openMoreMenu(container);
    const settingsBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
      b.textContent?.includes("定时设置"),
    );
    expect(settingsBtn).not.toBeUndefined();
    await act(async () => settingsBtn?.click());
    expect(container.querySelector(".today-report-drawer__settings")).not.toBeNull();

    // First Escape returns from settings to reading view without closing drawer
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(container.querySelector(".today-report-drawer__settings")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Second Escape closes the drawer
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("PR review: shows 待办已清 when all tracked actions are done, counts relate pending actions, and refreshes on Z undo from actions tab", async () => {
    const onUndo = vi.fn().mockResolvedValue(undefined);
    let fetchCount = 0;
    const report = {
      ...makeReport("2026-11-28-099", "2026-11-28T08:10:00+08:00"),
      priorities: [
        {
          mail_index: 101,
          level: "P0",
          subject: "待办已清邮件",
          interpretation: "待办已完成",
          email_live: {
            exists: true,
            subject: "待办已清邮件",
            from_name: "法务",
            from_addr: "legal@example.com",
            date: "2026-11-28T08:00:00+08:00",
            triage_state: "open",
            triage_version: 0,
            reply_status: "unreplied",
            pending_action_count: 0,
          },
        },
      ],
      actions: [
        {
          index: 0,
          mail_index: 101,
          description: "已完成的创建待办",
          disposition: "create",
          deadline: null,
          priority: "normal",
          live_action: { id: 1, version: 2, status: "done", planned_for: null, snoozed_until: null, feishu_linked: false },
        },
        {
          index: 1,
          mail_index: 202,
          description: "进行中的关联待办",
          disposition: "relate",
          deadline: null,
          priority: "normal",
          live_action: { id: 2, version: 1, status: "pending", planned_for: null, snoozed_until: null, feishu_linked: false },
        },
      ],
      counts: { total: 1, p0: 1, p1: 0, p2: 0 },
      progress: {
        total_emails: 1,
        handled_emails: 1,
        priority_total: 1,
        priority_handled: 1,
        unhandled_priority_count: 0,
        created_actions: 1,
        completed_actions: 1,
        suggest_total: 0,
        suggest_adopted: 0,
        suggest_pending_count: 0,
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname === "/api/daily-reports") {
          fetchCount += 1;
          return response({ items: [{ run_id: report.run_id, report_date: report.report_date, title: report.title, counts: report.counts, progress: report.progress, reviewed_at: report.reviewed_at }] });
        }
        if (url.pathname === `/api/daily-reports/${report.run_id}`) return response({ report });
        return response({});
      }),
    );

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <TodayDailyReportDrawer
          {...noopProps}
          onUndo={onUndo}
          isOpen={true}
          initialRunId={report.run_id}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("待办已清");
    const actionsTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((t) =>
      t.textContent?.includes("行动建议"),
    )!;
    expect(actionsTab.textContent).toContain("1");

    await act(async () => actionsTab.click());
    const callsBeforeUndo = fetchCount;
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(fetchCount).toBeGreaterThan(callsBeforeUndo);
  });

  it("handles bubbling Escape from inside more menu and schedule settings without closing drawer", async () => {
    const onClose = vi.fn();
    const report = makeReport("2026-11-28-003", "2026-11-28T09:00:00+08:00");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname === "/api/daily-reports") return response({ items: [report], has_more: false });
        if (url.pathname === `/api/daily-reports/${report.run_id}`) return response({ report });
        return response({});
      }),
    );

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <TodayDailyReportDrawer {...noopProps} onClose={onClose} isOpen={true} initialRunId={report.run_id} />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await openMoreMenu(container);
    const menuItem = container.querySelector<HTMLButtonElement>(".today-report-more-item");
    expect(menuItem).not.toBeNull();
    await act(async () => {
      menuItem?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(container.querySelector(".today-report-more-menu")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    await openMoreMenu(container);
    const settingsBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
      b.textContent?.includes("定时设置"),
    );
    await act(async () => settingsBtn?.click());
    const backBtn = container.querySelector<HTMLButtonElement>(".today-report-settings-header button");
    expect(backBtn).not.toBeNull();
    await act(async () => {
      backBtn?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(container.querySelector(".today-report-drawer__settings")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("keeps tablist children valid, scopes actions footer hints, keeps zero pending count, and supports error dismiss/markdown retry", async () => {
    const onUndo = vi.fn().mockResolvedValue(undefined);
    const onTriageEmail = vi.fn().mockRejectedValueOnce(new Error("临时写入失败")).mockResolvedValueOnce(undefined);
    let mdAttempts = 0;
    const report = {
      ...makeReport("2026-11-28-004", "2026-11-28T09:00:00+08:00"),
      markdown: { file_root: "obsidian-output", file_path: "2026-11-28.md" },
      priorities: [
        {
          mail_index: 201,
          level: "P0" as const,
          subject: "待核对事项",
          interpretation: "请核对",
          email_live: {
            exists: true,
            subject: "待核对事项",
            from_name: "同事",
            from_addr: "colleague@example.test",
            date: "2026-11-28T08:00:00+08:00",
            triage_state: "open" as const,
            triage_version: 1,
            reply_status: "unreplied" as const,
            pending_action_count: 0,
          },
        },
      ],
      actions: [
        {
          index: 0,
          mail_index: 201,
          disposition: "create" as const,
          description: "已完成待办项",
          deadline: null,
          priority: "normal" as const,
          live_action: { id: 10, version: 1, status: "done" as const, planned_for: null, snoozed_until: null, feishu_linked: false },
        },
      ],
      counts: { total: 1, p0: 1, p1: 0, p2: 0 },
      progress: {
        total_emails: 1,
        handled_emails: 1,
        priority_total: 1,
        priority_handled: 1,
        unhandled_priority_count: 0,
        created_actions: 1,
        completed_actions: 1,
        suggest_total: 0,
        suggest_adopted: 0,
        suggest_pending_count: 0,
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname === "/api/daily-reports") return response({ items: [report], has_more: false });
        if (url.pathname === `/api/daily-reports/${report.run_id}`) return response({ report });
        if (url.pathname === "/api/files/content") {
          mdAttempts += 1;
          if (mdAttempts === 1) return response({ message: "Markdown 读取失败" }, 500);
          return { ok: true, status: 200, text: async () => "# 恢复成功" } as Response;
        }
        return response({});
      }),
    );

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <TodayDailyReportDrawer
          {...noopProps}
          onUndo={onUndo}
          onTriageEmail={onTriageEmail}
          isOpen={true}
          initialRunId={report.run_id}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const tablist = container.querySelector('[role="tablist"]');
    expect(tablist).not.toBeNull();
    expect(Array.from(tablist!.children).every((el) => el.getAttribute("role") === "tab")).toBe(true);

    const actionsTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((el) =>
      el.textContent?.includes("行动建议"),
    )!;
    expect(actionsTab.querySelector(".today-report-tab__count")?.textContent).toBe("0");

    await act(async () => actionsTab.click());
    const footer = container.querySelector(".today-report-footer-hints")?.textContent || "";
    expect(footer).toContain("Z");
    expect(footer).toContain("Esc");
    expect(footer).not.toContain("J/K");
    expect(footer).not.toContain("H 推迟");

    const allTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((el) =>
      el.textContent?.includes("全部重点"),
    )!;
    await act(async () => allTab.click());
    const quickDone = container.querySelector<HTMLButtonElement>(".today-report-quick-btn");
    // Priority card is considered actions_cleared (hidden quick-btn), so trigger via E? Wait: quickDone is absent when actions_cleared.
    expect(quickDone).toBeNull();

    // Open markdown mode, fail once, retry and succeed
    await openMoreMenu(container);
    const mdBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((btn) =>
      btn.textContent?.includes("查看 Markdown"),
    )!;
    await act(async () => mdBtn.click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector(".today-inline-error")?.textContent).toContain("Markdown 读取失败");
    const retryBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find((btn) =>
      btn.textContent?.trim() === "重试",
    )!;
    await act(async () => retryBtn.click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector(".today-report-preview-body")?.textContent).toContain("# 恢复成功");
  });

  it("shows dismissible error banner on triage failure and undoable feedback on success", async () => {
    const onUndo = vi.fn().mockResolvedValue(undefined);
    const onTriageEmail = vi.fn().mockRejectedValueOnce(new Error("临时写入失败")).mockResolvedValueOnce(undefined);
    const report = {
      ...makeReport("2026-11-28-005", "2026-11-28T09:00:00+08:00"),
      priorities: [
        {
          mail_index: 301,
          level: "P0" as const,
          subject: "紧急审批",
          interpretation: "今日确认",
          email_live: {
            exists: true,
            subject: "紧急审批",
            from_name: "财务",
            from_addr: "fin@example.test",
            date: "2026-11-28T08:00:00+08:00",
            triage_state: "open" as const,
            triage_version: 1,
            reply_status: "unreplied" as const,
            pending_action_count: 0,
          },
        },
      ],
      counts: { total: 1, p0: 1, p1: 0, p2: 0 },
      progress: {
        total_emails: 1,
        handled_emails: 0,
        priority_total: 1,
        priority_handled: 0,
        unhandled_priority_count: 1,
        created_actions: 0,
        completed_actions: 0,
        suggest_total: 0,
        suggest_adopted: 0,
        suggest_pending_count: 0,
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname === "/api/daily-reports") return response({ items: [report], has_more: false });
        if (url.pathname === `/api/daily-reports/${report.run_id}`) return response({ report });
        return response({});
      }),
    );

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <TodayDailyReportDrawer
          {...noopProps}
          onUndo={onUndo}
          onTriageEmail={onTriageEmail}
          isOpen={true}
          initialRunId={report.run_id}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const quickDone = container.querySelector<HTMLButtonElement>(".today-report-quick-btn")!;
    await act(async () => quickDone.click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector(".today-inline-error")?.textContent).toContain("临时写入失败");
    const dismissBtn = container.querySelector<HTMLButtonElement>('button[aria-label="关闭错误提示"]')!;
    await act(async () => dismissBtn.click());
    expect(container.querySelector(".today-inline-error")).toBeNull();

    await act(async () => quickDone.click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const feedback = container.querySelector(".today-report-feedback");
    expect(feedback?.textContent).toContain("已标为已处理");
    expect(feedback?.textContent).toContain("撤销 (Z)");
  });

  it("BUG-05: shows today's date in header instead of historical fallbackDate when today has no report", async () => {
    const cstParts = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10).split("-");
    const expectedTodayShort = `${Number(cstParts[1])}月${Number(cstParts[2])}日`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname === "/api/daily-reports") {
          return response({ items: [makeReport("2026-11-27-001", null)], has_more: false });
        }
        return response({});
      }),
    );

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <TodayDailyReportDrawer
          {...noopProps}
          isOpen={true}
          initialRunId={null}
          fallbackReport={{
            date: "2026-11-27",
            report_date: "2026-11-27",
            title: "2026-11-27 晨间日报",
            deployed_at: null,
            status: "delivered",
            file_root: "obsidian-output",
            file_path: "2026-11-27.md",
          }}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const heading = container.querySelector(".today-report-header__title-wrap h2")?.textContent?.trim();
    expect(heading).toBe(`${expectedTodayShort} 晨报`);
    expect(heading).not.toContain("11月27日");
  });

  it("renders human-readable priority labels (紧急 / 重要) instead of raw P0/P1 codes on report cards", async () => {
    const reportDetail = {
      ...makeReport("2026-11-28-003", null),
      counts: { total: 2, p0: 1, p1: 1, p2: 0 },
      priorities: [
        {
          mail_index: 201,
          level: "P0" as const,
          subject: "季度预算会签",
          facts: ["今日需会签"],
          interpretation: "请优先处理",
          email_live: {
            exists: true,
            subject: "季度预算会签",
            from_name: "张明",
            from_addr: "zhangming@example.com",
            date: "2026-11-28T08:00:00+08:00",
            thread_id: "t-201",
            is_read: 0,
            has_attachment: 0,
            level: "P0" as const,
            triage_state: "open" as const,
            triage_version: 1,
            reply_status: "unreplied" as const,
            pending_action_count: 0,
          },
        },
        {
          mail_index: 202,
          level: "P1" as const,
          subject: "供应商资料核对",
          facts: ["本周确认"],
          interpretation: "常规核对",
          email_live: {
            exists: true,
            subject: "供应商资料核对",
            from_name: "李华",
            from_addr: "lihua@example.com",
            date: "2026-11-28T09:00:00+08:00",
            thread_id: "t-202",
            is_read: 0,
            has_attachment: 0,
            level: "P1" as const,
            triage_state: "open" as const,
            triage_version: 1,
            reply_status: "unreplied" as const,
            pending_action_count: 0,
          },
        },
      ],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname === "/api/daily-reports") {
          return response({ items: [makeReport("2026-11-28-003", null)], has_more: false });
        }
        if (url.pathname === "/api/daily-reports/2026-11-28-003") {
          return response({ report: reportDetail });
        }
        return response({});
      }),
    );

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <TodayDailyReportDrawer
          {...noopProps}
          isOpen={true}
          initialRunId="2026-11-28-003"
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const labels = Array.from(container.querySelectorAll(".today-report-level")).map((el) => el.textContent?.trim());
    expect(labels).toEqual(["紧急", "重要"]);
    expect(labels).not.toContain("P0");
    expect(labels).not.toContain("P1");
  });
});
