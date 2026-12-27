import React from "react";
import { MailboxFolder } from "../types";
import { MailboxPagination } from "./MailboxPagination";
import { UiIcon } from "./ui/SvgIcon";

export type MailboxListMode = "thread" | "mail";

interface MailboxListPanelProps {
  folder: MailboxFolder;
  mode: MailboxListMode;
  onModeChange: (mode: MailboxListMode) => void;
  levelFilter: string;
  onLevelChange: (level: string) => void;
  readStatusFilter?: string;
  onReadStatusChange?: (status: string) => void;
  triageFilter?: string;
  onTriageChange?: (triage: string) => void;
  sortFilter?: string;
  onSortChange?: (sort: string) => void;
  onOpenGlobalSearch?: (inheritFilters?: boolean) => void;
  page: number;
  pageCount: number;
  total: number;
  limit: number;
  onPageChange: (page: number) => void;
  onLimitChange: (limit: number) => void;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onClearFilters: () => void;
  hasRows: boolean;
  initialScrollTop?: number;
  onScrollTopChange?: (scrollTop: number) => void;
  isVisible?: boolean;
  selectionBar?: React.ReactNode;
  batchBar?: React.ReactNode;
  children: React.ReactNode;
}

function modeLabel(mode: MailboxListMode): string {
  return mode === "thread" ? "会话" : "逐封";
}

function modeUnit(mode: MailboxListMode): string {
  return mode === "thread" ? "个会话" : "封邮件";
}

