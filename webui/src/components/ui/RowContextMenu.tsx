import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { restoreFocusSafely } from "../../utils/focusTrap";
import { UiIcon, type UiIconName } from "./SvgIcon";

export interface RowContextMenuItem {
  id: string;
  label: string;
  icon?: UiIconName;
  danger?: boolean;
  disabled?: boolean;
  dividerBefore?: boolean;
  onSelect: () => void;
}

export interface RowContextMenuProps {
  open: boolean;
  anchorPoint: { x: number; y: number } | null;
  ariaLabel: string;
  items: readonly RowContextMenuItem[];
  onClose: () => void;
  restoreFocusTo?: HTMLElement | null;
}

const VIEWPORT_MARGIN = 8;
const ESTIMATED_WIDTH = 200;
const ESTIMATED_HEIGHT = 240;

type PopoverElement = HTMLDivElement & {
  showPopover?: () => void;
  hidePopover?: () => void;
};

export function RowContextMenu({
  open,
  anchorPoint,
  ariaLabel,
  items,
  onClose,
  restoreFocusTo,
}: RowContextMenuProps) {
  const menuRef = useRef<PopoverElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const restoreFocusRef = useRef(restoreFocusTo);
  restoreFocusRef.current = restoreFocusTo;
  const [coords, setCoords] = useState<{ left: number; top: number }>({
    left: VIEWPORT_MARGIN,
    top: VIEWPORT_MARGIN,
  });

  const active = open && anchorPoint !== null && items.length > 0;

  useLayoutEffect(() => {
    if (!active || !anchorPoint) return undefined;
    const el = menuRef.current;
    if (el && typeof el.showPopover === "function") {
      try {
        if (!el.matches(":popover-open")) el.showPopover();
      } catch {
        // Ignore if environment lacks full popover top-layer support
      }
    }

    const computeCoords = () => {
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const rect = el?.getBoundingClientRect();
      const width = rect && rect.width > 0 ? rect.width : ESTIMATED_WIDTH;
      const height = rect && rect.height > 0 ? rect.height : ESTIMATED_HEIGHT;

      let left = anchorPoint.x;
      if (left + width > vw - VIEWPORT_MARGIN) {
        left = anchorPoint.x - width;
      }
      left = Math.max(VIEWPORT_MARGIN, Math.min(left, vw - width - VIEWPORT_MARGIN));

      let top = anchorPoint.y;
      if (top + height > vh - VIEWPORT_MARGIN) {
        top = anchorPoint.y - height;
      }
      top = Math.max(VIEWPORT_MARGIN, Math.min(top, vh - height - VIEWPORT_MARGIN));

      setCoords({ left: Math.round(left), top: Math.round(top) });
    };

    computeCoords();
    const raf = window.requestAnimationFrame(() => {
      computeCoords();
      const firstEnabled = el?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
      firstEnabled?.focus({ preventScroll: true });
    });

    return () => {
      window.cancelAnimationFrame(raf);
      if (el && typeof el.hidePopover === "function") {
        try {
          if (el.matches(":popover-open")) el.hidePopover();
        } catch {
          // Ignore teardown errors when element is already closed
        }
      }
    };
  }, [active, anchorPoint]);

  useEffect(() => {
    if (!active) return undefined;

    const handlePointerDown = (event: MouseEvent) => {
      if (menuRef.current?.contains(event.target as Node)) return;
      onCloseRef.current();
    };
    const handleContextMenu = (event: MouseEvent) => {
      if (menuRef.current?.contains(event.target as Node)) return;
      onCloseRef.current();
    };
    const handleDismiss = () => onCloseRef.current();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        const target = restoreFocusRef.current ?? null;
        onCloseRef.current();
        restoreFocusSafely(target);
      }
    };

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("contextmenu", handleContextMenu);
    window.addEventListener("resize", handleDismiss);
    window.addEventListener("blur", handleDismiss);
    window.addEventListener("scroll", handleDismiss, true);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("contextmenu", handleContextMenu);
      window.removeEventListener("resize", handleDismiss);
      window.removeEventListener("blur", handleDismiss);
      window.removeEventListener("scroll", handleDismiss, true);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [active]);

  if (!active || typeof document === "undefined") return null;

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const buttons = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
    );
    if (buttons.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : event.key === "ArrowDown"
            ? (current + 1) % buttons.length
            : current <= 0
              ? buttons.length - 1
              : current - 1;
    buttons[next]?.focus({ preventScroll: true });
  };

  const positionStyle: CSSProperties = {
    position: "fixed",
    top: `${coords.top}px`,
    left: `${coords.left}px`,
  };

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={ariaLabel}
      data-testid="row-context-menu"
      className="zy-row-context-menu"
      style={positionStyle}
      popover="manual"
      onKeyDown={handleMenuKeyDown}
      onContextMenu={(event) => event.preventDefault()}
    >
      {items.map((item) => (
        <div key={item.id} role="none">
          {item.dividerBefore && <div className="zy-row-context-menu__divider" role="separator" />}
          <button
            type="button"
            role="menuitem"
            disabled={item.disabled}
            data-menu-item={item.id}
            className={`zy-row-context-menu__item${item.danger ? " zy-row-context-menu__item--danger" : ""}`}
            onClick={(event) => {
              event.stopPropagation();
              if (item.disabled) return;
              const target = restoreFocusRef.current ?? null;
              onClose();
              item.onSelect();
              restoreFocusSafely(target);
            }}
          >
            {item.icon && <UiIcon name={item.icon} size={13} />}
            <span>{item.label}</span>
          </button>
        </div>
      ))}
    </div>,
    document.body,
  );
}
