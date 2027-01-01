import { useEffect, useRef } from "react";
import { isGlobalSearchShortcut } from "../search-state";
import { hasOpenModalDialog, isTopmostModalDialog } from "../utils/focusTrap";

export type MailboxHotkeysHandlers = {
  /** Whether a non-help modal is currently blocking keyboard shortcuts. */
  disabled?: boolean;
  /** Whether the hotkeys help modal is currently open. */
  helpOpen?: boolean;
  /** Whether the global command palette is currently open. */
  commandPaletteOpen?: boolean;
  /** Whether a mailbox or search mail list is currently active (`j/k/x/u/e/r/a/f`). */
  mailboxActive: boolean;
  onMoveSelection: (delta: 1 | -1) => void;
  onExtendSelection?: (delta: 1 | -1) => void;
  onToggleSelect: () => void;
  onSelectAllPage?: () => void;
  onClearSelection?: () => void;
  onToggleRead: () => void;
  onToggleHandled: () => void;
  onCompose: (mode: "reply" | "reply_all" | "forward") => void;
  onFocusSearch: () => void;
  onOpenCommandPalette?: () => void;
  onToggleHelp: () => void;
  onNewCompose?: () => void;
  onOpenSettings?: () => void;
  onToggleSidebar?: () => void;
  onSyncInbox?: () => void;
  onNavigateSlot?: (slot: 1 | 2 | 3 | 4 | 5 | 6 | 7) => void;
  onEscapeTopLevel?: () => boolean | void;
};

const NON_TEXT_INPUT_TYPES = new Set(["checkbox", "radio", "button", "submit", "reset"]);

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tagName = target.tagName.toLowerCase();
  if (tagName === "input") {
    const inputType = ((target as HTMLInputElement).type || "text").toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(inputType);
  }
  if (tagName === "textarea" || tagName === "select") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"], [role="textbox"], [role="combobox"]'));
}

function isInsideDialog(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && Boolean(target.closest('[role="dialog"], dialog[open]'));
}

function isInsideDetailPane(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && Boolean(target.closest(".detail-pane, .search-view__detail-pane"));
}

export function useMailboxHotkeys(handlers: MailboxHotkeysHandlers) {
  const latestRef = useRef(handlers);
  latestRef.current = handlers;

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const current = latestRef.current;
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (current.disabled) return;

      const helpEl = current.helpOpen ? document.querySelector<HTMLElement>(".hotkeys-modal") : null;
      const helpIsTopmost = !helpEl || isTopmostModalDialog(helpEl);

      if (current.helpOpen && event.key === "Escape" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        if (!helpIsTopmost) return;
        event.preventDefault();
        current.onToggleHelp();
        return;
      }

      const modalOpen = hasOpenModalDialog();
      const isCommandK = (event.metaKey || event.ctrlKey)
        && !event.altKey
        && !event.shiftKey
        && event.key.toLowerCase() === "k";
      if (isCommandK && current.onOpenCommandPalette) {
        if (current.commandPaletteOpen) {
          const paletteEl = document.querySelector<HTMLElement>("dialog.command-palette[open], .command-palette[aria-modal='true']");
          if (!paletteEl || isTopmostModalDialog(paletteEl)) {
            event.preventDefault();
            current.onOpenCommandPalette();
          }
          return;
        }
        if (current.helpOpen || modalOpen) return;
        if (!isEditableElement(event.target) && !isInsideDialog(event.target)) {
          event.preventDefault();
          current.onOpenCommandPalette();
          return;
        }
      }

      if (current.commandPaletteOpen) return;

      if (isGlobalSearchShortcut(event)) {
        if (current.helpOpen || current.commandPaletteOpen || modalOpen) return;
        event.preventDefault();
        current.onFocusSearch();
        return;
      }

      const mod = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
      if (mod && !current.helpOpen && !modalOpen && !isInsideDialog(event.target)) {
        const lowerKey = event.key.toLowerCase();
        if (event.key === "," && current.onOpenSettings) {
          event.preventDefault();
          current.onOpenSettings();
          return;
        }
        if (event.key === "\\" && current.onToggleSidebar) {
          event.preventDefault();
          current.onToggleSidebar();
          return;
        }
        if (lowerKey === "r" && current.onSyncInbox) {
          event.preventDefault();
          current.onSyncInbox();
          return;
        }
        if (!isEditableElement(event.target)) {
          if (lowerKey === "n" && current.onNewCompose) {
            event.preventDefault();
            current.onNewCompose();
            return;
          }
          if (["1", "2", "3", "4", "5", "6", "7"].includes(event.key) && current.onNavigateSlot) {
            event.preventDefault();
            current.onNavigateSlot(Number(event.key) as 1 | 2 | 3 | 4 | 5 | 6 | 7);
            return;
          }
        }
      }

      if (isEditableElement(event.target)) return;

      if (
        current.mailboxActive
        && !current.helpOpen
        && !modalOpen
        && !isInsideDialog(event.target)
        && !isInsideDetailPane(event.target)
        && (event.metaKey || event.ctrlKey)
        && !event.altKey
        && !event.shiftKey
        && event.key.toLowerCase() === "a"
        && current.onSelectAllPage
      ) {
        event.preventDefault();
        current.onSelectAllPage();
        return;
      }

      if (event.metaKey || event.ctrlKey || event.altKey) return;

      if (event.key === "?") {
        if (current.helpOpen) {
          if (!helpIsTopmost) return;
        } else if (modalOpen || isInsideDialog(event.target)) {
          return;
        }
        event.preventDefault();
        current.onToggleHelp();
        return;
      }

      if (current.helpOpen || modalOpen || isInsideDialog(event.target)) return;

      if (event.key === "/" && !event.shiftKey) {
        event.preventDefault();
        current.onFocusSearch();
        return;
      }

      if (event.key === "Escape" && !event.shiftKey && !current.mailboxActive) {
        if (current.onEscapeTopLevel?.()) {
          event.preventDefault();
        }
        return;
      }

      if (!current.mailboxActive) return;

      if (event.key === "Escape" && !event.shiftKey) {
        if (current.onClearSelection) {
          current.onClearSelection();
        } else if (current.onEscapeTopLevel?.()) {
          event.preventDefault();
        }
        return;
      }

      const key = event.key.toLowerCase();
      if (event.shiftKey) {
        if (key === "j") {
          event.preventDefault();
          current.onExtendSelection?.(1);
        } else if (key === "k") {
          event.preventDefault();
          current.onExtendSelection?.(-1);
        }
        return;
      }

      switch (key) {
        case "j":
          event.preventDefault();
          current.onMoveSelection(1);
          break;
        case "k":
          event.preventDefault();
          current.onMoveSelection(-1);
          break;
        case "x":
          event.preventDefault();
          current.onToggleSelect();
          break;
        case "u":
          event.preventDefault();
          current.onToggleRead();
          break;
        case "e":
          event.preventDefault();
          current.onToggleHandled();
          break;
        case "r":
          event.preventDefault();
          current.onCompose("reply");
          break;
        case "a":
          event.preventDefault();
          current.onCompose("reply_all");
          break;
        case "f":
          event.preventDefault();
          current.onCompose("forward");
          break;
        default:
          break;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);
}
