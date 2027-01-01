import { useEffect, useId, useRef, type ReactNode } from "react";
import { isTopmostModalDialog, restoreFocusSafely, trapFocusInContainer } from "../../utils/focusTrap";
import { UiIcon } from "./SvgIcon";

export interface SideDrawerProps {
  open: boolean;
  title: string;
  subtitle?: string;
  headerActions?: ReactNode;
  onClose: () => void;
  closeLabel?: string;
  width?: "default" | "wide";
  children: ReactNode;
  className?: string;
}

export function SideDrawer({
  open,
  title,
  subtitle,
  headerActions,
  onClose,
  closeLabel = "关闭抽屉",
  width = "default",
  children,
  className,
}: SideDrawerProps) {
  const titleId = useId();
  const drawerRef = useRef<HTMLElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    drawerRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isTopmostModalDialog(drawerRef.current)) return;
      if (event.key === "Escape") {
        if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      trapFocusInContainer(drawerRef.current, event);
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      restoreFocusSafely(previousFocusRef.current);
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="zy-side-drawer__backdrop"
      data-testid="side-drawer-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <aside
        ref={drawerRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-drawer-width={width}
        className={`zy-side-drawer${width === "wide" ? " zy-side-drawer--wide" : ""}${className ? ` ${className}` : ""}`}
      >
        <header className="zy-side-drawer__header">
          <div className="zy-side-drawer__title-group">
            <h2 id={titleId} className="zy-side-drawer__title">{title}</h2>
            {subtitle ? <p className="zy-side-drawer__subtitle">{subtitle}</p> : null}
          </div>
          <div className="zy-side-drawer__actions">
            {headerActions}
            <button
              type="button"
              className="btn btn-icon btn-ghost"
              aria-label={closeLabel}
              title={closeLabel}
              onClick={onClose}
            >
              <UiIcon name="x" size={14} />
            </button>
          </div>
        </header>
        <div className="zy-side-drawer__body">{children}</div>
      </aside>
    </div>
  );
}
