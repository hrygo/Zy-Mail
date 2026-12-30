import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfirmModal } from "./ConfirmModal";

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
});
