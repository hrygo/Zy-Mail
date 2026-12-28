import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { UiIcon } from "./SvgIcon";

export interface FilterPopoverProps {
  activeCount: number;
  onResetAll: () => void;
  label?: string;
  align?: "start" | "end";
  children: ReactNode;
  className?: string;
}

export function FilterPopover({
  activeCount,
  onResetAll,
  label = "筛选",
  align = "end",
  children,
  className,
}: FilterPopoverProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  const hasActive = activeCount > 0;

  return (
    <div
      ref={rootRef}
      className={className ? `zy-filter-popover ${className}` : "zy-filter-popover"}
    >
      <button
        ref={triggerRef}
        type="button"
        className={`btn btn-xs btn-secondary zy-filter-popover__trigger${hasActive ? " zy-filter-popover__trigger--active" : ""}`}
        aria-label={hasActive ? `${label}（已启用 ${activeCount} 项）` : label}
        title={label}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-haspopup="dialog"
        onClick={() => setOpen((prev) => !prev)}
      >
        <UiIcon name="filter" size={12} />
        <span className="zy-filter-popover__label">{label}</span>
        {hasActive ? (
          <span className="zy-filter-popover__badge" aria-label={`已启用 ${activeCount} 项筛选`}>
            {activeCount}
          </span>
        ) : null}
      </button>

      {hasActive ? (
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

      {open ? (
        <div
          id={panelId}
          role="dialog"
          aria-label={`${label}条件`}
          className={`zy-filter-popover__panel${align === "start" ? " zy-filter-popover__panel--start" : ""}`}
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
                }}
              >
                重置全部
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
