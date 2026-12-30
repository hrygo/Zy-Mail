import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { UiIcon } from "./ui/SvgIcon";
import {
  computeDateMorningIso,
  computeLaterTodayIso,
  computeNextMondayMorningIso,
  computeNextMorningIso,
  formatChineseDateWithWeekday,
  getCstTodayDateStr,
} from "./today-presentation";

export interface TodaySnoozeMenuProps {
  disabled?: boolean;
  label?: string;
  ariaLabel?: string;
  compact?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  onSelectSnooze: (untilIso: string, labelText: string) => Promise<void> | void;
}

export function TodaySnoozeMenu({
  disabled = false,
  label = "推迟",
  ariaLabel,
  compact = false,
  defaultOpen = false,
  onOpenChange,
  onSelectSnooze,
}: TodaySnoozeMenuProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [customDate, setCustomDate] = useState(() => getCstTodayDateStr());
  const [menuStyle, setMenuStyle] = useState<CSSProperties | undefined>(undefined);
  const dateInputId = useId();
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const onSelectSnoozeRef = useRef(onSelectSnooze);
  onSelectSnoozeRef.current = onSelectSnooze;

  const updateMenuPosition = useCallback(() => {
    const trigger = triggerRef.current;
    const wrap = wrapRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setMenuStyle(undefined);
      return;
    }
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const gap = 6;
    const margin = 12;
    const menuWidth = menuRef.current?.offsetWidth || 248;
    const menuHeight = menuRef.current?.offsetHeight || 220;

    let left = rect.right - menuWidth;
    if (left + menuWidth > vw - margin) left = vw - menuWidth - margin;
    if (left < margin) left = margin;

    let top = rect.bottom + gap;
    if (top + menuHeight > vh - margin && rect.top - gap - menuHeight >= margin) {
      top = rect.top - gap - menuHeight;
    } else if (top + menuHeight > vh - margin) {
      top = Math.max(margin, vh - menuHeight - margin);
    }

    // Measure the effective containing-block origin because ancestors such as
    // .today-row-quick-actions apply transform: translateY(-50%), turning them
    // into the containing block for position: fixed descendants.
    let offsetLeft = 0;
    let offsetTop = 0;
    if (wrap) {
      const probe = document.createElement("div");
      probe.setAttribute("data-snooze-origin-probe", "1");
      probe.style.position = "fixed";
      probe.style.left = "0px";
      probe.style.top = "0px";
      probe.style.width = "0px";
      probe.style.height = "0px";
      probe.style.visibility = "hidden";
      probe.style.pointerEvents = "none";
      wrap.appendChild(probe);
      const originRect = probe.getBoundingClientRect();
      offsetLeft = originRect.left;
      offsetTop = originRect.top;
      probe.remove();
    }

    const relTop = `${Math.round(top - offsetTop)}px`;
    const relLeft = `${Math.round(left - offsetLeft)}px`;
    setMenuStyle((prev) => (
      prev
      && prev.position === "fixed"
      && prev.top === relTop
      && prev.left === relLeft
      && prev.right === "auto"
        ? prev
        : {
          position: "fixed",
          top: relTop,
          left: relLeft,
          right: "auto",
        }
    ));
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setMenuStyle(undefined);
      return undefined;
    }
    updateMenuPosition();
    const raf = window.requestAnimationFrame(updateMenuPosition);
    window.addEventListener("resize", updateMenuPosition);
    window.addEventListener("scroll", updateMenuPosition, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", updateMenuPosition);
      window.removeEventListener("scroll", updateMenuPosition, true);
    };
  }, [open, updateMenuPosition]);

  useEffect(() => {
    setOpen(defaultOpen);
  }, [defaultOpen]);

  useEffect(() => {
    if (!open) return;
    const handleOutside = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
        onOpenChange?.(false);
      }
    };
    const handleEsc = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      const inInput =
        target instanceof HTMLElement &&
        (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable);
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        onOpenChange?.(false);
        triggerRef.current?.focus({ preventScroll: true });
        return;
      }
      if (inInput || disabled) return;
      if (event.key === "1") {
        event.preventDefault();
        event.stopPropagation();
        choose(computeLaterTodayIso(), "今天稍后提醒");
      } else if (event.key === "2") {
        event.preventDefault();
        event.stopPropagation();
        choose(computeNextMorningIso(1), "明天上午提醒");
      } else if (event.key === "3") {
        event.preventDefault();
        event.stopPropagation();
        choose(computeNextMondayMorningIso(), "下周一提醒");
      }
    };
    document.addEventListener("mousedown", handleOutside);
    window.addEventListener("keydown", handleEsc, true);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      window.removeEventListener("keydown", handleEsc, true);
    };
  }, [disabled, open, onOpenChange]);

  const choose = (untilIso: string, labelText: string) => {
    setOpen(false);
    onOpenChange?.(false);
    void onSelectSnoozeRef.current(untilIso, labelText);
  };

  return (
    <div
      className={`today-snooze-wrap${compact ? " today-snooze-wrap--compact" : ""}`}
      ref={wrapRef}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (!open) return;
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          setOpen(false);
          onOpenChange?.(false);
          triggerRef.current?.focus({ preventScroll: true });
          return;
        }
        if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
          const target = e.target as HTMLElement | null;
          if (target instanceof HTMLInputElement) return;
          const items = Array.from(
            wrapRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
          );
          if (items.length === 0) return;
          e.preventDefault();
          e.stopPropagation();
          const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement);
          const nextIdx =
            e.key === "Home"
              ? 0
              : e.key === "End"
                ? items.length - 1
                : e.key === "ArrowDown"
                  ? (currentIdx + 1) % items.length
                  : (currentIdx <= 0 ? items.length - 1 : currentIdx - 1);
          items[nextIdx]?.focus();
        }
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className={compact ? "today-pill-btn" : "btn btn-sm btn-secondary today-btn-snooze"}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          const next = !open;
          setOpen(next);
          onOpenChange?.(next);
        }}
      >
        <span>{label}</span>
        <UiIcon name="chevron-down" size={12} />
      </button>
      {open && (
        <div
          ref={menuRef}
          className="today-snooze-menu"
          role="menu"
          aria-label="选择提醒时间"
          style={menuStyle}
        >
          <button
            type="button"
            role="menuitem"
            className="today-snooze-option"
            disabled={disabled}
            onClick={() => choose(computeLaterTodayIso(), "今天稍后提醒")}
          >
            <span>今天稍后</span>
            <span className="today-snooze-option__right">
              <span className="today-snooze-option__hint">约2小时后</span>
              <kbd className="today-kbd">1</kbd>
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="today-snooze-option"
            disabled={disabled}
            onClick={() => choose(computeNextMorningIso(1), "明天上午提醒")}
          >
            <span>明天上午</span>
            <span className="today-snooze-option__right">
              <span className="today-snooze-option__hint">09:00</span>
              <kbd className="today-kbd">2</kbd>
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="today-snooze-option"
            disabled={disabled}
            onClick={() => choose(computeNextMondayMorningIso(), "下周一提醒")}
          >
            <span>下周一</span>
            <span className="today-snooze-option__right">
              <span className="today-snooze-option__hint">09:00</span>
              <kbd className="today-kbd">3</kbd>
            </span>
          </button>
          <div className="today-snooze-custom">
            <label className="today-snooze-custom__label" htmlFor={dateInputId}>
              自选日期
            </label>
            <div className="today-snooze-custom__row">
              <input
                id={dateInputId}
                type="date"
                value={customDate}
                min={getCstTodayDateStr()}
                onChange={(e) => setCustomDate(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={disabled || !customDate}
                onClick={() =>
                  choose(
                    computeDateMorningIso(customDate),
                    `已设为 ${formatChineseDateWithWeekday(customDate)} 提醒`,
                  )
                }
              >
                确定
              </button>
            </div>
            {customDate && (
              <p className="today-snooze-custom__preview" aria-live="polite">
                {formatChineseDateWithWeekday(customDate)} 09:00 提醒
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
