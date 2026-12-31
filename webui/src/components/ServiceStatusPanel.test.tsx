import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServiceStatusPanel } from "./ServiceStatusPanel";
import { SystemStatus } from "../types";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

const mockStatus: SystemStatus = {
  overall: "needs_action",
  components: [
    {
      id: "service.local",
      state: "healthy",
      message: "本地 WebUI 服务正常",
    },
    {
      id: "coremail.session",
      state: "needs_action",
      message: "Session 已过期",
      action: "login",
    },
    {
      id: "sync.inbound",
      state: "failed",
      message: "收件同步失败",
      last_attempt_at: "2026-12-17T08:10:00.000Z",
      last_success_at: "2026-12-17T07:55:00.000Z",
      action: "retry_inbound",
    },
    {
      id: "sync.outbound",
      state: "failed",
      message: "发件同步失败",
      action: "retry_outbound",
    },
    {
      id: "workspace.search",
      state: "not_started",
      message: "工作区尚无可索引资料，知识加工尚未开始",
    },
  ],
  data_flows: [
    {
      category: "邮件头",
      local_storage: true,
      agent_processing: true,
      feishu_dispatch: "摘要按需",
      obsidian_write: "摘要按需",
    },
    {
      category: "邮件正文",
      local_storage: true,
      agent_processing: false,
      feishu_dispatch: "不发送",
      obsidian_write: "不写入",
    },
  ],
};

const mockJobsPayload = {
  current: null,
  history: [
    {
      id: 102,
      type: "fetch",
      status: "failed",
      startedAt: "2026-12-17T08:10:00.000Z",
      finishedAt: "2026-12-17T08:10:12.000Z",
      exitCode: 1,
      log: "ERROR: coremail session expired\n请重新登录后重试",
    },
    {
      id: 101,
      type: "fetchSent",
      status: "succeeded",
      startedAt: "2026-12-17T07:55:00.000Z",
      finishedAt: "2026-12-17T07:55:06.000Z",
      exitCode: 0,
      log: "新增 3 封，跳过 12 封，同步完成",
    },
  ],
};

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.unstubAllGlobals();
});

