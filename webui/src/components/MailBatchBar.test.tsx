import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, test, vi } from "vitest";
import { MailBatchBar } from "./MailBatchBar";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

test("renders floating dark-glass batch island with count, dismiss button, and toolbar semantics", async () => {
  const onClearSelection = vi.fn();
  const onBatchAction = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <MailBatchBar
        selectedCount={3}
        pageCount={30}
        allPageSelected={false}
        showSelectionControls={false}
        onToggleSelectAllPage={vi.fn()}
        onClearSelection={onClearSelection}
        onBatchAction={onBatchAction}
      />,
    );
  });

  const island = container.querySelector("[data-testid='mail-batch-bar']");
  expect(island?.getAttribute("role")).toBe("region");
  expect(island?.querySelector(".mail-batch-bar__count")?.textContent).toBe("已选 3 封");
  expect(island?.querySelector("[role='toolbar']")?.getAttribute("aria-label")).toBe("批量邮件操作");

  await act(async () => {
    island?.querySelector<HTMLButtonElement>(".mail-batch-bar__dismiss")?.click();
  });
  expect(onClearSelection).toHaveBeenCalledTimes(1);

  await act(async () => {
    island?.querySelector<HTMLButtonElement>("[aria-label='标为已处理']")?.click();
  });
  expect(onBatchAction).toHaveBeenCalledWith("handled");
});

test("uses primary 移出垃圾 action in spam view", async () => {
  const onBatchAction = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <MailBatchBar
        selectedCount={2}
        pageCount={10}
        allPageSelected={false}
        isSpamView
        onToggleSelectAllPage={vi.fn()}
        onClearSelection={vi.fn()}
        onBatchAction={onBatchAction}
      />,
    );
  });

  const restoreBtn = container.querySelector<HTMLButtonElement>("[aria-label='移出垃圾邮件']");
  expect(restoreBtn?.classList.contains("btn-primary")).toBe(true);
  await act(async () => {
    restoreBtn?.click();
  });
  expect(onBatchAction).toHaveBeenCalledWith("open");
});

test("opens snooze menu in normal view and emits snoozed batch action with options", async () => {
  const onBatchAction = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <MailBatchBar
        selectedCount={2}
        pageCount={10}
        allPageSelected={false}
        onToggleSelectAllPage={vi.fn()}
        onClearSelection={vi.fn()}
        onBatchAction={onBatchAction}
      />,
    );
  });

  const snoozeTrigger = Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
    .find((btn) => btn.textContent?.includes("推迟"));
  expect(snoozeTrigger).toBeDefined();
  await act(async () => {
    snoozeTrigger?.click();
  });

  const tomorrowBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
    .find((btn) => btn.textContent?.includes("明天上午"));
  expect(tomorrowBtn).toBeDefined();
  await act(async () => {
    tomorrowBtn?.click();
  });

  expect(onBatchAction).toHaveBeenCalledWith("snoozed", {
    snoozedUntil: expect.any(String),
    snoozeLabel: "明天上午提醒",
  });
});

test("hides snooze menu in spam view", async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () => {
    root?.render(
      <MailBatchBar
        selectedCount={2}
        pageCount={10}
        allPageSelected={false}
        isSpamView
        onToggleSelectAllPage={vi.fn()}
        onClearSelection={vi.fn()}
        onBatchAction={vi.fn()}
      />,
    );
  });

  const snoozeTrigger = Array.from(container.querySelectorAll<HTMLButtonElement>("button"))
    .find((btn) => btn.textContent?.includes("推迟"));
  expect(snoozeTrigger).toBeUndefined();
});
