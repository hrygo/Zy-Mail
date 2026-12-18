import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SyncStatusWidget, formatRelativeTime } from "./SyncStatusWidget";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("SyncStatusWidget", () => {
  it("formats relative time correctly", () => {
    expect(formatRelativeTime(null)).toBe("未同步");
    expect(formatRelativeTime(new Date().toISOString())).toBe("刚刚");
    expect(formatRelativeTime(new Date(Date.now() - 30000).toISOString())).toBe("30秒前");
    expect(formatRelativeTime(new Date(Date.now() - 5 * 60000).toISOString())).toBe("5分钟前");
  });

  it("advances visible relative times without rendering the parent or polling", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-09T09:00:00.000Z"));
    const lastSuccess = new Date().toISOString();
    const fetchMock = vi.fn();
    const parentRender = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    function Parent() {
      parentRender();
      return <SyncStatusWidget
        health={{ sync: { inbound: { last_success_at: lastSuccess, last_sync_at: lastSuccess } } }}
        syncRunning={false}
        activeJobType={null}
        onSync={() => {}}
        onOpenJobs={() => {}}
      />;
    }

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(<Parent />));
    const button = container.querySelector("button");
    expect(button?.textContent).toContain("同步: 刚刚");
    await act(async () => vi.advanceTimersByTimeAsync(14_999));
    expect(button?.textContent).toContain("同步: 刚刚");
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(button?.textContent).toContain("同步: 15秒前");

    await act(async () => button?.click());
    expect(container.querySelector(".sync-popover__time")?.textContent).toBe("15秒前");
    await act(async () => vi.advanceTimersByTimeAsync(45_000));
    expect(button?.textContent).toContain("同步: 1分钟前");
    expect(container.querySelector(".sync-popover__time")?.textContent).toBe("1分钟前");
    expect(parentRender).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("renders idle state with last sync time and opens popover on click", async () => {
    const onSync = vi.fn();
    const onOpenJobs = vi.fn();
    const health = {
      status: "ok",
      service: "zy-mail-webui",
      sessionState: "healthy" as const,
      sync: {
        inbound: { last_success_at: new Date().toISOString(), failed: false, last_inserted_count: 5 },
        outbound: { last_success_at: new Date().toISOString(), failed: false, last_inserted_count: 1 },
      },
    };

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <SyncStatusWidget
          health={health}
          syncRunning={false}
          activeJobType={null}
          onSync={onSync}
          onOpenJobs={onOpenJobs}
        />
      );
    });

    expect(container.textContent).toContain("同步: 刚刚");

    const statusButton = container.querySelector("button");
    await act(async () => {
      statusButton?.click();
    });

    expect(container.textContent).toContain("收发件同步状态");
    expect(container.textContent).toContain("最近新增: 5 封邮件");
    expect(container.textContent).toContain("保活正常");
    expect(statusButton?.classList.contains("sync-status-button--healthy")).toBe(true);

    const jobsButton = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.includes("详细日志"));
    expect(jobsButton).toBeDefined();
    await act(async () => {
      jobsButton?.click();
    });
    expect(onOpenJobs).toHaveBeenCalled();
  });

  it.each([
    ["failed", "连接待重试", "warning"],
    ["needs_action", "需要重新登录", "error"],
    ["unknown", "等待验证", "neutral"],
  ] as const)("renders the %s session state", async (sessionState, label, tone) => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <SyncStatusWidget
          health={{ sessionState }}
          syncRunning={false}
          activeJobType={null}
          onSync={() => {}}
          onOpenJobs={() => {}}
        />
      );
    });
    const statusButton = container.querySelector("button");
    await act(async () => statusButton?.click());

    expect(statusButton?.classList.contains(`sync-status-button--${tone}`)).toBe(true);
    expect(container.textContent).toContain(label);
  });

  it("renders active syncing state", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <SyncStatusWidget
          health={null}
          syncRunning={true}
          activeJobType="fetch"
          onSync={() => {}}
          onOpenJobs={() => {}}
        />
      );
    });

    expect(container.textContent).toContain("同步收件中…");
  });
});
