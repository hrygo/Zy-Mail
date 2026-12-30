import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { UiIcon } from "./SvgIcon";

export interface FilterPopoverProps {
  activeCount: number;
  onResetAll: () => void;
  label?: string;
  align?: "start" | "end";
  iconOnly?: boolean;
  portal?: boolean;
  children: ReactNode;
  className?: string;
}

export function FilterPopover({
  activeCount,
  onResetAll,
  label = "筛选",
  align = "end",
  iconOnly = false,
  portal = false,
  children,
  className,
}: FilterPopoverProps) {
  const [open, setOpen] = useState(false);
  const [panelStyle, setPanelStyle] = useState<CSSProperties | undefined>(undefined);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const panelId = useId();

  const updatePortalPosition = useCallback(() => {
    if (!portal || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const gap = 6;
    const maxW = Math.min(300, Math.max(200, vw - 24));
    let left = align === "start" ? rect.left : rect.right - maxW;
    if (left + maxW > vw - 12) left = vw - maxW - 12;
    if (left < 12) left = 12;
    let top = rect.bottom + gap;
    const estHeight = panelRef.current?.offsetHeight || 220;
    if (top + estHeight > vh - 12 && rect.top - gap - estHeight >= 12) {
      top = rect.top - gap - estHeight;
    }
    setPanelStyle({
      position: "fixed",
      top: `${Math.round(top)}px`,
      left: `${Math.round(left)}px`,
      right: "auto",
      width: `${Math.round(maxW)}px`,
    });
  }, [align, portal]);

  useLayoutEffect(() => {
    if (!open || !portal) return undefined;
    updatePortalPosition();
    const raf = window.requestAnimationFrame(updatePortalPosition);
    window.addEventListener("resize", updatePortalPosition);
    window.addEventListener("scroll", updatePortalPosition, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", updatePortalPosition);
      window.removeEventListener("scroll", updatePortalPosition, true);
    };
  }, [open, portal, updatePortalPosition]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (rootRef.current?.contains(target)) return;
      if (panelRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open]);

  const hasActive = activeCount > 0;

  const panelNode = open ? (
    <div
      ref={panelRef}
      id={panelId}
      role="dialog"
      aria-label={`${label}条件`}
      style={portal ? panelStyle : undefined}
      className={`zy-filter-popover__panel${align === "start" ? " zy-filter-popover__panel--start" : ""}${portal ? " zy-filter-popover__panel--portal" : ""}`}
    >
      {children}
      {hasActive ? (
        <div className="zy-filter-popover__footer">
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={() => {
              onResetAll();
              setOpen(false);
              triggerRef.current?.focus();
            }}
          >
            重置全部
          </button>
        </div>
      ) : null}
    </div>
  ) : null;

  return (
    <div
      ref={rootRef}
      className={className ? `zy-filter-popover ${className}` : "zy-filter-popover"}
    >
      <button
        ref={triggerRef}
        type="button"
        className={`btn btn-xs ${iconOnly ? "btn-ghost zy-filter-popover__trigger--icon-only" : "btn-secondary"} zy-filter-popover__trigger${hasActive ? " zy-filter-popover__trigger--active" : ""}`}
        aria-label={hasActive ? `${label}（已启用 ${activeCount} 项）` : label}
        title={label}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-haspopup="dialog"
        onClick={() => setOpen((prev) => !prev)}
      >
        <UiIcon name="filter" size={iconOnly ? 14 : 12} />
        {!iconOnly && <span className="zy-filter-popover__label">{label}</span>}
        {hasActive ? (
          <span className="zy-filter-popover__badge" aria-label={`已启用 ${activeCount} 项筛选`}>
            {activeCount}
          </span>
        ) : null}
      </button>

      {hasActive && !iconOnly ? (
        <button
          type="button"
          className="zy-filter-popover__clear"
          title="清除全部筛选"
          aria-label="清除全部筛选"
          onClick={onResetAll}
        >
          <UiIcon name="x" size={12} />
        </button>
      ) : null}

      {portal && panelNode && typeof document !== "undefined"
        ? createPortal(panelNode, document.body)
        : panelNode}
    </div>
  );
}
