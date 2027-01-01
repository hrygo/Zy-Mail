import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SyncToast, SyncToastInfo } from "./SyncToast";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.unstubAllGlobals();
});

describe("SyncToast", () => {
  it("renders nothing when toast is null", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<SyncToast toast={null} onClose={() => {}} onOpenJobs={() => {}} />);
    });

    expect(container.firstChild).toBeNull();
  });

  it("renders running toast with view log button", async () => {
    const onOpenJobs = vi.fn();
    const onClose = vi.fn();
    const toastInfo: SyncToastInfo = {
      id: "1",
      message: "已启动收件增量同步",
      type: "running",
      syncKind: "fetch",
    };

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<SyncToast toast={toastInfo} onClose={onClose} onOpenJobs={onOpenJobs} />);
    });

    expect(container.textContent).toContain("已启动收件增量同步");
    const viewLogButton = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.includes("前往账户与同步"));
    expect(viewLogButton).toBeDefined();

    await act(async () => {
      viewLogButton?.click();
    });
    expect(onOpenJobs).toHaveBeenCalled();
  });

  it("renders success toast and closes on close button click", async () => {
    const onClose = vi.fn();
    const toastInfo: SyncToastInfo = {
      id: "2",
      message: "收件同步成功",
      type: "success",
      syncKind: "fetch",
    };

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<SyncToast toast={toastInfo} onClose={onClose} onOpenJobs={() => {}} />);
    });

    expect(container.textContent).toContain("收件同步成功");
    const toastEl = container.querySelector(".sync-toast");
    const leadEl = container.querySelector(".sync-toast__lead");
    expect(toastEl?.getAttribute("role")).toBeNull();
    expect(leadEl?.getAttribute("role")).toBe("status");
    expect(leadEl?.getAttribute("aria-live")).toBe("polite");
    expect(leadEl?.querySelector(".sync-toast__actions")).toBeNull();
    expect(container.querySelector(".sync-toast__title")?.getAttribute("title")).toBe("收件同步成功");

    const closeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="关闭同步提示"]');
    expect(closeBtn).not.toBeNull();

    await act(async () => {
      closeBtn?.click();
    });
    expect(onClose).toHaveBeenCalled();
  });

  it("uses alert role and assertive live region for error toasts", async () => {
    const toastInfo: SyncToastInfo = {
      id: "3",
      message: "同步失败：网络超时",
      type: "error",
      syncKind: "fetch",
    };

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<SyncToast toast={toastInfo} onClose={() => {}} onOpenJobs={() => {}} />);
    });

    const toastEl = container.querySelector(".sync-toast");
    const leadEl = container.querySelector(".sync-toast__lead");
    expect(toastEl?.getAttribute("role")).toBeNull();
    expect(leadEl?.getAttribute("role")).toBe("alert");
    expect(leadEl?.getAttribute("aria-live")).toBe("assertive");
    expect(toastEl?.querySelectorAll(":not(.ui-icon)[style]")).toHaveLength(0);
  });

  it("renders optional secondary action button only when label and handler are provided", async () => {
    const onAction = vi.fn();
    const onSecondaryAction = vi.fn();
    const onPauseAutoDismiss = vi.fn();
    const onResumeAutoDismiss = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <SyncToast
          toast={{
            id: "spam-1",
            message: "已将 1 封邮件标为垃圾邮件",
            type: "success",
            actionLabel: "撤销",
            onAction,
          }}
          onClose={() => {}}
          onOpenJobs={() => {}}
        />,
      );
    });
    expect(container.querySelector(".sync-toast__action-btn--secondary")).toBeNull();
    expect(container.querySelector('button[aria-label="关闭提示"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="关闭同步提示"]')).toBeNull();

    // Label without handler must not render secondary button
    await act(async () => {
      root?.render(
        <SyncToast
          toast={{
            id: "spam-1b",
            message: "已将 1 封邮件标为垃圾邮件",
            type: "success",
            actionLabel: "撤销",
            onAction,
            secondaryActionLabel: "查看垃圾邮件",
          }}
          onClose={() => {}}
          onOpenJobs={() => {}}
        />,
      );
    });
    expect(container.querySelector(".sync-toast__action-btn--secondary")).toBeNull();

    // Handler without label must not render secondary button
    await act(async () => {
      root?.render(
        <SyncToast
          toast={{
            id: "spam-1c",
            message: "已将 1 封邮件标为垃圾邮件",
            type: "success",
            actionLabel: "撤销",
            onAction,
            onSecondaryAction,
          }}
          onClose={() => {}}
          onOpenJobs={() => {}}
        />,
      );
    });
    expect(container.querySelector(".sync-toast__action-btn--secondary")).toBeNull();

    await act(async () => {
      root?.render(
        <SyncToast
          toast={{
            id: "spam-2",
            message: "已将 1 封邮件标为垃圾邮件",
            type: "success",
            actionLabel: "撤销",
            onAction,
            secondaryActionLabel: "查看垃圾邮件",
            onSecondaryAction,
          }}
          onClose={() => {}}
          onOpenJobs={() => {}}
          onPauseAutoDismiss={onPauseAutoDismiss}
          onResumeAutoDismiss={onResumeAutoDismiss}
        />,
      );
    });
    const secondaryBtn = container.querySelector<HTMLButtonElement>(".sync-toast__action-btn--secondary");
    expect(secondaryBtn).not.toBeNull();
    expect(secondaryBtn?.textContent).toBe("查看垃圾邮件");
    expect(container.querySelector(".sync-toast__detail")?.getAttribute("title")).toBe("已成功同步并更新数据列表");
    expect(container.querySelectorAll(":not(.ui-icon)[style]")).toHaveLength(0);

    const toastRoot = container.querySelector<HTMLElement>(".sync-toast")!;
    await act(async () => {
      toastRoot.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      toastRoot.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });
    expect(onPauseAutoDismiss).toHaveBeenCalledTimes(1);
    expect(onResumeAutoDismiss).toHaveBeenCalledTimes(1);

    await act(async () => {
      secondaryBtn!.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      secondaryBtn!.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: document.body }));
    });
    expect(onPauseAutoDismiss).toHaveBeenCalledTimes(2);
    expect(onResumeAutoDismiss).toHaveBeenCalledTimes(2);

    await act(async () => {
      secondaryBtn?.click();
    });
    expect(onSecondaryAction).toHaveBeenCalledTimes(1);
    expect(onAction).not.toHaveBeenCalled();
  });
});
