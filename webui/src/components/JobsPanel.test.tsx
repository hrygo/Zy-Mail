import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { JobsPanel } from "./JobModal";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.unstubAllGlobals();
});

test("shows the active job, its log, and selectable history in the workspace panel", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      current: { id: 8, type: "fetch", status: "running", startedAt: "2026-08-31T08:00:00+08:00", log: "[info] fetching inbox" },
      history: [{ id: 7, type: "fetchSent", status: "succeeded", startedAt: "2026-08-31T07:00:00+08:00", finishedAt: "2026-08-31T07:01:00+08:00", log: "completed" }],
    }),
  }));
  const onRunSync = vi.fn();

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<JobsPanel onRunSync={onRunSync} />);
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(container.querySelector(".jobs-panel")).not.toBeNull();
  expect(container.querySelector(".jobs-panel__status-grid")).not.toBeNull();
  expect(container.textContent).toContain("增量同步收件");
  expect(container.textContent).toContain("fetching inbox");
  expect(container.textContent).toContain("#7 发件");

  const inboundSyncButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("启动收件同步"));
  const outboundSyncButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("启动发件同步"));
  expect(inboundSyncButton?.className).toContain("btn-primary");
  expect(outboundSyncButton?.className).toContain("btn-secondary");

  const historyButton = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.includes("#7 发件"));
  await act(async () => {
    historyButton?.click();
    await Promise.resolve();
  });
  expect(historyButton?.getAttribute("aria-current")).toBe("true");
  expect(container.textContent).toContain("completed");
});


test("renders structured sync summary card and filters full history without 8-item truncation", async () => {
  const history = Array.from({ length: 10 }, (_, idx) => ({
    id: 20 - idx,
    type: idx % 2 === 0 ? "fetch" : "fetchSent",
    status: idx === 3 ? "failed" : "succeeded",
    startedAt: "2026-08-31T07:00:00+08:00",
    finishedAt: "2026-08-31T07:01:00+08:00",
    log: idx === 0 ? "inserted=4 updated=2 skipped=1 errors=0" : "error: timeout",
  }));
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      current: history[0],
      history,
    }),
  }));

  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<JobsPanel onRunSync={vi.fn()} />);
    await Promise.resolve();
    await Promise.resolve();
  });

  const summary = container.querySelector(".jobs-panel__summary-card");
  expect(summary?.textContent).toContain("新增邮件4");
  expect(summary?.textContent).toContain("更新2");
  expect(summary?.textContent).toContain("跳过1");
  expect(summary?.textContent).toContain("错误数0");

  expect(container.querySelectorAll(".jobs-panel__history-item")).toHaveLength(10);

  const failedBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("失败 (1)"));
  await act(async () => {
    failedBtn?.click();
  });
  expect(container.querySelectorAll(".jobs-panel__history-item")).toHaveLength(1);
});
