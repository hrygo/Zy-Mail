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
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      }),
    );
  });

  it("renders redesigned workspace page with KPI strip, anomaly-first component cards, and privacy table", async () => {
    const onLogin = vi.fn();
    const onRetrySync = vi.fn();
    const onOpenJobs = vi.fn();

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <ServiceStatusPanel
          onLogin={onLogin}
          onRetrySync={onRetrySync}
          onOpenJobs={onOpenJobs}
        />,
      );
      await Promise.resolve();
    });

    // Page semantics (not a modal dialog)
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector('[data-testid="service-status-page"]')).not.toBeNull();
    expect(container.textContent).toContain("服务状态");
    expect(container.textContent).toContain("需要处理");
    expect(container.textContent).toContain("1 / 5");

    // Components sorted anomaly-first (failed -> needs_action -> not_started -> healthy)
    const cards = Array.from(container.querySelectorAll('[data-testid^="status-component-"]'));
    expect(cards.map((el) => el.getAttribute("data-testid"))).toEqual([
      "status-component-sync.inbound",
      "status-component-sync.outbound",
      "status-component-coremail.session",
      "status-component-workspace.search",
      "status-component-service.local",
    ]);

    expect(container.textContent).toContain("service.local");
    expect(container.textContent).toContain("coremail.session");
    expect(container.textContent).toContain("邮箱会话认证");
    expect(container.textContent).toContain("邮件头");
    expect(container.textContent).toContain("尚未开始");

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

    const jobsBtn = buttons.find((b) => b.textContent?.includes("查看同步记录"));
    expect(jobsBtn).toBeDefined();
    await act(async () => jobsBtn?.click());
    expect(onOpenJobs).toHaveBeenCalledTimes(1);
  });

  it("supports re-checking live system status via the header refresh button", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<ServiceStatusPanel />);
      await Promise.resolve();
    });

    const fetchMock = vi.mocked(fetch);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const refreshBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("重新检测"),
    );
    expect(refreshBtn).toBeDefined();

    await act(async () => {
      refreshBtn?.click();
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("renders error banner with retry when status fetch fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: () => Promise.resolve({ message: "后端状态接口不可用" }),
      }),
    );

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<ServiceStatusPanel />);
      await Promise.resolve();
    });

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("后端状态接口不可用");
  });
});
