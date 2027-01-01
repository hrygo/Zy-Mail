import React from "react";
import { MailboxFolder } from "../types";
import { MailboxPagination } from "./MailboxPagination";
import { FilterPopover, PageHeaderPortal, SubToolbar } from "./ui";
import { UiIcon } from "./ui/SvgIcon";
import { formatPriorityLabel } from "../utils/priority-labels";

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
  bulkSelectOpen?: boolean;
  onToggleBulkSelect?: () => void;
  selectionBar?: React.ReactNode;
  batchBar?: React.ReactNode;
  sessionReadOnly?: boolean;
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
  bulkSelectOpen = false,
  onToggleBulkSelect,
  selectionBar,
  batchBar,
  sessionReadOnly = false,
  children,
}: MailboxListPanelProps) {
  const scrollContainerRef = React.useRef<HTMLDivElement | null>(null);
  const filterStripRef = React.useRef<HTMLDivElement | null>(null);
  const title = folder === "inbound" ? (triageFilter === "spam" ? "垃圾邮件" : "收件箱") : "发件箱";
  const scrollIdentity = [folder, mode, page, limit, levelFilter, readStatusFilter, triageFilter, sortFilter].join(":");
  const previousScrollIdentity = React.useRef(scrollIdentity);
  const pendingScrollTop = React.useRef<number | null>(Math.max(0, initialScrollTop));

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

  const isOutbound = folder === "outbound";
  const isSpamView = folder === "inbound" && triageFilter === "spam";
  const isAll = isSpamView
    ? readStatusFilter === "all"
    : levelFilter === "all" && (isOutbound || (readStatusFilter === "all" && triageFilter === "all"));
  const hasSearchFilters = isSpamView ? readStatusFilter !== "all" : !isAll;
  const hasActiveFilters = isSpamView
    ? (readStatusFilter !== "all" || sortFilter !== "latest")
    : (!isAll || sortFilter !== "latest");

  const handleQuickChip = (type: "all" | "unread" | "open" | "P0" | "P1" | "P2") => {
    if (type === "all") {
      onLevelChange("all");
      onReadStatusChange?.("all");
      if (!isSpamView) {
        onTriageChange?.("all");
      }
    } else if (type === "unread") {
      onReadStatusChange?.(readStatusFilter === "unread" ? "all" : "unread");
    } else if (type === "open") {
      onTriageChange?.(triageFilter === "open" ? "all" : "open");
    } else if (type === "P0") {
      onLevelChange(levelFilter === "P0" ? "all" : "P0");
    } else if (type === "P1") {
      onLevelChange(levelFilter === "P1" ? "all" : "P1");
    } else if (type === "P2") {
      onLevelChange(levelFilter === "P2" ? "all" : "P2");
    }
  };

  const priorityActiveCount = levelFilter !== "all" ? 1 : 0;

  return (
    <section className="mailbox-panel" aria-label={`${title}列表`}>
      <PageHeaderPortal
        className="mailbox-panel__header mailbox-panel__title-row"
        leading={
          <div className="mailbox-panel__title-copy ui-header-leading">
            <h1 className="mailbox-panel__title ui-header-title">
              {title}
            </h1>
            <span className="mailbox-panel__count ui-header-pill" title={`共 ${total} ${modeUnit(mode)}`}>
              <span className="mailbox-panel__count-full">共 {total} {modeUnit(mode)}</span>
              <span className="mailbox-panel__count-compact" aria-hidden="true">{total}</span>
            </span>
          </div>
        }
        trailing={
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
          </div>
        }
      />

      <SubToolbar
        className="mailbox-panel__toolbar"
        aria-label="邮件筛选栏"
        leading={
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

            {!isOutbound && onReadStatusChange && (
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

            {!isOutbound && !isSpamView && onTriageChange && (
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

            {!isSpamView && (
              <>
                <button
                  type="button"
                  data-filter-chip="P0"
                  onClick={() => handleQuickChip("P0")}
                  className={`btn btn-xs mailbox-filter-chip ${!isOutbound ? "mailbox-filter-chip--secondary " : ""}${levelFilter === "P0" ? "btn-tint-rose" : "btn-secondary"}`}
                  aria-pressed={levelFilter === "P0"}
                >
                  <UiIcon name="priority-p0" size={12} /> 紧急
                </button>

                <button
                  type="button"
                  data-filter-chip="P1"
                  onClick={() => handleQuickChip("P1")}
                  className={`btn btn-xs mailbox-filter-chip ${!isOutbound ? "mailbox-filter-chip--secondary " : ""}${levelFilter === "P1" ? "btn-tint-amber" : "btn-secondary"}`}
                  aria-pressed={levelFilter === "P1"}
                >
                  <UiIcon name="priority-p1" size={12} /> 重要
                </button>
              </>
            )}
          </div>
        }
        trailing={
          <>
            <div className="mailbox-panel__toolbar-actions">
              {!isSpamView && (
                <FilterPopover
                  activeCount={priorityActiveCount}
                  onResetAll={() => onLevelChange("all")}
                  label={priorityActiveCount ? formatPriorityLabel(levelFilter) : "筛选"}
                  className="mailbox-filter-more-btn"
                >
                  <button
                    type="button"
                    className={`mailbox-filter-popover__item${levelFilter === "P0" ? " mailbox-filter-popover__item--active" : ""}`}
                    onClick={() => handleQuickChip("P0")}
                  >
                    <UiIcon name="priority-p0" size={12} />
                    <span>紧急</span>
                  </button>
                  <button
                    type="button"
                    className={`mailbox-filter-popover__item${levelFilter === "P1" ? " mailbox-filter-popover__item--active" : ""}`}
                    onClick={() => handleQuickChip("P1")}
                  >
                    <UiIcon name="priority-p1" size={12} />
                    <span>重要</span>
                  </button>
                  <button
                    type="button"
                    className={`mailbox-filter-popover__item${levelFilter === "P2" ? " mailbox-filter-popover__item--active" : ""}`}
                    onClick={() => handleQuickChip("P2")}
                  >
                    <UiIcon name="priority-p2" size={12} />
                    <span>常规</span>
                  </button>
                  {hasSearchFilters && (
                    <>
                      <div className="mailbox-filter-popover__divider" role="separator" />
                      <button
                        type="button"
                        className="mailbox-filter-popover__item"
                        onClick={() => onOpenGlobalSearch(true)}
                      >
                        <UiIcon name="search" size={12} />
                        <span>沿用当前筛选搜索</span>
                      </button>
                    </>
                  )}
                </FilterPopover>
              )}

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
                  <span className="mailbox-search-inherit__label-short" aria-hidden="true">筛选搜索</span>
                </button>
              )}

              {onToggleBulkSelect && mode === "mail" && !isOutbound && (
                <button
                  type="button"
                  data-testid="mailbox-bulk-select-toggle"
                  className={`btn btn-xs ${bulkSelectOpen ? "btn-tint-blue" : "btn-ghost"} mailbox-bulk-select-toggle`}
                  aria-pressed={bulkSelectOpen}
                  aria-label="批量选择邮件"
                  title={bulkSelectOpen ? "收起批量选择栏" : "批量选择邮件"}
                  onClick={onToggleBulkSelect}
                >
                  <UiIcon name="check-square" size={13} />
                </button>
              )}
            </div>

            {!isSpamView && (
              /* Accessible Level Filter Select for Tests & Keyboard */
              <label className={`mailbox-level-filter mailbox-level-filter--${levelFilter.toLowerCase()} mailbox-level-filter--hidden`}>
                <span className="sr-only">优先级筛选</span>
                <select
                  value={levelFilter}
                  onChange={(event) => onLevelChange(event.target.value)}
                  title="选择优先级筛选级别"
                  aria-label="优先级筛选"
                >
                  <option value="all">全部级别</option>
                  <option value="P0">紧急</option>
                  <option value="P1">重要</option>
                  <option value="P2">常规</option>
                </select>
              </label>
            )}
          </>
        }
      />

      {isSpamView && (
        <div className="mailbox-spam-notice" role="note">
          <UiIcon name="shield-alert" size={13} />
          <span>
            本视图中的邮件已安全隔离：默认禁用正文链接、附件与回复；移出垃圾会同步训练本地识别模型。
            {mode === "thread" && hasRows ? "切至「逐封」可批量移出。" : ""}
          </span>
        </div>
      )}

      {sessionReadOnly && hasRows && (
        <div className="mailbox-readonly-notice" role="note" data-testid="mailbox-readonly-notice">
          <UiIcon name="clock" size={12} />
          <span>当前为离线缓存只读视图</span>
        </div>
      )}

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
              <button type="button" className="btn btn-sm btn-primary" onClick={onRetry}>重新加载</button>
              <button type="button" className="btn btn-sm btn-secondary" onClick={onClearFilters}>清除筛选</button>
            </div>
          </div>
        )}

        {!loading && !error && !hasRows && (
          <div className="mailbox-state">
            {isSpamView ? (
              hasActiveFilters ? (
                <>
                  <strong>暂无符合条件的垃圾邮件</strong>
                  <p>清除筛选条件后查看全部隔离邮件。</p>
                  <button type="button" className="btn btn-sm btn-secondary" onClick={onClearFilters}>清除筛选</button>
                </>
              ) : (
                <>
                  <strong>垃圾邮件箱为空</strong>
                  <p>被自动拦截或手动标为垃圾的邮件会安全隔离存放在这里。</p>
                </>
              )
            ) : (
              <>
                <strong>{hasActiveFilters ? `暂无符合条件的${modeLabel(mode)}` : `暂无${modeLabel(mode)}`}</strong>
                <p>{hasActiveFilters ? "调整或清除筛选条件后重试。" : "完成邮件同步后，这里会显示结果。"}</p>
                {hasActiveFilters && <button type="button" className="btn btn-sm btn-secondary" onClick={onClearFilters}>清除筛选</button>}
              </>
            )}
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
        unit={mode === "thread" ? "个会话" : "封"}
        onPageChange={onPageChange}
        onLimitChange={onLimitChange}
      />
    </section>
  );
}