describe("ServiceStatusPanel Component", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url === "/api/status") {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(mockStatus),
          });
        }
        if (url === "/api/jobs") {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(mockJobsPayload),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );
  });

  it("renders unified Sync & Status page with Hero card, grouped connections, sync activity, and progressive disclosures", async () => {
    const onLogin = vi.fn();
    const onRetrySync = vi.fn();

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <ServiceStatusPanel
          onLogin={onLogin}
          onRetrySync={onRetrySync}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Page semantics (not a modal dialog)
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector('[data-testid="service-status-page"]')).not.toBeNull();
    expect(container.textContent).toContain("同步与状态");
    expect(container.textContent).toContain("需要处理");

    // L1 Hero card
    const hero = container.querySelector('[data-testid="sync-status-hero"]');
    expect(hero).not.toBeNull();
    expect(hero?.textContent).toContain("收件上次同步");
    expect(hero?.textContent).toContain("发件上次同步");

    // L2 Core Connections grouped list
    const connectionList = container.querySelector('[data-testid="sync-connection-list"]');
    expect(connectionList).not.toBeNull();
    expect(connectionList?.querySelector('[data-testid="connection-row-account"]')).not.toBeNull();
    expect(connectionList?.querySelector('[data-testid="connection-row-sync"]')).not.toBeNull();
    expect(connectionList?.querySelector('[data-testid="connection-row-local"]')).not.toBeNull();

    // Actions wired cleanly
    const buttons = Array.from(container.querySelectorAll("button"));
    const loginBtn = buttons.find((b) => b.textContent?.includes("去登录"));
    expect(loginBtn).toBeDefined();
    await act(async () => {
      loginBtn?.click();
    });
    expect(onLogin).toHaveBeenCalledTimes(1);

    const inboundRetry = buttons.find((b) => b.textContent?.includes("重试收件同步"));
    const outboundRetry = buttons.find((b) => b.textContent?.includes("重试发件同步"));
    expect(inboundRetry).toBeDefined();
    expect(outboundRetry).toBeDefined();
    await act(async () => inboundRetry?.click());
    await act(async () => outboundRetry?.click());
    expect(onRetrySync).toHaveBeenCalledWith("fetch");
    expect(onRetrySync).toHaveBeenCalledWith("fetchSent");

    // L3 Recent sync activity with segmented filter & expandable log drawer
    const activitySection = container.querySelector('[data-testid="sync-activity-section"]');
    expect(activitySection).not.toBeNull();
    expect(activitySection?.querySelector('[data-testid="sync-activity-item-102"]')).not.toBeNull();
    expect(activitySection?.querySelector('[data-testid="sync-activity-item-101"]')).not.toBeNull();

    const abnormalFilterBtn = Array.from(activitySection?.querySelectorAll("button") ?? []).find((b) =>
      b.textContent?.includes("仅异常"),
    );
    expect(abnormalFilterBtn).toBeDefined();
    await act(async () => {
      abnormalFilterBtn?.click();
    });
    expect(activitySection?.querySelector('[data-testid="sync-activity-item-102"]')).not.toBeNull();
    expect(activitySection?.querySelector('[data-testid="sync-activity-item-101"]')).toBeNull();

    const failedRowTrigger = activitySection?.querySelector<HTMLButtonElement>(
      '[data-testid="sync-activity-item-102"] .sync-activity-row',
    );
    expect(failedRowTrigger).not.toBeNull();
    await act(async () => {
      failedRowTrigger?.click();
    });
    expect(activitySection?.textContent).toContain("coremail session expired");
    expect(activitySection?.textContent).toContain("复制日志");

    // L4 Progressive disclosure panels collapsed by default
    const privacyPanel = container.querySelector('[data-testid="privacy-disclosure"]');
    const diagPanel = container.querySelector('[data-testid="diagnostics-disclosure"]');
    expect(privacyPanel).not.toBeNull();
    expect(diagPanel).not.toBeNull();
    expect(container.querySelector('[data-testid="status-component-sync.inbound"]')).toBeNull();
    expect(privacyPanel?.textContent).not.toContain("邮件头");

    // Expand privacy disclosure -> reveals data_flows table
    const privacyToggle = privacyPanel?.querySelector<HTMLButtonElement>(".sync-disclosure-trigger");
    await act(async () => {
      privacyToggle?.click();
    });
    expect(privacyPanel?.textContent).toContain("邮件头");

    // Expand technical diagnostics -> reveals anomaly-first component rows & copy button
    const diagToggle = diagPanel?.querySelector<HTMLButtonElement>(".sync-disclosure-trigger");
    await act(async () => {
      diagToggle?.click();
    });
    const diagRows = Array.from(diagPanel?.querySelectorAll('[data-testid^="status-component-"]') ?? []);
    expect(diagRows.map((el) => el.getAttribute("data-testid"))).toEqual([
      "status-component-sync.inbound",
      "status-component-sync.outbound",
      "status-component-coremail.session",
      "status-component-workspace.search",
      "status-component-service.local",
    ]);
    expect(diagPanel?.textContent).toContain("复制诊断信息");
  });

  it("supports re-checking live system status and sync records via the refresh button", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<ServiceStatusPanel />);
      await Promise.resolve();
      await Promise.resolve();
    });

    const fetchMock = vi.mocked(fetch);
    const statusCallsBefore = fetchMock.mock.calls.filter(([url]) => url === "/api/status").length;
    const jobsCallsBefore = fetchMock.mock.calls.filter(([url]) => url === "/api/jobs").length;
    expect(statusCallsBefore).toBe(1);
    expect(jobsCallsBefore).toBe(1);

    const refreshBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("重新检测"),
    );
    expect(refreshBtn).toBeDefined();

    await act(async () => {
      refreshBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/status").length).toBe(2);
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/jobs").length).toBe(2);
  });

  it("renders error banner with retry when status fetch fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url === "/api/status") {
          return Promise.resolve({
            ok: false,
            json: () => Promise.resolve({ message: "后端状态接口不可用" }),
          });
        }
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ current: null, history: [] }),
        });
      }),
    );

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<ServiceStatusPanel />);
      await Promise.resolve();
      await Promise.resolve();
    });

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("后端状态接口不可用");
  });

  it("shows 10 recent sync records by default and toggles expand/collapse when more than 10 exist", async () => {
    const history = Array.from({ length: 15 }, (_, idx) => ({
      id: `job-${idx + 1}`,
      type: "fetch",
      status: "completed",
      startedAt: `2026-12-17T08:${String(idx).padStart(2, "0")}:00.000Z`,
      endedAt: `2026-12-17T08:${String(idx).padStart(2, "0")}:30.000Z`,
      summary: `同步任务 #${idx + 1}`,
    }));

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url === "/api/status") {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(mockStatus),
          });
        }
        if (url === "/api/jobs") {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ current: null, history }),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<ServiceStatusPanel />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelectorAll('[data-testid^="sync-activity-item-"]').length).toBe(10);
    expect(container.textContent).toContain("最近 10 / 共 15 条");

    const toggleBtn = container.querySelector<HTMLButtonElement>('[data-testid="sync-activity-toggle-more"]');
    expect(toggleBtn).not.toBeNull();

    await act(async () => {
      toggleBtn?.click();
      await Promise.resolve();
    });
    expect(container.querySelectorAll('[data-testid^="sync-activity-item-"]').length).toBe(15);

    await act(async () => {
      toggleBtn?.click();
      await Promise.resolve();
    });
    expect(container.querySelectorAll('[data-testid^="sync-activity-item-"]').length).toBe(10);
  });

  it("shows accurate non-mail stale copy when overall is stale while inbound and outbound sync are healthy", async () => {
    const staleStatus: SystemStatus = {
      overall: "stale",
      components: [
        { id: "service.local", state: "healthy", message: "本地 WebUI 服务正常" },
        { id: "coremail.session", state: "healthy", message: "Coremail Session 已验证有效" },
        {
          id: "sync.inbound",
          state: "healthy",
          message: "收件增量同步正常",
          last_success_at: "2026-12-28T11:11:45.000Z",
        },
        {
          id: "sync.outbound",
          state: "healthy",
          message: "发件增量同步正常",
          last_success_at: "2026-12-28T11:12:45.000Z",
        },
        {
          id: "pipeline.daily",
          state: "stale",
          message: "最近日报部署于 2026-12-27（非今日）",
        },
      ],
      data_flows: [],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url === "/api/status") {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve(staleStatus),
          });
        }
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ current: null, history: [] }),
        });
      }),
    );

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<ServiceStatusPanel />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("部分任务或索引待更新");
    expect(container.textContent).toContain("晨间日报");
    expect(container.textContent).not.toContain("邮件同步已有一段时间未更新");
  });

  it("shows 待登录后同步 instead of 同步正常 when session needs login and avoids duplicate primary login CTAs", async () => {
    const needsLoginStatus: SystemStatus = {
      overall: "needs_action",
      components: [
        {
          id: "coremail.session",
          state: "needs_action",
          message: "尚未保存任何 Coremail Session，需要登录",
          action: "login",
        },
        {
          id: "sync.inbound",
          state: "unknown",
          message: "暂无收件同步记录",
        },
        {
          id: "sync.outbound",
          state: "unknown",
          message: "暂无发件同步记录",
        },
      ],
      data_flows: [],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url === "/api/status") {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(needsLoginStatus) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ current: null, history: [] }) });
      }),
    );

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<ServiceStatusPanel onLogin={vi.fn()} onRetrySync={vi.fn()} />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("待登录后同步");
    expect(container.textContent).not.toContain("同步正常");
    const primaryLoginBtns = Array.from(container.querySelectorAll("button.btn-primary")).filter((b) => b.textContent?.includes("去登录"));
    expect(primaryLoginBtns).toHaveLength(1);
    expect(container.querySelector('[data-testid="sync-status-hero"]')?.textContent).not.toContain("同步收件");
    expect(container.querySelector(".sync-activity-empty")?.textContent).toContain("去登录");
    expect(container.querySelector(".sync-activity-empty")?.textContent).not.toContain("同步收件");
  });

  it("shows 连接待恢复 instead of 待登录后同步 when session probe transiently fails", async () => {
    const failedStatus: SystemStatus = {
      overall: "failed",
      components: [
        {
          id: "coremail.session",
          state: "failed",
          message: "暂时无法验证 Coremail 连接，后台将重试",
        },
        {
          id: "sync.inbound",
          state: "unknown",
          message: "暂无收件同步记录",
        },
      ],
      data_flows: [],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url === "/api/status") {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(failedStatus) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ current: null, history: [] }) });
      }),
    );

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<ServiceStatusPanel onLogin={vi.fn()} onRetrySync={vi.fn()} />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("连接待恢复");
    expect(container.textContent).toContain("暂时无法连接邮箱，网络恢复后自动同步");
    expect(container.textContent).not.toContain("待登录后同步");
  });

  it("UI-30: renders human-readable summary details and puts raw JSON log inside collapsible details", async () => {
    const rawJsonLog = JSON.stringify({
      kind: "inbound",
      scanned: 12,
      inserted: 3,
      updated: 2,
      skipped: 7,
      errors: 0,
      duration_ms: 1500,
    });
    const healthyStatus: SystemStatus = {
      overall: "healthy",
      components: [
        { id: "service.local", state: "healthy", message: "本地 WebUI 服务正常" },
        { id: "coremail.session", state: "healthy", message: "Session 有效" },
        { id: "sync.inbound", state: "healthy", message: "收件同步正常" },
      ],
      data_flows: [],
    };
    const jobsPayload = {
      current: null,
      history: [
        {
          id: 42,
          type: "fetch",
          status: "succeeded",
          started_at: "2026-12-29T08:00:00.000Z",
          finished_at: "2026-12-29T08:00:02.000Z",
          log: rawJsonLog,
          error: null,
        },
      ],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url === "/api/status") return Promise.resolve({ ok: true, json: () => Promise.resolve(healthyStatus) });
        return Promise.resolve({ ok: true, json: () => Promise.resolve(jobsPayload) });
      }),
    );

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<ServiceStatusPanel onLogin={vi.fn()} onRetrySync={vi.fn()} />);
      await Promise.resolve();
      await Promise.resolve();
    });

    const row = container.querySelector<HTMLButtonElement>('[data-testid="sync-activity-item-42"] .sync-activity-row');
    expect(row).not.toBeNull();
    await act(async () => row?.click());

    const readable = container.querySelector(".sync-activity-readable-summary")?.textContent || "";
    expect(readable).toContain("收件箱");
    expect(readable).toContain("12 封");
    expect(readable).toContain("3 封");
    expect(readable).toContain("1.5 秒");

    const rawDetails = container.querySelector<HTMLDetailsElement>("details.sync-activity-raw-log");
    expect(rawDetails).not.toBeNull();
    expect(rawDetails?.open).toBe(false);
    expect(rawDetails?.querySelector("pre")?.textContent).toContain('"scanned":12');
  });

  it("defers activity scrollIntoView until /api/status resolves on cold mount", async () => {
    let resolveStatus: ((res: unknown) => void) | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url === "/api/status") {
          return new Promise((resolve) => {
            resolveStatus = resolve;
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ current: null, history: [] }) });
      }),
    );

    const scrollSpy = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollSpy;
    try {
      container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);

      await act(async () => {
        root?.render(<ServiceStatusPanel embedded initialSection="activity" focusNonce={1} />);
        await Promise.resolve();
      });
      expect(scrollSpy).not.toHaveBeenCalled();

      await act(async () => {
        resolveStatus?.({
          ok: true,
          json: () => Promise.resolve({ overall: "healthy", components: [], data_flows: [] }),
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(scrollSpy).toHaveBeenCalledTimes(1);
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it("maps real backend component IDs and excludes pipeline.daily from core issue counts", async () => {
    const mockStatus: SystemStatus = {
      overall: "healthy",
      components: [
        { id: "service.local", state: "healthy", message: "本地 WebUI 服务与数据库连接正常" },
        { id: "coremail.session", state: "healthy", message: "Coremail Session 已验证有效" },
        { id: "sync.inbound", state: "healthy", message: "收件增量同步正常" },
        { id: "sync.outbound", state: "healthy", message: "发件增量同步正常" },
        { id: "search.index", state: "healthy", message: "邮件全文索引已就绪" },
        { id: "integration.feishu", state: "healthy", message: "飞书通知已配置" },
        { id: "integration.obsidian", state: "healthy", message: "Obsidian Vault 已配置" },
        { id: "pipeline.daily", state: "failed", message: "最近日报运行状态异常" },
      ],
      data_flows: [],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((url: string) => {
        if (url === "/api/status") {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(mockStatus) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ current: null, history: [] }) });
      }),
    );

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<ServiceStatusPanel />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("飞书通知通道：正常");
    expect(container.textContent).toContain("Obsidian 知识写入：正常");
    expect(container.textContent).toContain("一切就绪，邮件保持最新");
    expect(container.querySelector('[data-testid="service-status-overall"]')?.textContent).toContain("运行正常");
  });
});