export function MailboxListPanel({
  folder,
  mode,
  onModeChange,
  levelFilter,
  onLevelChange,
  readStatusFilter = "all",
  onReadStatusChange,
  triageFilter = "all",
  onTriageChange,
  sortFilter = "latest",
  onSortChange,
  onOpenGlobalSearch = () => {},
  page,
  pageCount,
  total,
  limit,
  onPageChange,
  onLimitChange,
  loading,
  error,
  onRetry,
  onClearFilters,
  hasRows,
  initialScrollTop = 0,
  onScrollTopChange,
  isVisible = true,
  selectionBar,
  batchBar,
  children,
}: MailboxListPanelProps) {
  const scrollContainerRef = React.useRef<HTMLDivElement | null>(null);
  const filterStripRef = React.useRef<HTMLDivElement | null>(null);
  const filterMenuRef = React.useRef<HTMLDivElement | null>(null);
  const [filterMenuOpen, setFilterMenuOpen] = React.useState(false);
  const title = folder === "inbound" ? (triageFilter === "spam" ? "垃圾邮件" : "收件箱") : "发件箱";
  const scrollIdentity = [folder, mode, page, limit, levelFilter, readStatusFilter, triageFilter, sortFilter].join(":");
  const previousScrollIdentity = React.useRef(scrollIdentity);
  const pendingScrollTop = React.useRef<number | null>(Math.max(0, initialScrollTop));

  React.useEffect(() => {
    if (!filterMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (filterMenuRef.current && !filterMenuRef.current.contains(event.target as Node)) {
        setFilterMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setFilterMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [filterMenuOpen]);

  React.useLayoutEffect(() => {
    const changed = previousScrollIdentity.current !== scrollIdentity;
    previousScrollIdentity.current = scrollIdentity;
    if (changed) {
      pendingScrollTop.current = 0;
      onScrollTopChange?.(0);
    }
    if (!isVisible) {
      if (!changed) pendingScrollTop.current = Math.max(0, initialScrollTop);
      return;
    }
    if (scrollContainerRef.current && pendingScrollTop.current !== null) {
      scrollContainerRef.current.scrollTop = pendingScrollTop.current;
      pendingScrollTop.current = null;
    }
    // Restored once per list identity. A background row refresh must not jump
    // the reader back to the last snapshot while they are scrolling.
  }, [scrollIdentity, isVisible]);

  const previousFiltersRef = React.useRef({ levelFilter, readStatusFilter, triageFilter });

  React.useEffect(() => {
    const prev = previousFiltersRef.current;
    previousFiltersRef.current = { levelFilter, readStatusFilter, triageFilter };

    let activatedChip: string | null = null;
    if (levelFilter !== prev.levelFilter && (levelFilter === "P0" || levelFilter === "P1")) {
      activatedChip = levelFilter;
    } else if (triageFilter !== prev.triageFilter && triageFilter === "open") {
      activatedChip = "open";
    } else if (readStatusFilter !== prev.readStatusFilter && readStatusFilter === "unread") {
      activatedChip = "unread";
    } else if (
      (levelFilter !== prev.levelFilter || readStatusFilter !== prev.readStatusFilter || triageFilter !== prev.triageFilter)
      && levelFilter === "all" && readStatusFilter === "all" && triageFilter === "all"
    ) {
      activatedChip = "all";
    }

    const strip = filterStripRef.current;
    if (!activatedChip || !strip || strip.scrollWidth <= strip.clientWidth) return;
    const chip = strip.querySelector<HTMLElement>(`[data-filter-chip="${activatedChip}"]`);
    if (!chip) return;

    const chipLeft = chip.offsetLeft;
    const chipRight = chipLeft + chip.offsetWidth;
    if (chipLeft < strip.scrollLeft) {
      strip.scrollLeft = chipLeft;
    } else if (chipRight > strip.scrollLeft + strip.clientWidth) {
      strip.scrollLeft = chipRight - strip.clientWidth;
    }
  }, [levelFilter, readStatusFilter, triageFilter]);

  const isAll =
    levelFilter === "all" &&
    readStatusFilter === "all" &&
    triageFilter === "all";
  const hasSearchFilters = !isAll;
  const hasActiveFilters = !isAll || sortFilter !== "latest";

  const handleQuickChip = (type: "all" | "unread" | "open" | "P0" | "P1") => {
    if (type === "all") {
      onLevelChange("all");
      onReadStatusChange?.("all");
      onTriageChange?.("all");
    } else if (type === "unread") {
      onReadStatusChange?.(readStatusFilter === "unread" ? "all" : "unread");
    } else if (type === "open") {
      onTriageChange?.(triageFilter === "open" ? "all" : "open");
    } else if (type === "P0") {
      onLevelChange(levelFilter === "P0" ? "all" : "P0");
    } else if (type === "P1") {
      onLevelChange(levelFilter === "P1" ? "all" : "P1");
    }
  };

  return (
    <section className="mailbox-panel" aria-label={`${title}列表`}>
      <header className="mailbox-panel__header">
        {/* Row 1: Title + Count + Segmented Mode Switch */}
        <div className="mailbox-panel__title-row">
          <div className="mailbox-panel__title-copy">
            <h2 className="mailbox-panel__title">
              {title}
            </h2>
            <span className="mailbox-panel__count" title={`共 ${total} ${modeUnit(mode)}`}>
              <span className="mailbox-panel__count-full">共 {total} {modeUnit(mode)}</span>
              <span className="mailbox-panel__count-compact" aria-hidden="true">{total}</span>
            </span>
          </div>

          <div className="mailbox-panel__title-actions">
            <div
              className={`mailbox-mode-switch mailbox-mode-switch--${mode}`}
              role="radiogroup"
              aria-label="邮件列表模式"
            >
              <label className={mode === "thread" ? "mailbox-mode-switch__option mailbox-mode-switch__option--active" : "mailbox-mode-switch__option"}>
                <input
                  className="sr-only"
                  type="radio"
                  name="mailbox-list-mode"
                  value="thread"
                  checked={mode === "thread"}
                  onChange={() => onModeChange("thread")}
                />
                <span>{modeLabel("thread")}</span>
              </label>
              <label className={mode === "mail" ? "mailbox-mode-switch__option mailbox-mode-switch__option--active" : "mailbox-mode-switch__option"}>
                <input
                  className="sr-only"
                  type="radio"
                  name="mailbox-list-mode"
                  value="mail"
                  checked={mode === "mail"}
                  onChange={() => onModeChange("mail")}
                />
                <span>{modeLabel("mail")}</span>
              </label>
              <span className="mailbox-mode-switch__thumb" aria-hidden="true" />
            </div>

            <button
              type="button"
              className="mailbox-search-trigger"
              onClick={() => onOpenGlobalSearch(false)}
              aria-label="打开全局邮件搜索"
              title="聚焦全局邮件搜索 (快捷键 /)"
            >
              <UiIcon name="search" size={12} className="mailbox-search__icon" />
              <span className="mailbox-search-trigger__label">搜索</span>
            </button>
          </div>
        </div>

        {/* Row 2: Single-line filter rail with a fixed contextual action */}
        <div className="mailbox-panel__toolbar">
          <div className="mailbox-filter-strip" ref={filterStripRef} role="group" aria-label="邮件快速筛选">
            <button
              type="button"
              data-filter-chip="all"
              onClick={() => handleQuickChip("all")}
              className={`btn btn-xs mailbox-filter-chip ${isAll ? "btn-primary" : "btn-secondary"}`}
              aria-pressed={isAll}
            >
              全部
            </button>

            {onReadStatusChange && (
              <button
                type="button"
                data-filter-chip="unread"
                onClick={() => handleQuickChip("unread")}
                className={`btn btn-xs mailbox-filter-chip ${readStatusFilter === "unread" ? "btn-tint-blue" : "btn-secondary"}`}
                aria-pressed={readStatusFilter === "unread"}
              >
                <span className="mailbox-filter-chip__dot mailbox-filter-chip__dot--unread" aria-hidden="true" />
                <span>未读</span>
              </button>
            )}

            {onTriageChange && (
              <button
                type="button"
                data-filter-chip="open"
                onClick={() => handleQuickChip("open")}
                className={`btn btn-xs mailbox-filter-chip ${triageFilter === "open" ? "btn-tint-amber" : "btn-secondary"}`}
                aria-pressed={triageFilter === "open"}
              >
                <UiIcon name="hourglass" size={12} />
                <span>待处理</span>
              </button>
            )}

            <button
              type="button"
              data-filter-chip="P0"
              onClick={() => handleQuickChip("P0")}
              className={`btn btn-xs mailbox-filter-chip mailbox-filter-chip--secondary ${levelFilter === "P0" ? "btn-tint-rose" : "btn-secondary"}`}
              aria-pressed={levelFilter === "P0"}
            >
              <UiIcon name="priority-p0" size={12} /> P0
            </button>

            <button
              type="button"
              data-filter-chip="P1"
              onClick={() => handleQuickChip("P1")}
              className={`btn btn-xs mailbox-filter-chip mailbox-filter-chip--secondary ${levelFilter === "P1" ? "btn-tint-amber" : "btn-secondary"}`}
              aria-pressed={levelFilter === "P1"}
            >
              <UiIcon name="priority-p1" size={12} /> P1
            </button>
          </div>

          <div className="mailbox-panel__toolbar-actions" ref={filterMenuRef}>
            <button
              type="button"
              className={`btn btn-xs mailbox-filter-more-btn ${levelFilter === "P0" ? "btn-tint-rose" : levelFilter === "P1" ? "btn-tint-amber" : "btn-secondary"}`}
              aria-expanded={filterMenuOpen}
              aria-haspopup="menu"
              aria-label="更多筛选条件"
              title="优先级筛选与沿用筛选搜索"
              onClick={() => setFilterMenuOpen((prev) => !prev)}
            >
              <span>{levelFilter === "P0" || levelFilter === "P1" ? levelFilter : "筛选"}</span>
              <span className="mailbox-filter-more-btn__caret" aria-hidden="true">▾</span>
            </button>

            {hasSearchFilters && (
              <button
                type="button"
                className="btn btn-secondary btn-xs mailbox-search-inherit"
                onClick={() => onOpenGlobalSearch(true)}
                aria-label="沿用当前筛选搜索"
                title="把当前列表筛选复制到全局搜索"
              >
                <UiIcon name="search" size={12} className="mailbox-search-inherit__icon" />
                <span className="mailbox-search-inherit__label">沿用筛选搜索</span>
                <span className="mailbox-search-inherit__label-short" aria-hidden="true">沿用</span>
              </button>
            )}

            {filterMenuOpen && (
              <div className="mailbox-filter-popover" role="menu" aria-label="更多邮件筛选">
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={levelFilter === "P0"}
                  className={`mailbox-filter-popover__item${levelFilter === "P0" ? " mailbox-filter-popover__item--active" : ""}`}
                  onClick={() => {
                    handleQuickChip("P0");
                    setFilterMenuOpen(false);
                  }}
                >
                  <UiIcon name="priority-p0" size={12} />
                  <span>P0 紧急</span>
                </button>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={levelFilter === "P1"}
                  className={`mailbox-filter-popover__item${levelFilter === "P1" ? " mailbox-filter-popover__item--active" : ""}`}
                  onClick={() => {
                    handleQuickChip("P1");
                    setFilterMenuOpen(false);
                  }}
                >
                  <UiIcon name="priority-p1" size={12} />
                  <span>P1 重要</span>
                </button>
                {hasSearchFilters && (
                  <>
                    <div className="mailbox-filter-popover__divider" role="separator" />
                    <button
                      type="button"
                      role="menuitem"
                      className="mailbox-filter-popover__item"
                      onClick={() => {
                        setFilterMenuOpen(false);
                        onOpenGlobalSearch(true);
                      }}
                    >
                      <UiIcon name="search" size={12} />
                      <span>沿用当前筛选搜索</span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          {/* Accessible Level Filter Select for Tests & Keyboard */}
          <label className={`mailbox-level-filter mailbox-level-filter--${levelFilter.toLowerCase()} mailbox-level-filter--hidden`}>
            <span className="sr-only">优先级筛选</span>
            <select
              value={levelFilter}
              onChange={(event) => onLevelChange(event.target.value)}
              title="选择优先级筛选级别"
              aria-label="优先级筛选"
            >
              <option value="all">全部级别</option>
              <option value="P0">P0 紧急</option>
              <option value="P1">P1 重要</option>
              <option value="P2">P2 普通</option>
            </select>
          </label>
        </div>
      </header>

      {hasRows && selectionBar}

      <div className="mailbox-list-scroll" ref={scrollContainerRef} onScroll={(event) => { if (isVisible) onScrollTopChange?.(event.currentTarget.scrollTop); }}>
        {loading && !hasRows && (
          <div className="mailbox-skeletons" role="status" aria-label={`正在加载${modeLabel(mode)}列表`}>
            {[0, 1, 2, 3].map((row) => <div key={row} className="mailbox-skeleton-row" aria-hidden="true" />)}
          </div>
        )}

        {loading && hasRows && (
          <div className="mailbox-loading" role="status" aria-live="polite">
            <span className="mailbox-loading__spinner" aria-hidden="true" />
            <span>正在更新列表…</span>
          </div>
        )}

        {error && hasRows && (
          <div className="mailbox-error" role="alert">
            <div className="mailbox-error__content">
              <strong>加载遇到问题</strong>
              <p>{error}</p>
            </div>
            <div className="mailbox-error__actions">
              <button
                type="button"
                className="mailbox-error__button mailbox-error__button--retry"
                onClick={onRetry}
              >
                重新加载
              </button>
              <button
                type="button"
                className="mailbox-error__button"
                onClick={onClearFilters}
              >
                清除筛选
              </button>
            </div>
          </div>
        )}

        {error && !hasRows && !loading && (
          <div className="mailbox-state mailbox-state--error" role="alert">
            <strong>加载遇到问题</strong>
            <p>{error}</p>
            <div className="mailbox-state__actions">
              <button type="button" onClick={onRetry}>重新加载</button>
              <button type="button" onClick={onClearFilters}>清除筛选</button>
            </div>
          </div>
        )}

        {!loading && !error && !hasRows && (
          <div className="mailbox-state">
            <strong>{hasActiveFilters ? `暂无符合条件的${modeLabel(mode)}` : `暂无${modeLabel(mode)}`}</strong>
            <p>{hasActiveFilters ? "调整或清除筛选条件后重试。" : "完成邮件同步后，这里会显示结果。"}</p>
            {hasActiveFilters && <button type="button" onClick={onClearFilters}>清除筛选</button>}
          </div>
        )}

        {hasRows && children}
      </div>

      {batchBar}

      <MailboxPagination
        page={page}
        pageCount={pageCount}
        total={total}
        limit={limit}
        loading={loading}
        unit="封"
        onPageChange={onPageChange}
        onLimitChange={onLimitChange}
      />
    </section>
  );
}
