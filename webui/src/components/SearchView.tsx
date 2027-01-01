import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  Mail,
  MailDetailTab,
  MailSearchFilters,
  MailSearchMeta,
  MailSearchContext,
  MailSearchRecord,
  MailSearchSort,
} from "../types";
import { MailList } from "./MailList";
import { MailDetail } from "./MailDetail";
import { MailboxPagination } from "./MailboxPagination";
import { PageHeaderPortal } from "./ui";
import { UiIcon } from "./ui/SvgIcon";
import type { HumanComposeLaunch } from "./ComposeMailView";
import {
  isMailSearchContextEffective,
  mailSearchFilterEntries,
  normalizeMailSearchFilters,
  sanitizeEffectiveMailSearchFilters,
} from "../search-state";

const SAVED_SEARCHES_KEY = "zymail_saved_searches_v1";
const MAX_SAVED_SEARCHES = 8;

function readSavedSearches(): MailSearchRecord[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(SAVED_SEARCHES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is MailSearchRecord => (
        Boolean(item)
        && typeof item === "object"
        && typeof item.id === "string"
        && typeof item.query === "string"
        && (item.keywordMode === "phrase" || item.keywordMode === "all_words")
        && (item.sort === "relevance" || item.sort === "latest")
        && Boolean(item.filters)
      ))
      .slice(0, MAX_SAVED_SEARCHES);
  } catch {
    return [];
  }
}

function writeSavedSearches(records: readonly MailSearchRecord[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SAVED_SEARCHES_KEY, JSON.stringify(records.slice(0, MAX_SAVED_SEARCHES)));
  } catch {
    // Ignore storage quota or sandbox errors.
  }
}

function buildIncludeSpamRescueFilters(context: MailSearchContext): MailSearchFilters {
  return normalizeMailSearchFilters({
    ...context.filters,
    direction: "inbound",
    level: "all",
    triageState: "spam",
    includeSpam: false,
  });
}

function savedSearchSignature(record: Pick<MailSearchRecord, "query" | "keywordMode" | "filters" | "sort">): string {
  return JSON.stringify({
    query: record.query.trim(),
    keywordMode: record.keywordMode,
    filters: sanitizeEffectiveMailSearchFilters(record.filters),
    sort: record.sort,
  });
}

function formatSavedSearchLabel(record: MailSearchRecord): string {
  const q = record.query.trim();
  const entryCount = mailSearchFilterEntries(sanitizeEffectiveMailSearchFilters(record.filters)).length;
  if (q && entryCount > 0) return `${q}（${entryCount}项）`;
  if (q) return q;
  if (entryCount > 0) return `${scopeLabel(record.filters.direction)}（${entryCount}项）`;
  return scopeLabel(record.filters.direction);
}

export type SearchViewProps = {
  context: MailSearchContext;
  results: Mail[];
  total: number;
  pageCount: number;
  loading: boolean;
  error: string | null;
  search?: MailSearchMeta | null;
  requestId?: string | null;
  recentQueries: readonly MailSearchRecord[];
  selectedEmailId: number | null;
  selectedTab?: MailDetailTab;
  detailBackLabel?: string;
  onUseRecentSearch: (record: MailSearchRecord) => void;
  onClearRecentQueries?: () => void;
  onFiltersApply: (filters: MailSearchFilters) => void;
  onSortChange: (sort: MailSearchSort) => void;
  onExitSearch?: () => void;
  originLabel?: string;
  onClearFilters: () => void;
  onResetSearch?: () => void;
  onPageChange: (page: number) => void;
  onRetry: () => void;
  onSelect: (mail: Mail) => void;
  selectedIds?: ReadonlySet<number>;
  bulkSelectOpen?: boolean;
  onToggleBulkSelect?: () => void;
  onToggleSelect?: (mail: Mail, shiftKey: boolean) => void;
  selectionBar?: React.ReactNode;
  batchBar?: React.ReactNode;
  onBackToResults: () => void;
  onReadRequest?: (mail: Mail, isRead: boolean) => void;
  onTriageRequest?: (mail: Mail, state: "open" | "handled") => void;
  onReadChange?: (emailId: number, isRead: boolean) => void;
  onTriageChange?: (emailId: number, state: "open" | "handled" | "snoozed" | "spam") => void;
  onClassificationChange?: (emailId: number, level: "P0" | "P1" | "P2" | null) => void;
  onOpenHumanCompose?: (launch: HumanComposeLaunch) => void;
  onOpenActions?: (sourceEmailId: number) => void;
  onSelectMailById?: (id: number, tab?: MailDetailTab) => void;
  onScrollTopChange?: (scrollTop: number) => void;
  detailVersion?: number;
};

