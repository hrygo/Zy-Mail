import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, test, vi } from "vitest";
import { useMailboxHotkeys, type MailboxHotkeysHandlers } from "./useMailboxHotkeys";

function Harness(props: MailboxHotkeysHandlers) {
  useMailboxHotkeys(props);
  return (
    <div>
      <button type="button" data-testid="neutral-btn">btn</button>
      <input data-testid="text-input" />
      <textarea data-testid="textarea" />
      <select data-testid="select"><option value="1">1</option></select>
      <div data-testid="editable" contentEditable suppressContentEditableWarning />
      <div className="detail-pane">
        <div data-testid="detail-body">detail body</div>
      </div>
      <div role="dialog"><button type="button" data-testid="dialog-btn">dlg</button></div>
    </div>
  );
}

let container: HTMLDivElement | undefined;
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  if (root) await act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

function createHandlers(overrides: Partial<MailboxHotkeysHandlers> = {}): MailboxHotkeysHandlers {
  return {
    mailboxActive: true,
    disabled: false,
    helpOpen: false,
    onMoveSelection: vi.fn(),
    onExtendSelection: vi.fn(),
    onToggleSelect: vi.fn(),
    onSelectAllPage: vi.fn(),
    onClearSelection: vi.fn(),
    onToggleRead: vi.fn(),
    onToggleHandled: vi.fn(),
    onCompose: vi.fn(),
    onFocusSearch: vi.fn(),
    onToggleHelp: vi.fn(),
    ...overrides,
  };
}

function renderHarness(handlers: MailboxHotkeysHandlers) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => {
    root?.render(<Harness {...handlers} />);
  });
}

