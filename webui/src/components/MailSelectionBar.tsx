import React, { useEffect, useRef, useState } from "react";

export type MailSelectionPreset = "all" | "unread" | "read" | "open" | "invert" | "none";

export interface MailSelectionPresetCounts {
  unread: number;
  read: number;
  open: number;
}

interface MailSelectionBarProps {
  totalOnPage: number;
  selectedCount: number;
  allPageSelected: boolean;
  somePageSelected: boolean;
  busy?: boolean;
  isSpamView?: boolean;
  presetCounts?: MailSelectionPresetCounts;
  onToggleSelectAllPage: () => void;
  onSelectPreset: (preset: MailSelectionPreset) => void;
}

const PRESET_OPTIONS: ReadonlyArray<{
  preset: MailSelectionPreset;
  label: string;
}> = [
  { preset: "all", label: "全选本页" },
  { preset: "unread", label: "选择未读" },
  { preset: "read", label: "选择已读" },
  { preset: "open", label: "选择待处理" },
  { preset: "invert", label: "反选本页" },
];

export function MailSelectionBar({
  totalOnPage,
  selectedCount,
  allPageSelected,
  somePageSelected,
  busy = false,
  isSpamView = false,
  presetCounts,
  onToggleSelectAllPage,
  onSelectPreset,
}: MailSelectionBarProps) {
  const presetOptions = isSpamView
    ? PRESET_OPTIONS.filter((option) => option.preset !== "open")
    : PRESET_OPTIONS;
  const [menuOpen, setMenuOpen] = useState(false);
  const checkboxRef = useRef<HTMLInputElement | null>(null);
  const menuWrapperRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const pendingFocusTarget = useRef<"first" | "last" | null>(null);

  useEffect(() => {
    if (!checkboxRef.current) return;
    checkboxRef.current.indeterminate = somePageSelected && !allPageSelected;
  }, [somePageSelected, allPageSelected]);

  useEffect(() => {
    if (!menuOpen) return;
    const enabledItems = itemRefs.current.filter((item): item is HTMLButtonElement => Boolean(item && !item.disabled));
    if (pendingFocusTarget.current === "last") {
      enabledItems[enabledItems.length - 1]?.focus();
    } else if (pendingFocusTarget.current === "first") {
      enabledItems[0]?.focus();
    }
    pendingFocusTarget.current = null;
  }, [menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (menuWrapperRef.current && !menuWrapperRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [menuOpen]);

  const handlePresetClick = (preset: MailSelectionPreset) => {
    setMenuOpen(false);
    onSelectPreset(preset);
    triggerRef.current?.focus();
  };

  const getPresetCount = (preset: MailSelectionPreset): number | undefined => {
    if (preset === "all") return totalOnPage;
    if (!presetCounts) return undefined;
    if (preset === "unread") return presetCounts.unread;
    if (preset === "read") return presetCounts.read;
    if (preset === "open") return presetCounts.open;
    return undefined;
  };

  const isPresetDisabled = (preset: MailSelectionPreset): boolean => {
    if (busy || totalOnPage === 0) return true;
    const count = getPresetCount(preset);
    return count !== undefined && count === 0;
  };

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const enabledItems = itemRefs.current.filter((item): item is HTMLButtonElement => Boolean(item && !item.disabled));
    if (enabledItems.length === 0) return;
    const currentIndex = enabledItems.findIndex((item) => item === document.activeElement);

    if (event.key === "ArrowDown") {
      event.preventDefault();
      const nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % enabledItems.length;
      enabledItems[nextIndex]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      const prevIndex = currentIndex <= 0 ? enabledItems.length - 1 : currentIndex - 1;
      enabledItems[prevIndex]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      enabledItems[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      enabledItems[enabledItems.length - 1]?.focus();
    } else if (event.key === "Tab") {
      setMenuOpen(false);
    }
  };

  return (
    <div className="mail-selection-bar" role="region" aria-label="批量选择工具栏">
      <div className="mail-selection-bar__controls" ref={menuWrapperRef}>
        <label className="mail-selection-bar__check-wrap" title={allPageSelected ? "取消全选本页" : "全选本页"}>
          <input
            ref={checkboxRef}
            type="checkbox"
            className="mail-selection-bar__checkbox"
            checked={totalOnPage > 0 && allPageSelected}
            disabled={busy || totalOnPage === 0}
            aria-label={allPageSelected ? "取消全选本页" : "全选本页"}
            onChange={onToggleSelectAllPage}
          />
        </label>

        <button
          ref={triggerRef}
          type="button"
          className="mail-selection-bar__trigger"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label="批量选择菜单"
          title="批量选择方式"
          disabled={busy || totalOnPage === 0}
          onClick={() => {
            setMenuOpen((open) => {
              if (!open) pendingFocusTarget.current = "first";
              return !open;
            });
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              pendingFocusTarget.current = "first";
              setMenuOpen(true);
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              pendingFocusTarget.current = "last";
              setMenuOpen(true);
            }
          }}
        >
          <svg
            width="11"
            height="11"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </button>

        {menuOpen && (
          <div
            className="mail-selection-bar__menu"
            role="menu"
            aria-label="快速批量选择"
            onKeyDown={handleMenuKeyDown}
          >
            {presetOptions.map((option, index) => {
              const count = getPresetCount(option.preset);
              return (
                <button
                  key={option.preset}
                  ref={(el) => { itemRefs.current[index] = el; }}
                  type="button"
                  role="menuitem"
                  className="mail-selection-bar__menu-item"
                  disabled={isPresetDisabled(option.preset)}
                  onClick={() => handlePresetClick(option.preset)}
                >
                  <span>{option.label}</span>
                  {count !== undefined && (
                    <span className="mail-selection-bar__menu-count">{count}</span>
                  )}
                </button>
              );
            })}
            <button
              ref={(el) => { itemRefs.current[presetOptions.length] = el; }}
              type="button"
              role="menuitem"
              className="mail-selection-bar__menu-item mail-selection-bar__menu-item--danger"
              disabled={busy || selectedCount === 0}
              onClick={() => handlePresetClick("none")}
            >
              <span>清空选择</span>
            </button>
          </div>
        )}
      </div>

      <div className="mail-selection-bar__status">
        {selectedCount > 0 ? (
          <>
            <span className="mail-selection-bar__count">已选 {selectedCount} 封</span>
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              disabled={busy}
              onClick={() => onSelectPreset("none")}
            >
              清空
            </button>
          </>
        ) : (
          <span className="mail-selection-bar__hint">Shift / ⌘ 点击可多选</span>
        )}
      </div>

      <span className="sr-only" role="status" aria-live="polite">
        {selectedCount > 0 ? `已选 ${selectedCount} 封邮件` : ""}
      </span>
    </div>
  );
}