const FILTER_LABELS: Record<keyof MailSearchFilters, string> = {
  direction: "范围",
  level: "优先级",
  readStatus: "阅读状态",
  triageState: "处置状态",
  includeSpam: "垃圾邮件",
  hasAttachment: "附件",
  since: "开始日期",
  until: "结束日期",
  sender: "发件人",
  recipient: "收件人",
  cc: "抄送",
};

function scopeLabel(direction: MailSearchFilters["direction"]): string {
  return direction === "inbound" ? "收件" : direction === "outbound" ? "发件" : "全部邮件";
}

/**
 * §5.3: 范围说明必须讲清“全部邮件”默认不含垃圾邮件，否则用户会把默认范围
 * 读成字面上的全部。勾选“包含垃圾邮件”后说明同步切换。
 */
function scopeDescription(filters: MailSearchFilters): string {
  if (filters.triageState === "spam") {
    return `${scopeLabel(filters.direction)}（仅垃圾邮件）`;
  }
  const includesSpam = filters.direction !== "outbound" && filters.triageState === "all" && filters.includeSpam;
  return `${scopeLabel(filters.direction)}（${includesSpam ? "含" : "不含"}垃圾邮件）`;
}

export function SearchView({
  context,
  results,
  total,
  pageCount,
  loading,
  error,
  requestId,
  recentQueries,
  selectedEmailId,
  selectedTab = "body",
  detailBackLabel = "返回搜索结果",
  onUseRecentSearch,
  onClearRecentQueries,
  onFiltersApply,
  onSortChange,
  onExitSearch,
  originLabel = "返回邮件",
  onClearFilters,
  onResetSearch,
  onPageChange,
  onRetry,
  onSelect,
  selectedIds,
  bulkSelectOpen = false,
  onToggleBulkSelect,
  onToggleSelect,
  selectionBar,
  batchBar,
  onBackToResults,
  onReadRequest,
  onTriageRequest,
  onReadChange,
  onTriageChange,
  onClassificationChange,
  onOpenHumanCompose,
  onOpenActions,
  onSelectMailById,
  onScrollTopChange,
  detailVersion = 0,
}: SearchViewProps) {
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [compactLayout, setCompactLayout] = useState(false);
  const [filterDraft, setFilterDraft] = useState(() => sanitizeEffectiveMailSearchFilters(context.filters));
  const [savedSearches, setSavedSearches] = useState<MailSearchRecord[]>(() => readSavedSearches());
  const resultsScrollRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollRestoreRef = useRef<number | null>(null);
  const restoreFocusEmailIdRef = useRef<number | null>(null);
  const rootRef = useRef<HTMLElement | null>(null);
  const filterButtonRef = useRef<HTMLButtonElement | null>(null);
  const filterPanelRef = useRef<HTMLDivElement | null>(null);
  const moreButtonRef = useRef<HTMLButtonElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const wasAdvancedOpenRef = useRef(false);
  const hasQuery = context.query.trim().length > 0;
  const hasEffectiveSearch = isMailSearchContextEffective(context);
  const includeSpamAllowed = context.filters.direction !== "outbound" && context.filters.triageState === "all";
  const filterEntries = mailSearchFilterEntries(context.filters).filter(
    (entry) => entry.key !== "includeSpam" || includeSpamAllowed,
  );
  const hasFilters = filterEntries.length > 0;
  const selectedMail = results.find((mail) => mail.id === selectedEmailId);
  const showList = selectedEmailId === null;
  const currentSignature = hasEffectiveSearch
    ? savedSearchSignature({
        query: context.query,
        keywordMode: context.keywordMode,
        filters: context.filters,
        sort: context.sort,
      })
    : null;
  const isCurrentSearchSaved = Boolean(
    currentSignature && savedSearches.some((item) => savedSearchSignature(item) === currentSignature),
  );
  const handleSaveCurrentSearch = useCallback(() => {
    if (!hasEffectiveSearch || !currentSignature) return;
    setSavedSearches((prev) => {
      if (prev.some((item) => savedSearchSignature(item) === currentSignature)) return prev;
      const next: MailSearchRecord[] = [
        {
          id: `saved-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          query: context.query.trim(),
          keywordMode: context.keywordMode,
          filters: sanitizeEffectiveMailSearchFilters(context.filters),
          sort: context.sort,
        },
        ...prev,
      ].slice(0, MAX_SAVED_SEARCHES);
      writeSavedSearches(next);
      return next;
    });
  }, [context.filters, context.keywordMode, context.query, context.sort, currentSignature, hasEffectiveSearch]);
  const handleRemoveSavedSearch = useCallback((id: string) => {
    setSavedSearches((prev) => {
      const next = prev.filter((item) => item.id !== id);
      writeSavedSearches(next);
      return next;
    });
  }, []);
  const hasAttachmentMatch = Boolean(
    selectedMail?.match_fields?.some((f) => f === "attachment_name" || f === "attachment_summary"),
  );
  const showAttachmentCard = Boolean(
    selectedMail && selectedTab !== "attachments" && onSelectMailById && (hasAttachmentMatch || Boolean(selectedMail.has_attachment)),
  );

  useEffect(() => {
    if (advancedOpen) setFilterDraft(sanitizeEffectiveMailSearchFilters(context.filters));
  }, [advancedOpen, context.filters]);

  useEffect(() => {
    const element = rootRef.current;
    if (!element || typeof ResizeObserver === "undefined") return undefined;
    const update = (width: number) => setCompactLayout(width <= 820);
    update(element.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (typeof width === "number") update(width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (advancedOpen) {
      wasAdvancedOpenRef.current = true;
      if (compactLayout) {
        filterPanelRef.current?.querySelector<HTMLElement>("input, select, button")?.focus();
      }
      return;
    }
    if (wasAdvancedOpenRef.current) {
      wasAdvancedOpenRef.current = false;
      filterButtonRef.current?.focus();
    }
  }, [advancedOpen, compactLayout]);

  useEffect(() => {
    if (!advancedOpen) return undefined;
    const closeFromEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setFilterDraft(sanitizeEffectiveMailSearchFilters(context.filters));
      setAdvancedOpen(false);
    };

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && (filterPanelRef.current?.contains(target) || filterButtonRef.current?.contains(target))) {
        return;
      }
      setFilterDraft(sanitizeEffectiveMailSearchFilters(context.filters));
      setAdvancedOpen(false);
    };

    const handleFocusOut = (event: FocusEvent) => {
      const nextTarget = event.relatedTarget as Node | null;
      if (nextTarget && (filterPanelRef.current?.contains(nextTarget) || filterButtonRef.current?.contains(nextTarget))) {
        return;
      }
      if (nextTarget && filterPanelRef.current && !filterPanelRef.current.contains(nextTarget)) {
        setFilterDraft(sanitizeEffectiveMailSearchFilters(context.filters));
        setAdvancedOpen(false);
      }
    };

    document.addEventListener("keydown", closeFromEscape);
    document.addEventListener("mousedown", handlePointerDown);
    const panelEl = filterPanelRef.current;
    if (panelEl) {
      panelEl.addEventListener("focusout", handleFocusOut);
    }
    return () => {
      document.removeEventListener("keydown", closeFromEscape);
      document.removeEventListener("mousedown", handlePointerDown);
      if (panelEl) {
        panelEl.removeEventListener("focusout", handleFocusOut);
      }
    };
  }, [advancedOpen, context.filters]);

  useEffect(() => {
    if (!moreOpen) return undefined;
    const closeFromDocument = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && moreButtonRef.current?.parentElement?.contains(target)) return;
      setMoreOpen(false);
    };
    const closeFromKeyboard = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setMoreOpen(false);
      moreButtonRef.current?.focus();
    };
    document.addEventListener("mousedown", closeFromDocument);
    document.addEventListener("keydown", closeFromKeyboard);
    return () => {
      document.removeEventListener("mousedown", closeFromDocument);
      document.removeEventListener("keydown", closeFromKeyboard);
    };
  }, [moreOpen]);

  // Runs after the menu is committed, so the requested item can actually take focus.
  useEffect(() => {
    if (!moreOpen || moreFocusRef.current === null) return;
    const which = moreFocusRef.current;
    moreFocusRef.current = null;
    const items = moreMenuItems();
    (which === "last" ? items[items.length - 1] : items[0])?.focus();
  }, [moreOpen]);

  const closeAdvancedFilters = () => {
    setFilterDraft(sanitizeEffectiveMailSearchFilters(context.filters));
    setAdvancedOpen(false);
  };

  const moreMenuItems = () => Array.from(
    moreMenuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])') || [],
  );

  const moreFocusRef = useRef<"first" | "last" | null>(null);

  const focusMoreMenuItem = (index: number) => {
    const items = moreMenuItems();
    if (items.length === 0) return;
    const target = items[(index + items.length) % items.length];
    target.focus();
  };

  /**
   * ARIA menu-button pattern: the trigger opens the menu and moves focus into it
   * (ArrowUp lands on the last item), arrows/Home/End move within the menu, and
 * Escape returns focus to the trigger.
 */
  const openMoreMenu = (focusLast = false) => {
    moreFocusRef.current = focusLast ? "last" : "first";
    setMoreOpen(true);
  };

  const closeMoreMenu = (restoreFocus = false) => {
    setMoreOpen(false);
    if (restoreFocus) moreButtonRef.current?.focus();
  };

  const handleMoreButtonKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      openMoreMenu(event.key === "ArrowUp");
    }
  };

  const handleMoreMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const items = moreMenuItems();
    const current = items.findIndex((item) => item === document.activeElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusMoreMenuItem(current + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusMoreMenuItem(current - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      focusMoreMenuItem(0);
    } else if (event.key === "End") {
      event.preventDefault();
      focusMoreMenuItem(items.length - 1);
    } else if (event.key === "Tab") {
      closeMoreMenu();
    }
  };

  const handleFilterPanelKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeAdvancedFilters();
      return;
    }
    if (!compactLayout || event.key !== "Tab") return;
    const focusable = Array.from(filterPanelRef.current?.querySelectorAll<HTMLElement>(
      'input:not([disabled]), select:not([disabled]), button:not([disabled]), [tabindex="0"]',
    ) || []);
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  useLayoutEffect(() => {
    pendingScrollRestoreRef.current = Math.max(0, context.scrollTop);
  }, [context.scrollTop, hasEffectiveSearch, selectedEmailId]);

  useLayoutEffect(() => {
    if (!hasEffectiveSearch || selectedEmailId !== null) return;
    // Returning from compose starts with cleared results. An empty/loading
    // container cannot hold its previous scroll offset, so retain the snapshot
    // until the requested rows arrive instead of consuming it on mount.
    if (results.length === 0 || !resultsScrollRef.current) {
      pendingScrollRestoreRef.current = Math.max(0, context.scrollTop);
      return;
    }
    const pending = pendingScrollRestoreRef.current;
    if (pending === null) return;
    resultsScrollRef.current.scrollTop = pending;
    pendingScrollRestoreRef.current = null;
    // A background refresh can change row count after the reader has scrolled.
    // Once restored, leave their current position alone until a new snapshot.
  }, [context.scrollTop, hasEffectiveSearch, selectedEmailId, results.length]);

  useLayoutEffect(() => {
    if (selectedEmailId !== null || restoreFocusEmailIdRef.current === null) return;
    const restoreId = restoreFocusEmailIdRef.current;
    restoreFocusEmailIdRef.current = null;
    const target = rootRef.current?.querySelector<HTMLElement>(`[data-mail-id="${restoreId}"]`)
      || rootRef.current?.querySelector<HTMLElement>(".mail-row__select")
      || rootRef.current?.querySelector<HTMLElement>(".search-view__title");
    if (target instanceof HTMLElement) target.focus();
  }, [selectedEmailId]);

  const handleDetailBack = () => {
    restoreFocusEmailIdRef.current = selectedEmailId;
    onBackToResults();
  };

  const updateDraft = (next: Partial<MailSearchFilters>) => {
    setFilterDraft((current) => normalizeMailSearchFilters({ ...current, ...next }));
  };

  const removeFilter = (key: keyof MailSearchFilters) => {
    const emptyValue = key === "includeSpam"
      ? false
      : key === "hasAttachment" || key === "level" || key === "readStatus" || key === "triageState" ? "all" : "";
    onFiltersApply(sanitizeEffectiveMailSearchFilters({
      ...context.filters,
      [key]: emptyValue,
      ...(key === "triageState" && context.filters.triageState !== "all" ? { includeSpam: false } : {}),
    }));
  };

  const staleResults = loading && results.length > 0;
  const showSkeleton = loading && results.length === 0;
  const effectivelyIncludesSpam = includeSpamAllowed && context.filters.includeSpam;
  const canSearchSpam = context.filters.triageState !== "spam" && !effectivelyIncludesSpam;
  const draftIncludeSpamDisabled = filterDraft.triageState !== "all" || filterDraft.direction === "outbound";
  const draftIncludeSpamReason = filterDraft.direction === "outbound"
    ? "发件范围不含垃圾邮件"
    : filterDraft.triageState !== "all"
      ? "仅处置状态为全部时可用"
      : null;
  const allDirectionFilters = sanitizeEffectiveMailSearchFilters({
    ...context.filters,
    direction: "all",
    ...(context.filters.triageState === "spam" ? { triageState: "all", includeSpam: false } : {}),
    ...(context.filters.direction === "outbound" ? { includeSpam: false } : {}),
  });
  const canBroadenToAllMail = context.filters.direction !== "all"
    && (context.filters.triageState !== "spam" || isMailSearchContextEffective({ ...context, filters: allDirectionFilters }));

  return (
    <section ref={rootRef} className="search-view" aria-label="全局邮件搜索" aria-busy={loading}>
      <header className="search-view__header">
        <PageHeaderPortal
          className="search-view__title-row"
          leading={
            <div>
              <div className="search-view__title-actions">
                {onExitSearch && (
                  <button type="button" className="btn btn-ghost btn-sm search-view__exit-btn" onClick={onExitSearch}>← {originLabel}</button>
                )}
                <h1 className="search-view__title ui-header-title" tabIndex={-1}>搜索结果</h1>
              </div>
              <p className="search-view__query">
                {hasQuery ? <span className="search-view__query-keyword">“{context.query}”</span> : "邮件搜索"}
              </p>
            </div>
          }
          trailing={
            <div className="search-view__result-actions">
            {hasEffectiveSearch && <span className="search-view__result-badge ui-header-pill" aria-live="polite">共 {total} 封</span>}
            {onResetSearch && (
              <div className="search-view__more-anchor">
                <button
                  ref={moreButtonRef}
                  type="button"
                  className="btn btn-secondary btn-sm"
                  aria-haspopup="menu"
                  aria-expanded={moreOpen}
                  onClick={() => setMoreOpen((open) => !open)}
                  onKeyDown={handleMoreButtonKeyDown}
                >
                  更多
                </button>
                {moreOpen && (
                  <div
                    ref={moreMenuRef}
                    className="search-view__more-menu"
                    role="menu"
                    aria-label="更多搜索操作"
                    onKeyDown={handleMoreMenuKeyDown}
                  >
                    <button
                      type="button"
                      role="menuitem"
                      className="search-view__more-item"
                      onClick={() => {
                        closeMoreMenu();
                        onResetSearch();
                      }}
                    >
                      重置搜索
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
          }
        />

        <div className="search-view__token-bar" role="region" aria-label="搜索条件栏" data-testid="search-token-bar">
          <div className="search-view__token-track">
            <span className="search-view__scope-token" data-testid="search-scope-token">
              范围：{scopeDescription(context.filters)}
            </span>
            {filterEntries.map((entry) => (
              <button
                type="button"
                className="search-view__filter-chip"
                key={entry.key}
                aria-label={`移除${entry.label}`}
                onClick={() => removeFilter(entry.key)}
              >
                {entry.label} <span aria-hidden="true">×</span>
              </button>
            ))}
            <div className="search-view__filter-anchor">
              <button
                ref={filterButtonRef}
                type="button"
                className="btn btn-secondary btn-xs search-view__add-filter-btn"
                aria-expanded={advancedOpen}
                aria-haspopup={compactLayout ? "dialog" : "true"}
                onClick={() => setAdvancedOpen((open) => !open)}
              >
                {hasFilters ? `筛选 (${filterEntries.length})` : "+ 添加筛选"}
              </button>
              {advancedOpen && (
                <>
                  {compactLayout && (
                    <button type="button" className="search-view__filter-backdrop" aria-label="关闭搜索筛选" onClick={closeAdvancedFilters} />
                  )}
                  <div
                    ref={filterPanelRef}
                    className="search-view__advanced-filters"
                    role={compactLayout ? "dialog" : "group"}
                    aria-modal={compactLayout ? true : undefined}
                    aria-label="搜索筛选"
                    onKeyDown={handleFilterPanelKeyDown}
                  >
                    <div className="search-view__filter-title" aria-hidden="true">搜索筛选</div>
                    <label>
                      <span>{FILTER_LABELS.hasAttachment}</span>
                      <select name="hasAttachment" value={filterDraft.hasAttachment} onChange={(event) => updateDraft({ hasAttachment: event.target.value as MailSearchFilters["hasAttachment"] })}>
                        <option value="all">全部</option>
                        <option value="true">有附件</option>
                        <option value="false">无附件</option>
                      </select>
                    </label>
                    <label>
                      <span>{FILTER_LABELS.level}</span>
                      <select name="level" value={filterDraft.level} onChange={(event) => updateDraft({ level: event.target.value as MailSearchFilters["level"] })}>
                        <option value="all">全部级别</option>
                        <option value="P0">紧急</option>
                        <option value="P1">重要</option>
                        <option value="P2">常规</option>
                      </select>
                    </label>
                    <label>
                      <span>{FILTER_LABELS.readStatus}</span>
                      <select name="readStatus" value={filterDraft.readStatus} onChange={(event) => updateDraft({ readStatus: event.target.value as MailSearchFilters["readStatus"] })}>
                        <option value="all">全部</option>
                        <option value="unread">未读</option>
                        <option value="read">已读</option>
                      </select>
                    </label>
                    <label>
                      <span>{FILTER_LABELS.triageState}</span>
                      <select
                        name="triageState"
                        value={filterDraft.triageState}
                        onChange={(event) => {
                          const nextTriage = event.target.value as MailSearchFilters["triageState"];
                          if (nextTriage === "spam") {
                            updateDraft({ direction: "inbound", triageState: nextTriage, includeSpam: false });
                          } else if (nextTriage !== "all") {
                            updateDraft({ triageState: nextTriage, includeSpam: false });
                          } else {
                            updateDraft({ triageState: nextTriage });
                          }
                        }}
                      >
                        <option value="all">全部</option>
                        <option value="open">待处理</option>
                        <option value="handled">已处理</option>
                        <option value="snoozed">已暂缓</option>
                        <option value="spam" disabled={filterDraft.direction === "outbound"}>垃圾邮件</option>
                      </select>
                    </label>
                    <label
                      className={`search-view__filter-checkbox${draftIncludeSpamDisabled ? " search-view__filter-checkbox--disabled" : ""}`}
                      title={draftIncludeSpamReason ?? undefined}
                    >
                      <input
                        name="includeSpam"
                        type="checkbox"
                        disabled={draftIncludeSpamDisabled}
                        checked={!draftIncludeSpamDisabled && filterDraft.includeSpam}
                        aria-describedby={draftIncludeSpamReason ? "search-include-spam-hint" : undefined}
                        onChange={(event) => updateDraft({ includeSpam: event.target.checked })}
                      />
                      <span>在结果中包含垃圾邮件</span>
                    </label>
                    {draftIncludeSpamReason && (
                      <span id="search-include-spam-hint" className="search-view__filter-hint">
                        {draftIncludeSpamReason}
                      </span>
                    )}
                    <label>
                      <span>{FILTER_LABELS.sender}</span>
                      <input name="sender" type="text" autoComplete="off" spellCheck={false} value={filterDraft.sender} onChange={(event) => updateDraft({ sender: event.target.value })} />
                    </label>
                    <label>
                      <span>{FILTER_LABELS.recipient}</span>
                      <input name="recipient" type="text" autoComplete="off" spellCheck={false} value={filterDraft.recipient} onChange={(event) => updateDraft({ recipient: event.target.value })} />
                    </label>
                    <label>
                      <span>{FILTER_LABELS.cc}</span>
                      <input name="cc" type="text" autoComplete="off" spellCheck={false} value={filterDraft.cc} onChange={(event) => updateDraft({ cc: event.target.value })} />
                    </label>
                    <label>
                      <span>{FILTER_LABELS.since}</span>
                      <span className="search-view__date-field" data-empty={filterDraft.since ? "false" : "true"}>
                        <input name="since" type="date" autoComplete="off" value={filterDraft.since} onChange={(event) => updateDraft({ since: event.target.value })} />
                      </span>
                    </label>
                    <label>
                      <span>{FILTER_LABELS.until}</span>
                      <span className="search-view__date-field" data-empty={filterDraft.until ? "false" : "true"}>
                        <input name="until" type="date" autoComplete="off" value={filterDraft.until} onChange={(event) => updateDraft({ until: event.target.value })} />
                      </span>
                    </label>
                    <div className="search-view__filter-actions">
                      <button type="button" className="btn btn-secondary btn-sm" onClick={closeAdvancedFilters}>取消</button>
                      <button type="button" className="btn btn-primary btn-sm" onClick={() => {
                        onFiltersApply(sanitizeEffectiveMailSearchFilters(filterDraft));
                        setAdvancedOpen(false);
                      }}>应用筛选</button>
                    </div>
                  </div>
                </>
              )}
            </div>
            {hasFilters && (
              <>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  title="清除筛选条件，保留关键词和邮件范围"
                  aria-describedby="search-clear-filters-hint"
                  onClick={onClearFilters}
                >
                  清除条件
                </button>
                <span id="search-clear-filters-hint" className="sr-only">清除筛选条件，保留关键词和邮件范围</span>
              </>
            )}
          </div>
          <div className="search-view__token-trailing">
            {hasEffectiveSearch && (
              <button
                type="button"
                className="btn btn-secondary btn-xs search-view__save-btn"
                data-testid="search-save-preset-btn"
                disabled={isCurrentSearchSaved}
                onClick={handleSaveCurrentSearch}
              >
                {isCurrentSearchSaved ? "已存常用" : "存为常用"}
              </button>
            )}
            <label className="search-view__sort">
              <span className="sr-only">搜索结果排序</span>
              <select value={context.sort} onChange={(event) => onSortChange(event.target.value as MailSearchSort)}>
                <option value="relevance" disabled={!hasQuery}>相关度</option>
                <option value="latest">最新</option>
              </select>
            </label>
          </div>
        </div>

        {savedSearches.length > 0 && hasEffectiveSearch && (
          <div className="search-view__saved-bar" aria-label="常用搜索">
            <span className="search-view__saved-label">常用：</span>
            {savedSearches.map((record) => (
              <span className="search-view__saved-chip" key={record.id}>
                <button
                  type="button"
                  className="search-view__saved-apply"
                  onClick={() => onUseRecentSearch(record)}
                >
                  {formatSavedSearchLabel(record)}
                </button>
                <button
                  type="button"
                  className="search-view__saved-remove"
                  aria-label={`移除常用搜索 ${formatSavedSearchLabel(record)}`}
                  onClick={() => handleRemoveSavedSearch(record.id)}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}

        {staleResults && (
          <div className="search-view__notice search-view__notice--warning" role="status">
            正在更新，以下为上次结果。分页和状态修改暂不可用。
          </div>
        )}
        {showSkeleton && (
          <div className="search-view__skeleton" role="status" aria-label="正在加载搜索结果">
            {Array.from({ length: 6 }, (_, index) => <span className="search-view__skeleton-row" key={index} aria-hidden="true" />)}
          </div>
        )}
        {error && (
          <div className="search-view__notice search-view__notice--error" role="alert">
            <span>{error}{requestId ? `（请求 ${requestId}）` : ""}</span>
            <button type="button" className="btn btn-secondary btn-sm" onClick={onRetry}>重试</button>
          </div>
        )}
      </header>

      <div className="search-view__body archetype-split" data-detail-open={showList ? "false" : "true"}>
        <div className={`search-view__list-pane${showList ? "" : " search-view__list-pane--hidden"}`}>
          {!hasEffectiveSearch ? (
            <div className="search-view__empty" role="status">
              <strong>输入关键词，或添加筛选条件</strong>
              <span>可搜索主题、发件人、正文、附件名称和摘要；范围本身不会加载全部邮件，全部邮件默认不含垃圾邮件。</span>
              {savedSearches.length > 0 && (
                <div className="search-view__recent" aria-label="常用搜索">
                  <span>常用搜索</span>
                  {savedSearches.map((record) => (
                    <span className="search-view__saved-chip" key={record.id}>
                      <button
                        type="button"
                        className="search-view__saved-apply"
                        onClick={() => onUseRecentSearch(record)}
                      >
                        {formatSavedSearchLabel(record)}
                      </button>
                      <button
                        type="button"
                        className="search-view__saved-remove"
                        aria-label={`移除常用搜索 ${formatSavedSearchLabel(record)}`}
                        onClick={() => handleRemoveSavedSearch(record.id)}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}
              {recentQueries.length > 0 && (
                <div className="search-view__recent" aria-label="最近搜索">
                  <span>最近搜索</span>
                  {recentQueries.map((record) => (
                    <button type="button" className="btn btn-secondary btn-sm" key={record.id} onClick={() => onUseRecentSearch(record)}>
                      {record.query.trim() || scopeLabel(record.filters.direction)}
                    </button>
                  ))}
                  {onClearRecentQueries && recentQueries.length > 0 && (
                    <button type="button" className="btn btn-ghost btn-sm" onClick={onClearRecentQueries}>清除历史</button>
                  )}
                </div>
              )}
            </div>
          ) : !loading && !error && results.length === 0 ? (
            <div className="search-view__empty" role="status">
              <strong>没有找到匹配邮件</strong>
              <span>未找到{hasQuery ? <>“{context.query}”</> : "当前条件"}的结果，尝试移除条件或扩大范围。</span>
              {(hasFilters || canBroadenToAllMail || canSearchSpam) && (
                <div className="search-view__empty-actions">
                  {hasFilters && <button type="button" className="btn btn-secondary btn-sm" onClick={onClearFilters}>清除条件</button>}
                  {canBroadenToAllMail && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => onFiltersApply(allDirectionFilters)}
                    >
                      改搜全部邮件
                    </button>
                  )}
                  {canSearchSpam && (
                    <button
                      type="button"
                      data-testid="search-include-spam-btn"
                      className="btn btn-secondary btn-sm"
                      onClick={() => onFiltersApply(buildIncludeSpamRescueFilters(context))}
                    >
                      在垃圾邮件中继续搜索
                    </button>
                  )}
                </div>
              )}
            </div>
          ) : (() => {
            const canBulkSelect = context.filters.direction !== "outbound" && !loading && !error && results.some((item) => item.direction !== "outbound");
            return (
            <>
              <div className="search-view__result-count">
                <span>第 {context.page} / {Math.max(1, pageCount)} 页</span>
                {onToggleBulkSelect && canBulkSelect && (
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
              {canBulkSelect ? selectionBar : null}
              <div ref={resultsScrollRef} className="search-view__results-scroll" onScroll={(event) => onScrollTopChange?.(event.currentTarget.scrollTop)}>
                <MailList
                  folder="all"
                  ariaLabel="全局邮件搜索结果"
                  mails={results}
                  selectedId={selectedEmailId ?? undefined}
                  selectedIds={canBulkSelect ? selectedIds : undefined}
                  batchModeActive={canBulkSelect && (bulkSelectOpen || Boolean(selectedIds && selectedIds.size > 0))}
                  onSelect={onSelect}
                  onToggleSelect={canBulkSelect ? onToggleSelect : undefined}
                  onToggleRead={loading ? undefined : onReadRequest}
                  onToggleTriage={loading ? undefined : onTriageRequest}
                  onOpenAttachmentMatch={(mail) => onSelectMailById?.(mail.id, "attachments")}
                />
              </div>
              {canBulkSelect ? batchBar : null}
              <MailboxPagination
                className="search-view__pagination"
                page={context.page}
                pageCount={Math.max(1, pageCount)}
                total={total}
                limit={context.pageSize}
                loading={loading}
                unit="封"
                onPageChange={onPageChange}
              />
            </>
            );
          })()}
        </div>

        <div className={`search-view__detail-pane${showList ? " search-view__detail-pane--empty" : ""}`}>
          {selectedEmailId !== null ? (
            <>
              <MailDetail
                key={`search-mail-${selectedEmailId}`}
                id={selectedEmailId}
                version={detailVersion}
                initialTab={selectedTab}
                backLabel={detailBackLabel}
                onBack={handleDetailBack}
                onSelectMailById={onSelectMailById}
                onTriageChange={onTriageChange}
                onClassificationChange={onClassificationChange}
                onReadChange={onReadChange}
                onOpenHumanCompose={onOpenHumanCompose}
                onOpenActions={onOpenActions}
                readState={selectedMail?.is_read}
                highlightQuery={context.query}
              />
              {showAttachmentCard && selectedMail && (
                <div className="search-view__attachment-card" data-testid="search-matched-attachments-card">
                  <div className="search-view__attachment-card-copy">
                    <UiIcon name="paperclip" size={14} />
                    <span>
                      {selectedMail.match_excerpt?.attachment_name
                        ? `命中附件：${selectedMail.match_excerpt.attachment_name}`
                        : hasAttachmentMatch
                          ? "命中附件内容"
                          : "此邮件包含附件"}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-xs btn-secondary"
                    onClick={() => onSelectMailById?.(selectedMail.id, "attachments")}
                  >
                    查看附件 →
                  </button>
                </div>
              )}
            </>
          ) : (
            <div className="search-view__detail-placeholder">选择邮件查看详情。</div>
          )}
        </div>
      </div>
    </section>
  );
}