describe("useMailboxHotkeys", () => {
  test("dispatches navigation, triage, compose, search, and help shortcuts cleanly", () => {
    const handlers = createHandlers();
    renderHarness(handlers);

    const fire = (key: string, init: KeyboardEventInit = {}) => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
    };

    fire("j");
    fire("k");
    fire("x");
    fire("u");
    fire("e");
    fire("r");
    fire("a");
    fire("f");
    fire("/");
    fire("k", { metaKey: true });
    fire("?", { shiftKey: true });

    expect(handlers.onMoveSelection).toHaveBeenNthCalledWith(1, 1);
    expect(handlers.onMoveSelection).toHaveBeenNthCalledWith(2, -1);
    expect(handlers.onToggleSelect).toHaveBeenCalledTimes(1);
    expect(handlers.onToggleRead).toHaveBeenCalledTimes(1);
    expect(handlers.onToggleHandled).toHaveBeenCalledTimes(1);
    expect(handlers.onCompose).toHaveBeenNthCalledWith(1, "reply");
    expect(handlers.onCompose).toHaveBeenNthCalledWith(2, "reply_all");
    expect(handlers.onCompose).toHaveBeenNthCalledWith(3, "forward");
    expect(handlers.onFocusSearch).toHaveBeenCalledTimes(2);
    expect(handlers.onToggleHelp).toHaveBeenCalledTimes(1);
  });

  test("ignores shortcuts inside editable controls, modifiers, dialogs, and disabled states", () => {
    const handlers = createHandlers();
    renderHarness(handlers);

    for (const testId of ["text-input", "textarea", "select", "editable", "dialog-btn"]) {
      const target = container!.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!;
      for (const key of ["j", "k", "x", "u", "e", "r", "a", "f", "/"]) {
        target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      }
    }

    // Modifier keys must not trigger single-letter shortcuts
    for (const mod of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }] as const) {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true, cancelable: true, ...mod }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "e", bubbles: true, cancelable: true, ...mod }));
    }

    expect(handlers.onMoveSelection).not.toHaveBeenCalled();
    expect(handlers.onToggleSelect).not.toHaveBeenCalled();
    expect(handlers.onToggleRead).not.toHaveBeenCalled();
    expect(handlers.onToggleHandled).not.toHaveBeenCalled();
    expect(handlers.onCompose).not.toHaveBeenCalled();
    expect(handlers.onFocusSearch).not.toHaveBeenCalled();
  });

  test("respects mailboxActive=false and disabled=true", () => {
    const handlers = createHandlers({ mailboxActive: false, disabled: false });
    renderHarness(handlers);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "x", bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "?", shiftKey: true, bubbles: true, cancelable: true }));

    expect(handlers.onMoveSelection).not.toHaveBeenCalled();
    expect(handlers.onToggleSelect).not.toHaveBeenCalled();
    expect(handlers.onFocusSearch).toHaveBeenCalledTimes(1);
    expect(handlers.onToggleHelp).toHaveBeenCalledTimes(1);

    act(() => {
      root?.render(<Harness {...handlers} disabled />);
    });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "?", shiftKey: true, bubbles: true, cancelable: true }));
    expect(handlers.onFocusSearch).toHaveBeenCalledTimes(1);
    expect(handlers.onToggleHelp).toHaveBeenCalledTimes(1);
  });

  test("allows hotkeys when focus is on row checkbox and closes help on Escape", () => {
    const handlers = createHandlers();
    renderHarness(handlers);

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    container!.append(checkbox);

    for (const key of ["j", "u", "e", "/"]) {
      checkbox.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    }
    expect(handlers.onMoveSelection).toHaveBeenCalledWith(1);
    expect(handlers.onToggleRead).toHaveBeenCalledTimes(1);
    expect(handlers.onToggleHandled).toHaveBeenCalledTimes(1);
    expect(handlers.onFocusSearch).toHaveBeenCalledTimes(1);

    act(() => {
      root?.render(<Harness {...handlers} helpOpen />);
    });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(handlers.onToggleHelp).toHaveBeenCalledTimes(1);
  });

  test("supports Shift+J/K range selection, Cmd/Ctrl+A select all, and Escape clear while protecting inputs", () => {
    const handlers = createHandlers();
    renderHarness(handlers);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "J", shiftKey: true, bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "K", shiftKey: true, bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a", metaKey: true, bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a", ctrlKey: true, bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));

    expect(handlers.onExtendSelection).toHaveBeenNthCalledWith(1, 1);
    expect(handlers.onExtendSelection).toHaveBeenNthCalledWith(2, -1);
    expect(handlers.onSelectAllPage).toHaveBeenCalledTimes(2);
    expect(handlers.onClearSelection).toHaveBeenCalledTimes(1);
    expect(handlers.onCompose).not.toHaveBeenCalled();

    const textInput = container!.querySelector<HTMLInputElement>('[data-testid="text-input"]')!;
    textInput.dispatchEvent(new KeyboardEvent("keydown", { key: "a", metaKey: true, bubbles: true, cancelable: true }));
    expect(handlers.onSelectAllPage).toHaveBeenCalledTimes(2);

    const detailBody = container!.querySelector<HTMLElement>('[data-testid="detail-body"]')!;
    const detailSelectAllEvent = new KeyboardEvent("keydown", { key: "a", metaKey: true, bubbles: true, cancelable: true });
    detailBody.dispatchEvent(detailSelectAllEvent);
    expect(detailSelectAllEvent.defaultPrevented).toBe(false);
    expect(handlers.onSelectAllPage).toHaveBeenCalledTimes(2);

    act(() => {
      root?.render(<Harness {...handlers} onSelectAllPage={undefined} />);
    });
    const noHandlerEvent = new KeyboardEvent("keydown", { key: "a", metaKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(noHandlerEvent);
    expect(noHandlerEvent.defaultPrevented).toBe(false);
  });

  test("handles Cmd/Ctrl global app shortcuts, IME composition guard, and top-level Escape", () => {
    const handlers = createHandlers({
      mailboxActive: false,
      onNewCompose: vi.fn(),
      onOpenSettings: vi.fn(),
      onToggleSidebar: vi.fn(),
      onSyncInbox: vi.fn(),
      onNavigateSlot: vi.fn(),
      onEscapeTopLevel: vi.fn(() => true),
    });
    renderHarness(handlers);

    const fire = (key: string, init: KeyboardEventInit = {}) =>
      window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));

    // IME composition (keyCode 229) must be ignored
    const imeEvent = new KeyboardEvent("keydown", { key: "n", metaKey: true, bubbles: true, cancelable: true });
    Object.defineProperty(imeEvent, "keyCode", { value: 229 });
    window.dispatchEvent(imeEvent);
    expect(handlers.onNewCompose).not.toHaveBeenCalled();

    fire("n", { metaKey: true });
    fire(",", { metaKey: true });
    fire("\\", { metaKey: true });
    fire("r", { metaKey: true });
    fire("1", { metaKey: true });
    fire("6", { ctrlKey: true });
    fire("7", { metaKey: true });
    fire("Escape");

    expect(handlers.onNewCompose).toHaveBeenCalledTimes(1);
    expect(handlers.onOpenSettings).toHaveBeenCalledTimes(1);
    expect(handlers.onToggleSidebar).toHaveBeenCalledTimes(1);
    expect(handlers.onSyncInbox).toHaveBeenCalledTimes(1);
    expect(handlers.onNavigateSlot).toHaveBeenNthCalledWith(1, 1);
    expect(handlers.onNavigateSlot).toHaveBeenNthCalledWith(2, 6);
    expect(handlers.onNavigateSlot).toHaveBeenNthCalledWith(3, 7);
    expect(handlers.onEscapeTopLevel).toHaveBeenCalledTimes(1);

    // Inside editable input, Cmd+N and Cmd+1..7 stay native while Cmd+, and Cmd+\ still work
    const input = container!.querySelector<HTMLInputElement>('[data-testid="text-input"]')!;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "n", metaKey: true, bubbles: true, cancelable: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "2", metaKey: true, bubbles: true, cancelable: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true, cancelable: true }));
    expect(handlers.onNewCompose).toHaveBeenCalledTimes(1);
    expect(handlers.onNavigateSlot).toHaveBeenCalledTimes(3);
    expect(handlers.onOpenSettings).toHaveBeenCalledTimes(2);

    // Without onSyncInbox (browser mode), Cmd+R stays native
    act(() => {
      root?.render(<Harness {...handlers} onSyncInbox={undefined} />);
    });
    const reloadEvent = new KeyboardEvent("keydown", { key: "r", metaKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(reloadEvent);
    expect(reloadEvent.defaultPrevented).toBe(false);
  });

  test("routes Cmd/Ctrl+K to command palette when provided while keeping Cmd/Ctrl+/ on global search", () => {
    const handlers = createHandlers({
      onOpenCommandPalette: vi.fn(),
    });
    renderHarness(handlers);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", metaKey: true, bubbles: true, cancelable: true }));

    expect(handlers.onOpenCommandPalette).toHaveBeenCalledTimes(1);
    expect(handlers.onFocusSearch).toHaveBeenCalledTimes(1);

    const input = container!.querySelector<HTMLInputElement>('[data-testid="text-input"]')!;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }));
    expect(handlers.onOpenCommandPalette).toHaveBeenCalledTimes(1);

    act(() => {
      root?.render(<Harness {...handlers} commandPaletteOpen />);
    });
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }));
    expect(handlers.onOpenCommandPalette).toHaveBeenCalledTimes(2);

    // Background shortcuts must stay blocked while command palette is open or inside native <dialog open>
    const bgHandlers = createHandlers({
      commandPaletteOpen: true,
      onOpenCommandPalette: vi.fn(),
      onOpenSettings: vi.fn(),
      onToggleSidebar: vi.fn(),
      onSyncInbox: vi.fn(),
    });
    act(() => {
      root?.render(<Harness {...bgHandlers} />);
    });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "?", shiftKey: true, bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true }));
    expect(bgHandlers.onOpenSettings).not.toHaveBeenCalled();
    expect(bgHandlers.onToggleHelp).not.toHaveBeenCalled();
    expect(bgHandlers.onMoveSelection).not.toHaveBeenCalled();

    const nativeDialog = document.createElement("dialog");
    nativeDialog.setAttribute("open", "");
    const nativeDialogBtn = document.createElement("button");
    nativeDialog.appendChild(nativeDialogBtn);
    container!.appendChild(nativeDialog);
    act(() => {
      root?.render(<Harness {...bgHandlers} commandPaletteOpen={false} />);
    });
    nativeDialogBtn.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true, cancelable: true }));
    nativeDialogBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "?", shiftKey: true, bubbles: true, cancelable: true }));
    expect(bgHandlers.onOpenSettings).not.toHaveBeenCalled();
    expect(bgHandlers.onMoveSelection).not.toHaveBeenCalled();
    expect(bgHandlers.onToggleHelp).not.toHaveBeenCalled();

    // Even when focus falls to document.body while an aria-modal dialog is open, background keys and '?' stay blocked.
    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    nativeDialog.remove();
    container!.appendChild(modal);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "e", bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "?", shiftKey: true, bubbles: true, cancelable: true }));
    expect(bgHandlers.onToggleHandled).not.toHaveBeenCalled();
    expect(bgHandlers.onToggleHelp).not.toHaveBeenCalled();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "/", metaKey: true, bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a", metaKey: true, bubbles: true, cancelable: true }));
    expect(bgHandlers.onOpenCommandPalette).not.toHaveBeenCalled();
    expect(bgHandlers.onFocusSearch).not.toHaveBeenCalled();
    expect(bgHandlers.onSelectAllPage).not.toHaveBeenCalled();
    modal.remove();

    // When CommandPalette's <dialog open> is mounted in DOM and focus drops to body, Cmd+K still toggles it closed.
    const paletteDialog = document.createElement("dialog");
    paletteDialog.setAttribute("open", "");
    paletteDialog.className = "command-palette";
    container!.appendChild(paletteDialog);
    const paletteCloseHandlers = createHandlers({ commandPaletteOpen: true, onOpenCommandPalette: vi.fn() });
    act(() => {
      root?.render(<Harness {...paletteCloseHandlers} />);
    });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }));
    expect(paletteCloseHandlers.onOpenCommandPalette).toHaveBeenCalledTimes(1);
    paletteDialog.remove();

    // When another modal is stacked above HotkeysHelpModal, '?' and Escape must NOT close the help modal underneath.
    const helpModal = document.createElement("div");
    helpModal.className = "hotkeys-modal";
    helpModal.setAttribute("role", "dialog");
    helpModal.setAttribute("aria-modal", "true");
    const upperModal = document.createElement("div");
    upperModal.setAttribute("role", "dialog");
    upperModal.setAttribute("aria-modal", "true");
    container!.append(helpModal, upperModal);
    const helpHandlers = createHandlers({ helpOpen: true });
    act(() => {
      root?.render(<Harness {...helpHandlers} />);
    });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "?", shiftKey: true, bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(helpHandlers.onToggleHelp).not.toHaveBeenCalled();
  });
});
