import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmModal } from "./ConfirmModal";
import { SideDrawer } from "./ui/SideDrawer";

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  document.body.innerHTML = "";
});

async function renderModal(props: Partial<React.ComponentProps<typeof ConfirmModal>> = {}) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const merged = {
    isOpen: true,
    title: "清空名单？",
    message: "保存后名单会变成空的。",
    onConfirm: vi.fn(),
    onCancel: vi.fn(),
    ...props,
  } satisfies React.ComponentProps<typeof ConfirmModal>;
  await act(async () => { root?.render(<ConfirmModal {...merged} />); });
  return merged;
}

describe("ConfirmModal dialog semantics", () => {
  it("exposes dialog semantics wired to its own title and message", async () => {
    await renderModal();
    const dialog = container!.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    const labelledBy = dialog?.getAttribute("aria-labelledby");
    const describedBy = dialog?.getAttribute("aria-describedby");
    expect(document.getElementById(labelledBy!)).not.toBeNull();
    expect(document.getElementById(labelledBy!)?.textContent).toBe("清空名单？");
    expect(document.getElementById(describedBy!)).not.toBeNull();
    expect(document.getElementById(describedBy!)?.textContent).toBe("保存后名单会变成空的。");
  });

  it("moves focus into the dialog, traps it, and restores it to the opener", async () => {
    const opener = document.createElement("button");
    opener.textContent = "打开";
    document.body.append(opener);
    opener.focus();
    expect(document.activeElement).toBe(opener);

    await renderModal();
    const cancel = container!.querySelector("button.btn-secondary") as HTMLButtonElement;
    const confirm = container!.querySelector("button.btn-primary") as HTMLButtonElement;
    expect(document.activeElement).toBe(cancel);

    // Tab from the last control wraps back to the first instead of escaping the dialog.
    confirm.focus();
    await act(async () => {
      confirm.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    });
    expect(document.activeElement).toBe(cancel);

    // Shift+Tab from the first control wraps to the last.
    await act(async () => {
      cancel.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }));
    });
    expect(document.activeElement).toBe(confirm);

    await act(async () => root?.unmount());
    root = undefined;
    expect(document.activeElement).toBe(opener);
  });

  it("cancels on Escape and on backdrop click", async () => {
    const state = await renderModal();
    await act(async () => {
      container!.querySelector('[role="dialog"]')!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(state.onCancel).toHaveBeenCalledTimes(1);

    await act(async () => {
      (container!.firstElementChild as HTMLElement).click();
    });
    expect(state.onCancel).toHaveBeenCalledTimes(2);
  });

  it("captures Escape without leaking to an underlying document listener", async () => {
    const drawerEscListener = vi.fn();
    document.addEventListener("keydown", drawerEscListener);
    try {
      const state = await renderModal();
      await act(async () => {
        container!.querySelector('[role="dialog"]')!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      expect(state.onCancel).toHaveBeenCalledTimes(1);
      expect(drawerEscListener).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", drawerEscListener);
    }
  });

  it("keeps Tab trapped on document even after focus moves to body, and generates unique IDs across sibling modals", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const onCancelTop = vi.fn();
    await act(async () => {
      root?.render(
        <>
          <ConfirmModal isOpen title="弹窗一" message="内容一" confirmText="确认一" cancelText="取消一" onConfirm={onConfirm} onCancel={onCancel} />
          <ConfirmModal isOpen title="弹窗二" message="内容二" onConfirm={vi.fn()} onCancel={onCancelTop} />
        </>,
      );
    });

    const dialogs = Array.from(container.querySelectorAll<HTMLElement>('[role="dialog"]'));
    expect(dialogs).toHaveLength(2);
    expect(dialogs[0]?.getAttribute("tabindex")).toBe("-1");
    expect(dialogs[0]?.getAttribute("aria-labelledby")).not.toBe(dialogs[1]?.getAttribute("aria-labelledby"));
    expect(dialogs[0]?.getAttribute("aria-describedby")).not.toBe(dialogs[1]?.getAttribute("aria-describedby"));

    const confirmOne = dialogs[0]?.querySelector<HTMLButtonElement>("button.btn-primary")!;
    await act(async () => confirmOne.click());
    expect(onConfirm).toHaveBeenCalledTimes(1);

    // Focus falls to document.body after clicking non-focusable dialog interior.
    (document.activeElement as HTMLElement | null)?.blur?.();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    });
    expect(dialogs[1].contains(document.activeElement)).toBe(true);

    // IME composition (both isComposing and keyCode 229) on the topmost modal must not cancel.
    const composingEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    Object.defineProperty(composingEsc, "isComposing", { value: true });
    await act(async () => {
      document.dispatchEvent(composingEsc);
    });
    const legacyComposingEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    Object.defineProperty(legacyComposingEsc, "keyCode", { value: 229 });
    await act(async () => {
      document.dispatchEvent(legacyComposingEsc);
    });
    expect(onCancelTop).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();

    // Real non-composing Escape dismisses ONLY the topmost modal.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onCancelTop).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();

    // Closed modal returns null.
    await act(async () => {
      root?.render(<ConfirmModal isOpen={false} title="关闭" message="关闭" onConfirm={vi.fn()} onCancel={vi.fn()} />);
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("prevents underlying SideDrawer from stealing non-wrapping Tab focus inside a stacked ConfirmModal", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const onCloseDrawer = vi.fn();
    const onCancelModal = vi.fn();
    await act(async () => {
      root?.render(
        <>
          <SideDrawer open title="策略设置" onClose={onCloseDrawer}>
            <button type="button">抽屉内按钮</button>
          </SideDrawer>
          <ConfirmModal
            isOpen
            title="放弃更改？"
            message="确定离开吗？"
            confirmText="放弃"
            cancelText="继续编辑"
            onConfirm={vi.fn()}
            onCancel={onCancelModal}
          />
        </>,
      );
    });

    const drawer = container.querySelector<HTMLElement>(".zy-side-drawer")!;
    const modal = container.querySelector<HTMLElement>(".confirm-modal")!;
    const cancelBtn = modal.querySelector<HTMLButtonElement>("button.btn-secondary")!;
    expect(document.activeElement).toBe(cancelBtn);

    // Non-wrapping Tab inside ConfirmModal must NOT bubble to SideDrawer and pull focus behind the scrim.
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    await act(async () => {
      cancelBtn.dispatchEvent(tab);
    });
    expect(tab.defaultPrevented).toBe(false);
    expect(drawer.contains(document.activeElement)).toBe(false);
    expect(modal.contains(document.activeElement)).toBe(true);

    // Escape closes ConfirmModal, not SideDrawer.
    await act(async () => {
      cancelBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onCancelModal).toHaveBeenCalledTimes(1);
    expect(onCloseDrawer).not.toHaveBeenCalled();
  });
});
