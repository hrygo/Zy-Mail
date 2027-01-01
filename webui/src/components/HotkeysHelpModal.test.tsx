import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HotkeysHelpModal } from "./HotkeysHelpModal";
import { ConfirmModal } from "./ConfirmModal";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

describe("HotkeysHelpModal", () => {
  it("renders grouped hotkey sections when open", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<HotkeysHelpModal isOpen={true} onClose={() => {}} />);
    });

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const sectionTitles = Array.from(container.querySelectorAll(".hotkeys-modal__section-title")).map(
      (el) => el.textContent?.trim()
    );
    expect(sectionTitles).toEqual([
      "应用与视图切换",
      "今日工作台分诊",
      "列表浏览与批量操作",
      "回复与全局导航",
    ]);
    expect(container.textContent).toContain("依次切换主视图（今日 / 收件箱 / 发件箱 / 草稿箱 / 行动项 / 知识）");
    expect(container.textContent).toContain("直达垃圾邮件");
    expect(container.textContent).toContain("⌘1");
    expect(container.textContent).toContain("⌘6");
    expect(container.textContent).toContain("⌘7");
  });

  it("closes on Escape and restores focus to trigger button", async () => {
    const onClose = vi.fn();
    container = document.createElement("div");
    document.body.append(container);

    const trigger = document.createElement("button");
    trigger.textContent = "打开快捷键";
    container.append(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const modalHost = document.createElement("div");
    container.append(modalHost);
    root = createRoot(modalHost);

    await act(async () => {
      root?.render(<HotkeysHelpModal isOpen={true} onClose={onClose} />);
    });

    const closeBtn = modalHost.querySelector<HTMLButtonElement>('button[aria-label="关闭快捷键说明"]');
    expect(document.activeElement).toBe(closeBtn);

    const backdrop = modalHost.querySelector(".hotkeys-modal-backdrop");
    await act(async () => {
      backdrop?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      root?.render(<HotkeysHelpModal isOpen={false} onClose={onClose} />);
    });
    expect(document.activeElement).toBe(trigger);
  });

  it("renders unified <Kbd> caps, traps Tab and closes on ?/Escape even from document.body, and ignores IME", async () => {
    const onClose = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<HotkeysHelpModal isOpen={true} onClose={onClose} />);
    });

    const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.getAttribute("tabindex")).toBe("-1");
    const body = container.querySelector<HTMLElement>(".zy-modal__body")!;
    expect(body.getAttribute("tabindex")).toBe("0");
    expect(body.getAttribute("role")).toBe("region");
    expect(container.querySelector("kbd.zy-kbd.zy-kbd--md")).not.toBeNull();
    expect(container.querySelector(".hotkeys-modal__kbd")).toBeNull();

    // Clicking inside dialog must not close it.
    await act(async () => dialog.click());
    expect(onClose).not.toHaveBeenCalled();

    // Focus drops to document.body; Tab must return focus to close button, ? closes.
    const closeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="关闭快捷键说明"]')!;
    closeBtn.blur();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(closeBtn);

    const composing = new KeyboardEvent("keydown", { key: "?", bubbles: true, cancelable: true });
    Object.defineProperty(composing, "isComposing", { value: true });
    await act(async () => document.dispatchEvent(composing));
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      (container!.firstElementChild as HTMLElement).click();
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("only lets the topmost stacked modal react to Escape", async () => {
    const onCancelConfirm = vi.fn();
    const onCloseHelp = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <div>
          <ConfirmModal
            isOpen={true}
            title="确认"
            message="确定继续？"
            onConfirm={() => {}}
            onCancel={onCancelConfirm}
          />
          <HotkeysHelpModal isOpen={true} onClose={onCloseHelp} />
        </div>,
      );
    });

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onCloseHelp).toHaveBeenCalledTimes(1);
    expect(onCancelConfirm).not.toHaveBeenCalled();
  });
});
