import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PageHeaderPortal } from "./ui";
import type { ActionItem, FocusCard, FocusSection, TodayWorkSummary, WaitingCandidate } from "../types";
import { createWorkspaceApi } from "../workspace/api";
import { upsertWaitingSituation } from "../workspace/track-progress";
import { TodayWorkList } from "./TodayWorkList";
import { LinkedActionsDialog, pendingActionsForEmail } from "./LinkedActionsDialog";
import { TodayWorkDetail } from "./TodayWorkDetail";
import type { MailDraftsTargetFilter } from "./TodayAttentionStrip";
import { TodayDailyReportDrawer } from "./TodayDailyReportDrawer";
import { TodayPlanDrawer } from "./TodayPlanDrawer";
import { formatDefaultWaitingOn, TrackProgressForm, type TrackProgressPayload } from "./TrackProgressForm";
import { MailDetail } from "./MailDetail";
import { ThreadDetail } from "./ThreadDetail";
import type { HumanComposeLaunch } from "./ComposeMailView";
import { useTodayFeeds, type TodayActiveTab } from "./useTodayFeeds";
import {
  computeNextMorningIso,
  formatFocusDate,
  formatFocusHeaderDate,
  getCstTodayDateStr,
  orderSectionItems,
} from "./today-presentation";
import { UiIcon } from "./ui/SvgIcon";

interface TodayPanelProps {
  version?: number;
  todayReportRequested?: boolean;
  onTodayReportOpened?: () => void;
  onLatestReportDate?: (date: string | null) => void;
  onSelectMailById?: (id: number) => void;
  onSelectThread?: (anchorEmailId: number) => void;
  onOpenHumanCompose?: (launch: HumanComposeLaunch) => void;
  onOpenStatus?: () => void;
  onOpenActions?: (sourceEmailId?: number) => void;
  onNavigateMailDrafts?: (target?: MailDraftsTargetFilter) => void;
  onSync?: (type: "fetch" | "fetchSent") => void;
  onEmailReadChange?: (emailId: number, isRead: boolean) => void;
  onEmailReadChanges?: (changes: Array<{ emailId: number; isRead: boolean }>) => void;
  syncRunning?: boolean;
  initialViewState?: TodayViewState;
  onViewStateChange?: (state: TodayViewState) => void;
}

const sectionCopy: Record<FocusSection, [string, string]> = {
  today: ["今天要做", "逾期、今日截止、跟进与今日计划"],
  review: ["待你回应与新进展", "关联邮件更新与等待判断的直接来信"],
  upcoming: ["近期临期（未来 3 天）", "即将到期的事项与待办，可提前安排进今天"],
  waiting: ["等待他人回执", "等待对方反馈或确认的事项"],
  tracking: ["持续跟踪", "无截止日的待办、远期安排与已暂缓工作"],
};

type Reading = { id: number; mode: "mail" | "thread" } | null;
type FilterCategory = "all" | "urgent" | "unreplied" | "action" | "mail" | "situation";

export type TodayViewState = {
  tracking: boolean;
  activeTab?: TodayActiveTab;
  selectedKey: string | null;
  reading: Reading;
  filterCategory: FilterCategory;
  listScrollTop: number;
  detailScrollTop: number;
  loadedCounts: Record<"today" | "review" | "tracking", number> & Partial<Record<"upcoming" | "waiting", number>>;
};

type Notice = {
  text: string;
  undo?: () => Promise<void>;
  relatedPendingCount?: number;
  relatedEmailId?: number;
} | null;

const SPLIT_PINNED_STORAGE_KEY = "zymail_today_split_pinned";
const ACTIVE_TAB_STORAGE_KEY = "zymail_today_active_tab";
const FILTER_CATEGORY_STORAGE_KEY = "zymail_today_filter_category";
const DONE_RECORDS_STORAGE_PREFIX = "zymail_today_done_records_";

function readInitialActiveTab(initialView?: TodayViewState): TodayActiveTab {
  if (initialView?.activeTab) return initialView.activeTab;
  if (initialView?.tracking) return "tracking";
  try {
    if (typeof window !== "undefined" && window.location?.search) {
      const param = new URLSearchParams(window.location.search).get("today");
      if (param === "waiting" || param === "tracking" || param === "today") {
        return param;
      }
    }
  } catch {
    // Ignore URL errors.
  }
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const stored = window.localStorage.getItem(ACTIVE_TAB_STORAGE_KEY);
      if (stored === "waiting" || stored === "tracking" || stored === "today") {
        return stored;
      }
    }
  } catch {
    // Ignore storage errors.
  }
  return "today";
}

function writeActiveTabPersistence(tab: TodayActiveTab): void {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(ACTIVE_TAB_STORAGE_KEY, tab);
    }
  } catch {
    // Ignore storage errors.
  }
  try {
    if (typeof window !== "undefined" && window.location && window.history?.replaceState) {
      const params = new URLSearchParams(window.location.search || "");
      if (tab === "waiting" || tab === "tracking") {
        params.set("today", tab);
      } else {
        params.delete("today");
      }
      const query = params.toString();
      const pathname = window.location.pathname || "/";
      const nextUrl = query ? `${pathname}?${query}` : pathname;
      if (nextUrl !== `${pathname}${window.location.search || ""}`) {
        window.history.replaceState(null, "", nextUrl);
      }
    }
  } catch {
    // Ignore history API errors.
  }
}

function readInitialFilterCategory(initialView?: TodayViewState): FilterCategory {
  if (initialView?.filterCategory) return initialView.filterCategory;
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const stored = window.localStorage.getItem(FILTER_CATEGORY_STORAGE_KEY);
      if (
        stored === "all" ||
        stored === "urgent" ||
        stored === "unreplied" ||
        stored === "action" ||
        stored === "mail" ||
        stored === "situation"
      ) {
        return stored;
      }
    }
  } catch {
    // Ignore storage errors.
  }
  return "all";
}

function writeFilterCategoryStorage(category: FilterCategory): void {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(FILTER_CATEGORY_STORAGE_KEY, category);
    }
  } catch {
    // Ignore storage errors.
  }
}

type StoredDoneRecord = {
  key: string;
  title: string;
  type: "action" | "mail";
  time: string;
};

function readDoneRecordsStorage(): StoredDoneRecord[] {
  try {
    if (typeof sessionStorage === "undefined") return [];
    const raw = sessionStorage.getItem(`${DONE_RECORDS_STORAGE_PREFIX}${getCstTodayDateStr()}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is StoredDoneRecord =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof item.key === "string" &&
        typeof item.title === "string" &&
        (item.type === "action" || item.type === "mail") &&
        typeof item.time === "string",
    );
  } catch {
    return [];
  }
}

function writeDoneRecordsStorage(records: StoredDoneRecord[]): void {
  try {
    if (typeof sessionStorage === "undefined") return;
    const serializable: StoredDoneRecord[] = records.map(({ key, title, type, time }) => ({ key, title, type, time }));
    sessionStorage.setItem(`${DONE_RECORDS_STORAGE_PREFIX}${getCstTodayDateStr()}`, JSON.stringify(serializable));
  } catch {
    /* ignore storage errors */
  }
}

function readBoolStorage(key: string): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeBoolStorage(key: string, value: boolean): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(key, value ? "1" : "0");
    }
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

export function TodayPanel({
  version = 0,
  todayReportRequested = false,
  onTodayReportOpened,
  onLatestReportDate,
  onSelectMailById,
  onSelectThread,
  onOpenHumanCompose,
  onOpenStatus,
  onOpenActions,
  onNavigateMailDrafts,
  onEmailReadChange,
  onEmailReadChanges,
  initialViewState,
  onViewStateChange,
}: TodayPanelProps) {
  const initialView = useRef(initialViewState).current;
  const [restoringView, setRestoringView] = useState(Boolean(initialView));
  const [activeTab, setActiveTab] = useState<TodayActiveTab>(() => readInitialActiveTab(initialView));
  const activeTabInitializedRef = useRef(false);
  useEffect(() => {
    if (!activeTabInitializedRef.current) {
      activeTabInitializedRef.current = true;
      if (activeTab === "today") return;
    }
    writeActiveTabPersistence(activeTab);
  }, [activeTab]);
  const [planDrawerOpen, setPlanDrawerOpen] = useState(false);
  const { states, load, refresh, patchMailReadStates } = useTodayFeeds(version, activeTab, planDrawerOpen);
  const handleLocalReadChanges = useCallback(
    (changes: Array<{ emailId: number; isRead: boolean }>) => {
      if (changes.length === 0) return;
      patchMailReadStates(changes);
      if (onEmailReadChanges) {
        onEmailReadChanges(changes);
      } else {
        for (const { emailId, isRead } of changes) {
          onEmailReadChange?.(emailId, isRead);
        }
      }
    },
    [onEmailReadChange, onEmailReadChanges, patchMailReadStates],
  );
  const handleLocalReadChange = useCallback(
    (emailId: number, isRead: boolean) => {
      handleLocalReadChanges([{ emailId, isRead }]);
    },
    [handleLocalReadChanges],
  );
  const [selectedKey, setSelectedKey] = useState<string | null>(initialView?.selectedKey ?? null);
  const [snoozeOpenCardKey, setSnoozeOpenCardKey] = useState<string | null>(null);
  const [reading, setReading] = useState<Reading>(initialView?.reading ?? null);
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [situations, setSituations] = useState<Array<{ situation_id: string; title: string }>>([]);

  type DoneRecord = {
    key: string;
    title: string;
    type: "action" | "mail";
    time: string;
    undo?: () => Promise<void>;
  };
  const [doneRecords, setDoneRecords] = useState<DoneRecord[]>(() => readDoneRecordsStorage());
  useEffect(() => {
    writeDoneRecordsStorage(doneRecords);
  }, [doneRecords]);
  const [workSummary, setWorkSummary] = useState<TodayWorkSummary | null>(null);
  const [waitingCandidates, setWaitingCandidates] = useState<WaitingCandidate[]>([]);
  const [candidateFormEmailId, setCandidateFormEmailId] = useState<number | null>(null);
  const [reportPreviewOpen, setReportPreviewOpen] = useState(false);
  const [reportPreviewRunId, setReportPreviewRunId] = useState<string | null>(null);
  const api = useRef(createWorkspaceApi()).current;

  const loadWorkSummary = useCallback(async () => {
    const response = await fetch("/api/today/work-summary", { credentials: "same-origin" });
    if (!response.ok) throw new Error("无法读取工作总量");
    const summary: TodayWorkSummary = await response.json();
    setWorkSummary(summary);
    const report = summary.latest_report;
    onLatestReportDate?.(report && (report.has_structured_report || (report.file_root && report.file_path))
      ? (report.report_date || report.date || null) : null);
  }, [onLatestReportDate]);

  const loadWaitingCandidates = useCallback(
    async (signal?: AbortSignal) => {
      const result = await api.waitingCandidates(20, signal);
      if (!signal?.aborted && Array.isArray(result?.items)) {
        setWaitingCandidates(result.items);
      }
    },
    [api],
  );

  useEffect(() => {
    void loadWorkSummary().catch(() => {});
  }, [loadWorkSummary, version]);

  useEffect(() => {
    if (activeTab !== "waiting") return;
    const controller = new AbortController();
    void loadWaitingCandidates(controller.signal).catch(() => {
      /* Waiting candidates panel is optional. */
    });
    return () => controller.abort();
  }, [activeTab, loadWaitingCandidates, version]);

  useEffect(() => {
    if (!notice || notice.relatedPendingCount !== undefined) return undefined;
    const timeoutMs = notice.undo ? 8000 : 5000;
    const timer = setTimeout(() => setNotice(null), timeoutMs);
    return () => clearTimeout(timer);
  }, [notice]);

  const openReportPreview = useCallback((runId: string | null) => {
    setReportPreviewRunId(runId);
    setReportPreviewOpen(true);
  }, []);

  useEffect(() => {
    if (todayReportRequested) {
      setActiveTab("today");
      openReportPreview(null);
      onTodayReportOpened?.();
    }
  }, [todayReportRequested, openReportPreview, onTodayReportOpened]);

  const [pendingMailDecision, setPendingMailDecision] = useState<{ id: number; actions: ActionItem[] } | null>(null);
  const [showDoneList, setShowDoneList] = useState(false);
  const [pinnedSplit, setPinnedSplit] = useState<boolean>(() => readBoolStorage(SPLIT_PINNED_STORAGE_KEY));
  const [filterCategory, setFilterCategory] = useState<FilterCategory>(() => readInitialFilterCategory(initialView));
  const filterCategoryInitializedRef = useRef(false);
  useEffect(() => {
    if (!filterCategoryInitializedRef.current) {
      filterCategoryInitializedRef.current = true;
      return;
    }
    writeFilterCategoryStorage(filterCategory);
  }, [filterCategory]);
  const [upcomingExpanded, setUpcomingExpanded] = useState(false);
  const overviewRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLElement>(null);
  const progressPopoverRef = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLButtonElement | null>(null);
  const splitDismissedRef = useRef(false);

  useEffect(() => {
    if (!showDoneList) return undefined;
    const handleOutside = (event: MouseEvent) => {
      if (progressPopoverRef.current && !progressPopoverRef.current.contains(event.target as Node)) {
        setShowDoneList(false);
      }
    };
    const handleEsc = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setShowDoneList(false);
      }
    };
    document.addEventListener("mousedown", handleOutside);
    window.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      window.removeEventListener("keydown", handleEsc);
    };
  }, [showDoneList]);
  const scrollPositions = useRef({
    list: initialView?.listScrollTop ?? 0,
    detail: initialView?.detailScrollTop ?? 0,
  });
  const viewStateListener = useRef(onViewStateChange);
  viewStateListener.current = onViewStateChange;

  const visibleSections: FocusSection[] = useMemo(
    () =>
      activeTab === "today"
        ? ["today", "review", "upcoming"]
        : activeTab === "waiting"
          ? ["waiting"]
          : ["tracking"],
    [activeTab],
  );

  const allCards = useMemo(
    () => Object.values(states).flatMap((s) => s.feed?.items || []),
    [states],
  );
  const selected = allCards.find((c) => c.key === selectedKey) || null;
  useEffect(() => {
    if (!selectedKey || !listRef.current) return;
    const rows = listRef.current.querySelectorAll<HTMLElement>("[data-card-key]");
    for (const row of rows) {
      if (row.getAttribute("data-card-key") === selectedKey) {
        row.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        break;
      }
    }
  }, [selectedKey, filterCategory, activeTab]);
  const hasDetail = Boolean(selected || reading);
  const latest =
    states.today.feed?.as_of ||
    states.review.feed?.as_of ||
    states.waiting.feed?.as_of ||
    states.tracking.feed?.as_of;
  const loading = Object.values(states).some((s) => s.loading);
  const feedsReady = useMemo(
    () => visibleSections.every((sec) => Boolean(states[sec].feed)),
    [states, visibleSections],
  );

  const latestViewState = useRef<TodayViewState | null>(null);
  latestViewState.current = {
    tracking: activeTab === "tracking",
    activeTab,
    selectedKey,
    reading,
    filterCategory,
    listScrollTop: scrollPositions.current.list,
    detailScrollTop: scrollPositions.current.detail,
    loadedCounts: {
      today: states.today.feed?.items.length ?? 0,
      upcoming: states.upcoming.feed?.items.length ?? 0,
      review: states.review.feed?.items.length ?? 0,
      waiting: states.waiting.feed?.items.length ?? 0,
      tracking: states.tracking.feed?.items.length ?? 0,
    },
  };

  const publishViewState = useCallback(() => {
    if (!latestViewState.current || !viewStateListener.current) return;
    const snapshot = {
      ...latestViewState.current,
      listScrollTop: scrollPositions.current.list,
      detailScrollTop: scrollPositions.current.detail,
    };
    try {
      void Promise.resolve(viewStateListener.current(snapshot)).catch(() => undefined);
    } catch {
      // A navigation snapshot must not block reading or replying to the mail.
    }
  }, []);

  useEffect(() => {
    if (!restoringView) publishViewState();
  }, [activeTab, filterCategory, publishViewState, reading, restoringView, selectedKey, states]);

  useEffect(() => {
    if (!restoringView || !initialView || loading) return;
    if (visibleSections.some((section) => states[section].error)) {
      scrollPositions.current = { list: 0, detail: 0 };
      setRestoringView(false);
      return;
    }
    if (!feedsReady) return;
    const pendingSection = visibleSections.find((section) => {
      const feed = states[section].feed;
      const targetCount = initialView.loadedCounts?.[section as keyof typeof initialView.loadedCounts] ?? 0;
      return feed && !states[section].error && feed.next_offset !== null && feed.items.length < targetCount;
    });
    if (pendingSection) {
      void load(pendingSection, true);
      return;
    }
    if (listRef.current) listRef.current.scrollTop = initialView.listScrollTop;
    const workDetailBody = detailRef.current?.querySelector<HTMLElement>(".today-work-detail__body");
    if (detailRef.current) detailRef.current.scrollTop = initialView.detailScrollTop;
    if (workDetailBody) workDetailBody.scrollTop = initialView.detailScrollTop;
    setRestoringView(false);
  }, [feedsReady, initialView, load, loading, restoringView, states, visibleSections]);

  const openHumanCompose = onOpenHumanCompose
    ? (launch: HumanComposeLaunch) => {
        publishViewState();
        onOpenHumanCompose(launch);
      }
    : undefined;

  const getFilteredItems = useCallback(
    (items: FocusCard[]) => {
      let result = items;
      if (filterCategory === "urgent") {
        result = result.filter(
          (c) =>
            c.reasons.includes("overdue") ||
            c.situation?.priority === "P0" ||
            c.actions.some((a) => a.priority === "high"),
        );
      } else if (filterCategory === "unreplied") {
        result = result.filter(
          (c) =>
            (c.mail && c.mail.reply_status !== "replied") ||
            c.reasons.includes("new_mail") ||
            c.reasons.includes("direct_mail") ||
            c.reasons.includes("today_p1"),
        );
      } else if (filterCategory === "action") {
        result = result.filter((c) => c.actions.length > 0);
      } else if (filterCategory === "mail") {
        result = result.filter(
          (c) =>
            Boolean(c.mail) ||
            c.reasons.includes("new_mail") ||
            c.reasons.includes("direct_mail") ||
            c.reasons.includes("today_p1"),
        );
      } else if (filterCategory === "situation") {
        result = result.filter((c) => Boolean(c.situation));
      }
      return result;
    },
    [filterCategory],
  );

  const orderedVisibleSectionItems = useCallback(
    (section: FocusSection) =>
      orderSectionItems(section, getFilteredItems(states[section]?.feed?.items || [])),
    [getFilteredItems, states],
  );

  const visibleCards = useMemo(
    () => visibleSections.flatMap((section) => orderedVisibleSectionItems(section)),
    [orderedVisibleSectionItems, visibleSections],
  );

  // Keep split-pane detail synchronized when filterCategory excludes the currently selected card
  useEffect(() => {
    if (!feedsReady || restoringView || loading || !selectedKey || reading) return;
    if (visibleCards.some((c) => c.key === selectedKey)) return;
    setSelectedKey(visibleCards[0]?.key ?? null);
  }, [feedsReady, restoringView, loading, selectedKey, reading, visibleCards]);

  const filterScopeSections: FocusSection[] = useMemo(
    () => (activeTab === "today" ? ["today", "review"] : visibleSections),
    [activeTab, visibleSections],
  );

  const baseCategoryItems = useMemo(
    () => filterScopeSections.flatMap((section) => states[section]?.feed?.items || []),
    [filterScopeSections, states],
  );

  const categoryCounts = useMemo(() => ({
    all: baseCategoryItems.length,
    urgent: baseCategoryItems.filter(
      (c) =>
        c.reasons.includes("overdue") ||
        c.situation?.priority === "P0" ||
        c.actions.some((a) => a.priority === "high"),
    ).length,
    action: baseCategoryItems.filter((c) => c.actions.length > 0).length,
    unreplied: baseCategoryItems.filter(
      (c) =>
        (c.mail && c.mail.reply_status !== "replied") ||
        c.reasons.includes("new_mail") ||
        c.reasons.includes("direct_mail") ||
        c.reasons.includes("today_p1"),
    ).length,
  }), [baseCategoryItems]);

  const close = useCallback(() => {
    splitDismissedRef.current = true;
    setSelectedKey(null);
    setReading(null);
    setSnoozeOpenCardKey(null);
    if (returnFocus.current?.isConnected) returnFocus.current.focus({ preventScroll: true });
    else overviewRef.current?.focus({ preventScroll: true });
  }, []);

  const select = useCallback((card: FocusCard) => {
    splitDismissedRef.current = false;
    returnFocus.current =
      document.activeElement instanceof HTMLButtonElement ? document.activeElement : null;
    setReading(null);
    setSnoozeOpenCardKey(null);
    setSelectedKey(card.key);
  }, []);

  const selectedQueuePosition = useMemo(() => {
    if (!selected) return null;
    const idx = visibleCards.findIndex((c) => c.key === selected.key);
    return idx >= 0 ? { index: idx, total: visibleCards.length } : null;
  }, [selected, visibleCards]);

  const handleSelectPrevCard = useCallback(() => {
    if (!selectedQueuePosition || selectedQueuePosition.index <= 0) return;
    const prevCard = visibleCards[selectedQueuePosition.index - 1];
    if (prevCard) select(prevCard);
  }, [selectedQueuePosition, visibleCards, select]);

  const handleSelectNextCard = useCallback(() => {
    if (!selectedQueuePosition || selectedQueuePosition.index >= visibleCards.length - 1) return;
    const nextCard = visibleCards[selectedQueuePosition.index + 1];
    if (nextCard) select(nextCard);
  }, [selectedQueuePosition, visibleCards, select]);

  const canAdvanceOnActionMutation = useCallback(
    (card: FocusCard | undefined, kind: "complete" | "snooze" | "skip" | "unplan") => {
      if (!card) return false;
      if (kind === "unplan") {
        return (
          card.key.startsWith("action:") &&
          card.section === "today" &&
          !card.reasons.some(
            (reason) =>
              reason === "overdue" ||
              reason === "due_today" ||
              reason === "follow_up" ||
              reason === "reminder",
          )
        );
      }
      if (card.key.startsWith("action:")) return true;
      const pendingCount = card.actions.filter((action) => action.status === "pending").length;
      return (
        pendingCount <= 1 &&
        !card.mail &&
        !card.situation?.waiting_on &&
        !card.situation?.next_follow_up_at
      );
    },
    [],
  );

  const run = async (operation: () => Promise<Notice>, advanceFromKey?: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setNotice(null);
    let nextCandidateKey: string | null = null;
    if (advanceFromKey) {
      const idx = visibleCards.findIndex((c) => c.key === advanceFromKey);
      if (idx !== -1) {
        nextCandidateKey = visibleCards[idx + 1]?.key ?? visibleCards[idx - 1]?.key ?? null;
      }
    }
    try {
      setNotice(await operation());
      await refresh();
      await loadWorkSummary().catch(() => setWorkSummary(null));
      if (advanceFromKey && selectedKey === advanceFromKey) {
        setSelectedKey(nextCandidateKey);
        setReading(null);
      }
    } catch (error) {
      setNotice({
        text:
          error instanceof Error
            ? error.message
            : (error as { message?: string })?.message || "操作未完成，请重试",
      });
      throw error;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const completeAction = async (id: number, version: number, advanceFromKey?: string) => {
    const card = allCards.find((c) => c.actions.some((a) => a.id === id));
    const title = card?.actions.find((a) => a.id === id)?.description || card?.title || "待办项";
    return run(async () => {
      const result = await api.completeActionItem(id, { version });
      const nextVersion = result.actionItem?.version;
      const undoFn =
        typeof nextVersion === "number"
          ? async () => {
              await api.patchActionItem(id, {
                version: nextVersion,
                status: "pending",
              });
              setDoneRecords((prev) => prev.filter((r) => r.key !== `action:${id}`));
            }
          : undefined;

      setDoneRecords((prev) => [
        {
          key: `action:${id}`,
          title,
          type: "action",
          time: new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" }).format(new Date()),
          undo: undoFn,
        },
        ...prev.filter((r) => r.key !== `action:${id}`),
      ]);

      return {
        text: result.warning || "待办已完成",
        ...(undoFn ? { undo: undoFn } : {}),
      };
    }, advanceFromKey);
  };

  const patchAction = async (
    id: number,
    version: number,
    change: Omit<Parameters<typeof api.patchActionItem>[1], "version">,
    text: string,
    advanceFromKey?: string,
  ) =>
    run(async () => {
      await api.patchActionItem(id, { ...change, version });
      return { text };
    }, advanceFromKey);

  const triage = async (
    id: number,
    state: "handled" | "snoozed",
    days = 1,
    selectedActions?: { id: number; version: number }[],
    untilIso?: string,
    advanceFromKey?: string,
    fallbackMeta?: { subject?: string | null; triage_version?: number },
  ) => {
    const mail = allCards.find((c) => c.mail?.id === id)?.mail;
    if (!mail && !fallbackMeta) throw new Error("邮件已变化，请刷新后重试");
    const mailTitle = mail?.subject || fallbackMeta?.subject || "邮件";
    const expectedTriageVersion = mail ? (mail.triage_version ?? 0) : (fallbackMeta?.triage_version ?? 0);
    return run(async () => {
      const resolvedUntil = untilIso || computeNextMorningIso(days);
      const mutate = async (
        nextState: "open" | "handled" | "snoozed",
        expectedVersion: number,
      ) => {
        const res = await fetch(`/api/emails/${id}/triage`, {
          method: "PATCH",
          credentials: "same-origin",
          headers: { "content-type": "application/json", "x-zymail-ui": "1" },
          body: JSON.stringify({
            state: nextState,
            version: expectedVersion,
            ...(nextState === "handled" && selectedActions !== undefined ? { complete_actions: selectedActions } : {}),
            ...(nextState === "snoozed" ? { snoozed_until: resolvedUntil } : {}),
          }),
        });
        const result = await res.json();
        if (!res.ok) throw new Error(result.message || "邮件处置失败");
        return result;
      };
      const result = await mutate(state, expectedTriageVersion);
      const nextVersion = result.triage?.version;
      const undoFn =
        typeof nextVersion === "number"
          ? async () => {
              await mutate("open", nextVersion);
              setDoneRecords((prev) => prev.filter((r) => r.key !== `mail:${id}`));
            }
          : undefined;

      if (state === "handled") {
        setDoneRecords((prev) => [
          {
            key: `mail:${id}`,
            title: mailTitle,
            type: "mail",
            time: new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" }).format(new Date()),
            undo: selectedActions?.length ? undefined : undoFn,
          },
          ...prev.filter((r) => r.key !== `mail:${id}`),
        ]);
      }

      return {
        text:
          state === "handled"
            ? selectedActions?.length
              ? `邮件已处理，${selectedActions.length} 项所选待办已完成（关联飞书仅更新本地）`
              : Number.isSafeInteger(result.related_pending_count) && result.related_pending_count > 0
                ? `邮件已处理；还有 ${result.related_pending_count} 项关联待办未完成`
                : "邮件已标记为已处理"
            : "已推迟提醒",
        ...(state === "handled" && Number.isSafeInteger(result.related_pending_count) && result.related_pending_count > 0
          ? { relatedPendingCount: result.related_pending_count, relatedEmailId: id }
          : {}),
        ...(undoFn && !selectedActions?.length ? { undo: undoFn } : {}),
      };
    }, advanceFromKey);
  };

  const reviewLinkedActions = async (id: number) => {
    try {
      const actions = await pendingActionsForEmail(id);
      if (actions.length) setPendingMailDecision({ id, actions });
      else await triage(id, "handled");
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : "无法核对关联待办，邮件尚未处理" });
    }
  };

  const handleReplyCard = useCallback(
    (card: FocusCard) => {
      if (card.mail) {
        if (openHumanCompose) {
          openHumanCompose({ mode: "reply", sourceEmailId: card.mail.id, replyScope: "sender" });
          return;
        }
        onSelectMailById?.(card.mail.id);
        return;
      }
      if (card.email_ids.length === 1) {
        const eid = card.email_ids[0];
        if (openHumanCompose) {
          openHumanCompose({ mode: "reply", sourceEmailId: eid, replyScope: "sender" });
          return;
        }
        onSelectMailById?.(eid);
        return;
      }
      select(card);
    },
    [onSelectMailById, openHumanCompose, select],
  );

  const handleSnoozeCard = useCallback(
    async (card: FocusCard, untilIso: string, label: string) => {
      if (card.mail) {
        await triage(card.mail.id, "snoozed", 1, undefined, untilIso, card.key);
        return;
      }
      const action = card.actions[0];
      if (action) {
        const advanceKey =
          selectedKey === card.key && canAdvanceOnActionMutation(card, "snooze")
            ? card.key
            : undefined;
        await patchAction(action.id, action.version, { snoozed_until: untilIso }, label, advanceKey);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allCards, selectedKey, canAdvanceOnActionMutation],
  );

  const handleTrackProgress = async (payload: TrackProgressPayload) => {
    await run(async () => {
      const existingCard = !payload.existingSituation
        ? allCards.find((card) => {
            if (!card.situation) return false;
            const threadMatch = payload.thread_ids.some((tid) => card.thread_ids.includes(tid));
            const emailMatch = payload.email_ids.some((eid) => card.email_ids.includes(eid));
            return threadMatch || emailMatch;
          })
        : null;
      const matchedFromCard = existingCard?.situation
        ? {
            situation_id: existingCard.situation.situation_id,
            version: existingCard.situation.version,
            reviewed_inbound_id: existingCard.situation.reviewed_inbound_id,
            latest_inbound_id: existingCard.situation.latest_inbound_id,
            email_ids: existingCard.email_ids,
            thread_ids: existingCard.thread_ids,
          }
        : payload.existingSituation && selected?.situation?.situation_id === payload.existingSituation.situation_id
          ? {
              situation_id: selected.situation.situation_id,
              version: selected.situation.version,
              reviewed_inbound_id: selected.situation.reviewed_inbound_id,
              latest_inbound_id: selected.situation.latest_inbound_id,
              email_ids: selected.email_ids,
              thread_ids: selected.thread_ids,
            }
          : null;

      const outcome = await upsertWaitingSituation(api, payload, {
        reason: "Tracked from Today workbench",
        matchedSituation: matchedFromCard,
      });

      setWaitingCandidates((prev) =>
        prev.filter(
          (item) =>
            !payload.email_ids.includes(item.email_id) &&
            !payload.thread_ids.includes(item.thread_id),
        ),
      );
      setCandidateFormEmailId(null);
      return {
        text: outcome.hasThreadBinding
          ? outcome.mode === "updated"
            ? "已更新「等待中」跟进状态，对方新回信或到跟进日将自动提醒"
            : "已加入「等待中」，对方回信或到跟进日将自动提醒"
          : "已加入「等待中」，将在跟进日自动提醒",
      };
    });
  };

  const showMail = (id: number) => setReading({ id, mode: "mail" });
  const showThread = (id: number) => setReading({ id, mode: "thread" });

  const triggerNoticeUndo = useCallback(async () => {
    if (!notice?.undo || busyRef.current) return;
    const undoFn = notice.undo;
    await run(async () => {
      await undoFn();
      return { text: "已撤销，事项已恢复到列表" };
    }).catch(() => {
      /* The operation error is already visible. */
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notice]);

  // Unified keyboard workflow for Today
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (pendingMailDecision || planDrawerOpen || reportPreviewOpen || showDoneList) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z") {
        if (!isEditableTarget(e.target) && notice?.undo) {
          e.preventDefault();
          triggerNoticeUndo();
        }
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableTarget(e.target)) return;

      if (e.key === "z" && notice?.undo) {
        e.preventDefault();
        triggerNoticeUndo();
        return;
      }
      if (e.key === "j" || e.key === "ArrowDown") {
        if (visibleCards.length === 0) return;
        e.preventDefault();
        const currentIdx = visibleCards.findIndex((c) => c.key === selectedKey);
        const nextIdx = currentIdx < visibleCards.length - 1 ? currentIdx + 1 : 0;
        if (visibleCards[nextIdx]) select(visibleCards[nextIdx]);
        return;
      }
      if (e.key === "k" || e.key === "ArrowUp") {
        if (visibleCards.length === 0) return;
        e.preventDefault();
        const currentIdx = visibleCards.findIndex((c) => c.key === selectedKey);
        const prevIdx = currentIdx > 0 ? currentIdx - 1 : visibleCards.length - 1;
        if (visibleCards[prevIdx]) select(visibleCards[prevIdx]);
        return;
      }
      if (e.key === "Enter" && selected && !reading) {
        if (e.target instanceof HTMLElement && e.target.closest("button, a, summary")) return;
        e.preventDefault();
        if (selected.mail) showMail(selected.mail.id);
        return;
      }
      if ((e.key === "e" || e.key === "c") && selected) {
        e.preventDefault();
        if (selected.actions.length === 1 && selected.actions[0].status === "pending") {
          const advanceKey = canAdvanceOnActionMutation(selected, "complete") ? selected.key : undefined;
          void completeAction(selected.actions[0].id, selected.actions[0].version, advanceKey);
        } else if (selected.mail) {
          void triage(selected.mail.id, "handled", 1, undefined, undefined, selected.key);
        }
        return;
      }
      if (e.key === "h" && selected && (selected.mail || selected.actions.length === 1)) {
        e.preventDefault();
        setSnoozeOpenCardKey((prev) => (prev === selected.key ? null : selected.key));
        return;
      }
      if (e.key === "r" && selected) {
        e.preventDefault();
        handleReplyCard(selected);
        return;
      }
      if (e.key === " " && selected) {
        if (e.target instanceof HTMLElement && e.target.closest("button, a, summary, [role='menuitem']")) return;
        e.preventDefault();
        if (reading) setReading(null);
        else if (selected.mail) showMail(selected.mail.id);
        else select(selected);
        return;
      }
      if (e.key === "t" && selected && selected.actions.length === 1 && selected.actions[0].status === "pending") {
        e.preventDefault();
        const a = selected.actions[0];
        const todayStr = getCstTodayDateStr();
        if (a.planned_for && a.planned_for <= todayStr) {
          const advanceKey = canAdvanceOnActionMutation(selected, "unplan") ? selected.key : undefined;
          void patchAction(a.id, a.version, { planned_for: null }, "已移出今天", advanceKey);
        } else {
          void patchAction(a.id, a.version, { planned_for: todayStr, snoozed_until: null }, "已安排今天");
        }
        return;
      }
      if (e.key === "Escape") {
        if (e.defaultPrevented) return;
        if (snoozeOpenCardKey) setSnoozeOpenCardKey(null);
        else if (reading) setReading(null);
        else close();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleCards, selectedKey, reading, selected, pendingMailDecision, planDrawerOpen, reportPreviewOpen, showDoneList, snoozeOpenCardKey, notice, triggerNoticeUndo, handleReplyCard, select, close, canAdvanceOnActionMutation]);

  useEffect(() => {
    if (!selectedKey || !listRef.current) return;
    const rows = listRef.current.querySelectorAll<HTMLElement>("[data-card-key]");
    const targetRow = Array.from(rows).find((el) => el.dataset.cardKey === selectedKey);
    targetRow?.scrollIntoView?.({ block: "nearest" });
  }, [selectedKey]);

  useEffect(() => {
    if (!pinnedSplit || splitDismissedRef.current) return;
    if (selectedKey || restoringView || loading || !feedsReady) return;
    if (visibleCards.length > 0) {
      setSelectedKey(visibleCards[0].key);
    }
  }, [feedsReady, loading, pinnedSplit, restoringView, selectedKey, visibleCards]);

  useEffect(() => {
    if (activeTab === "waiting" && filterCategory === "unreplied") {
      setFilterCategory("all");
    }
  }, [activeTab, filterCategory]);

  useEffect(() => {
    if (
      selectedKey &&
      !selected &&
      !loading &&
      feedsReady &&
      !restoringView &&
      !visibleSections.some((section) => states[section].error)
    ) {
      setSelectedKey(null);
      setReading(null);
      overviewRef.current?.focus({ preventScroll: true });
    }
  }, [feedsReady, loading, restoringView, selected, selectedKey, states, visibleSections]);

  useEffect(() => {
    if (hasDetail) detailRef.current?.focus({ preventScroll: true });
  }, [hasDetail, selectedKey]);

  useEffect(() => {
    const inspector = detailRef.current;
    if (!inspector) return undefined;
    const handleScroll = (event: Event) => {
      if (restoringView) return;
      const target = event.target;
      if (target instanceof HTMLElement && target.classList.contains("today-work-detail__body")) {
        scrollPositions.current.detail = target.scrollTop;
        publishViewState();
      }
    };
    inspector.addEventListener("scroll", handleScroll, true);
    return () => inspector.removeEventListener("scroll", handleScroll, true);
  }, [hasDetail, selectedKey, reading, restoringView, publishViewState]);

  useEffect(() => {
    if (!selectedKey) return;
    const controller = new AbortController();
    api
      .situations({ page_size: 100 }, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted)
          setSituations(
            result.data
              .filter((s) => !["completed", "ignored"].includes(s.status))
              .map((s) => ({ situation_id: s.situation_id, title: s.title })),
          );
      })
      .catch(() => {
        /* Association is optional; existing links remain usable. */
      });
    return () => controller.abort();
  }, [api, selectedKey]);

  const doneCount = doneRecords.length;
  const completedToday =
    (workSummary?.completed_actions_today ?? 0) + (workSummary?.handled_mails_today ?? 0);
  const totalTodayTarget =
    completedToday +
    (states.today.feed?.counts.today.work_count ?? 0) +
    (states.review.feed?.counts.review.work_count ?? 0);
  const progressPct =
    totalTodayTarget > 0 ? Math.min(100, Math.round((completedToday / totalTodayTarget) * 100)) : 0;

  const waitingCount =
    states.today.feed?.counts.waiting?.work_count ??
    states.waiting.feed?.total ??
    0;
  const trackingCount =
    states.today.feed?.counts.tracking.work_count ??
    states.tracking.feed?.total ??
    0;
  const upcomingCount =
    states.upcoming.feed?.total ??
    states.today.feed?.counts.upcoming?.work_count ??
    0;
  const rawVisibleTotal = filterScopeSections.reduce(
    (sum, sec) => sum + (states[sec]?.feed?.items.length ?? 0),
    0,
  );
  const showFilterToolbar = rawVisibleTotal > 0 || filterCategory !== "all";
  const filterChipDefs = useMemo(
    () =>
      (
        [
          { id: "all", full: "全部", short: "全部", hint: "当前聚焦队列（今天要做 + 待你回应，不含折叠的未来 3 天临期）" },
          { id: "urgent", full: "紧急/逾期", short: "紧急", hint: "已逾期、P0 重要或高优先级事项（可能与「待办」「待我回复」重叠）" },
          { id: "action", full: "待办", short: "待办", hint: "包含待处理行动项的卡片（可能与「紧急」「待我回复」重叠）" },
          { id: "unreplied", full: "待我回复", short: "待回复", hint: "尚未回复的来信或关联邮件更新（可能与「紧急」「待办」重叠）" },
        ] as const
      ).filter((cat) => activeTab !== "waiting" || cat.id !== "unreplied"),
    [activeTab],
  );
  const bothTodayAndReviewEmpty =
    activeTab === "today" &&
    !states.today.error &&
    !states.review.error &&
    Boolean(states.today.feed) &&
    Boolean(states.review.feed) &&
    (states.today.feed?.total ?? 0) === 0 &&
    (states.review.feed?.total ?? 0) === 0 &&
    filterCategory === "all";
  const canOpenProgressPopover = doneCount > 0 || Boolean(workSummary);
  const showInspectorPane = hasDetail || pinnedSplit;

  const togglePinnedSplit = () => {
    const next = !pinnedSplit;
    setPinnedSplit(next);
    writeBoolStorage(SPLIT_PINNED_STORAGE_KEY, next);
    splitDismissedRef.current = false;
    if (next && !selectedKey && visibleCards.length > 0) {
      setSelectedKey(visibleCards[0].key);
    } else if (!next) {
      setSelectedKey(null);
      setReading(null);
    }
  };

  const leadingControls = (
    <>
      <h1 className="ui-header-title">
            {activeTab === "today"
              ? "今日"
              : activeTab === "waiting"
                ? "等待中"
                : "持续跟踪"}
          </h1>
          {latest && (() => {
            const fullDate = formatFocusHeaderDate(latest);
            const [datePart, weekdayPart] = fullDate.split(/\s+/, 2);
            return (
              <span className="today-date-text ui-header-pill" title={fullDate}>
                <span className="today-date-text__day">{datePart}</span>
                {weekdayPart && <span className="today-date-text__weekday"> {weekdayPart}</span>}
              </span>
            );
          })()}
          <span className="today-command-sep" aria-hidden="true" />
          <div
            className="today-segmented"
            role="tablist"
            aria-label="视图切换"
            onKeyDown={(event) => {
              if (event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
              if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
              event.preventDefault();
              const order: ("today" | "waiting" | "tracking")[] = ["today", "waiting", "tracking"];
              const idx = Math.max(0, order.indexOf(activeTab));
              const next =
                event.key === "Home"
                  ? 0
                  : event.key === "End"
                    ? order.length - 1
                    : (idx + (event.key === "ArrowRight" ? 1 : -1) + order.length) % order.length;
              const nextTab = order[next];
              setActiveTab(nextTab);
              close();
              splitDismissedRef.current = false;
              const btns = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
              btns[next]?.focus();
              btns[next]?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "today"}
              tabIndex={activeTab === "today" ? 0 : -1}
              className={`today-segmented-btn${activeTab === "today" ? " today-segmented-btn--active" : ""}`}
              onClick={() => {
                setActiveTab("today");
                close();
                splitDismissedRef.current = false;
              }}
            >
              聚焦
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "waiting"}
              tabIndex={activeTab === "waiting" ? 0 : -1}
              className={`today-segmented-btn${activeTab === "waiting" ? " today-segmented-btn--active" : ""}`}
              onClick={() => {
                setActiveTab("waiting");
                close();
                splitDismissedRef.current = false;
              }}
            >
              等待中{waitingCount > 0 ? ` (${waitingCount})` : ""}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "tracking"}
              tabIndex={activeTab === "tracking" ? 0 : -1}
              className={`today-segmented-btn${activeTab === "tracking" ? " today-segmented-btn--active" : ""}`}
              onClick={() => {
                setActiveTab("tracking");
                close();
                splitDismissedRef.current = false;
              }}
            >
              持续跟踪{trackingCount > 0 ? ` (${trackingCount})` : ""}
            </button>
          </div>
    </>
  );

  const metaControls = (
    <>
      {activeTab === "today" && (() => {
        const report = workSummary?.latest_report;
        const cstToday = getCstTodayDateStr();
        const reportDate = report?.report_date || report?.date || null;
        const isTodayReport = Boolean(reportDate && reportDate === cstToday);

        if (!report || !isTodayReport) {
          return (
            <div className="today-cockpit__briefing">
              <button
                type="button"
                className="today-report-pill today-report-pill--clickable today-report-pill--stale"
                onClick={() => openReportPreview(null)}
                title="查看晨间日报和定时设置"
              >
                <UiIcon name="calendar" size={12} />
                <span className="today-report-pill__label">{report ? "今日暂未生成晨报" : "晨间日报"}</span>
              </button>
            </div>
          );
        }

        const isStructured = Boolean(report.has_structured_report);
        const isUnread = isStructured && !report.reviewed_at;
        const unhandledCount = report.unhandled_priority_count ?? 0;
        const isCleared = isStructured && !isUnread && unhandledCount === 0;
        const pillLabel = !isStructured
          ? `${report.title} 已就绪`
          : isUnread
            ? `${report.title} · ${unhandledCount > 0 ? `${unhandledCount} 条重点` : "未阅"}`
            : isCleared
              ? `${report.title} · 已清零`
              : `${report.title} · 余 ${unhandledCount} 项`;
        const pillClass = [
          "today-report-pill",
          "today-report-pill--clickable",
          isUnread ? "today-report-pill--unread" : "",
          isCleared ? "today-report-pill--done" : "",
        ].filter(Boolean).join(" ");

        return (
          <div className="today-cockpit__briefing">
            <button
              type="button"
              className={pillClass}
              onClick={() => openReportPreview(report.run_id ?? null)}
              title={isStructured ? "点击打开晨报工作台联动处置" : "点击查看最新日报全文"}
            >
              {isUnread && <span className="today-report-pill__dot" aria-hidden="true" />}
              <UiIcon name={isCleared ? "check-circle" : "sparkles"} size={12} />
              <span className="today-report-pill__label">{pillLabel}</span>
            </button>
          </div>
        );
      })()}
      {activeTab === "today" && (
        <div className="today-cockpit__progress today-inline-progress-wrap" ref={progressPopoverRef}>
          <button
            type="button"
            className={`today-progress-summary${canOpenProgressPopover ? " today-progress-summary--interactive" : ""}`}
            onClick={() => {
              if (canOpenProgressPopover) setShowDoneList((prev) => !prev);
            }}
            title={
              canOpenProgressPopover
                ? "点击查看今日完成分解与撤销记录。左侧为今日聚焦完成度（不含折叠的未来 3 天临期），右侧为全局未完成待办总数。"
                : "今日完成量来自本地持久状态"
            }
            aria-expanded={canOpenProgressPopover ? showDoneList : undefined}
          >
            {workSummary && (
              <span className="today-mini-progress-track" aria-hidden="true">
                <span className="today-mini-progress-fill" style={{ width: `${progressPct}%` }} />
              </span>
            )}
            <span className="today-capsule-text today-capsule-text--full">
              {workSummary
                ? `今日已完成 ${completedToday}/${Math.max(completedToday, totalTodayTarget)} · 全部未完成待办 ${workSummary.pending_actions_total}`
                : "工作总量暂不可用"}
            </span>
            <span className="today-capsule-text today-capsule-text--compact" aria-hidden="true">
              {workSummary
                ? `${completedToday}/${Math.max(completedToday, totalTodayTarget)} · 待办 ${workSummary.pending_actions_total}`
                : "—"}
            </span>
            {canOpenProgressPopover && (
              <span className="today-progress-summary__chevron" aria-hidden="true">
                {showDoneList ? "▴" : "▾"}
              </span>
            )}
          </button>

          {showDoneList && canOpenProgressPopover && (
            <div className="today-done-popover" role="dialog" aria-label="今日已闭环事项">
              <div className="today-done-popover-header">
                <span>
                  今日进展{doneCount > 0 ? ` · 本次操作 (${doneCount})` : ""}
                </span>
                <button
                  type="button"
                  className="today-done-popover-close"
                  onClick={() => setShowDoneList(false)}
                  aria-label="关闭已办面板"
                >
                  ×
                </button>
              </div>
              {workSummary && (
                <div className="today-done-popover-stats">
                  <span>已完成待办 {workSummary.completed_actions_today}</span>
                  <span>·</span>
                  <span>已处理邮件 {workSummary.handled_mails_today}</span>
                  <span>·</span>
                  <span>未完成待办 {workSummary.pending_actions_total}</span>
                </div>
              )}
              <div className="today-progress-track" aria-hidden="true">
                <div className="today-progress-fill" style={{ width: `${progressPct}%` }} />
              </div>
              {doneRecords.length > 0 ? (
                <ul className="today-done-items">
                  {doneRecords.map((r) => (
                    <li key={r.key} className="today-done-item">
                      <span className="today-done-icon" aria-hidden="true">✓</span>
                      <span className="today-done-title">{r.title}</span>
                      <span className="today-done-time">{r.time}</span>
                      {r.undo && (
                        <button
                          type="button"
                          className="today-text-button"
                          disabled={busy}
                          onClick={() =>
                            void run(async () => {
                              await r.undo?.();
                              return { text: "已撤销，事项已恢复" };
                            })
                          }
                        >
                          撤销
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="today-muted">本次页面停留暂无新增本地操作记录。</p>
              )}
            </div>
          )}
        </div>
      )}
      {activeTab === "today" && workSummary && ((workSummary.awaiting_drafts_count ?? 0) > 0 || (workSummary.unverified_deliveries_count ?? 0) > 0 || (workSummary.failed_jobs_count ?? 0) > 0) && (
        <div className="today-cockpit__alerts" role="region" aria-label="待办提醒">
          {(workSummary.failed_jobs_count ?? 0) > 0 && (
            <button
              type="button"
              className="today-attention-chip today-attention-chip--danger"
              onClick={onOpenStatus}
              disabled={!onOpenStatus}
            >
              <UiIcon name="alert-triangle" size={12} />
              <span>同步任务异常 {workSummary.failed_jobs_count} 次</span>
            </button>
          )}
          {(workSummary.awaiting_drafts_count ?? 0) > 0 && (
            <button
              type="button"
              className="today-attention-chip today-attention-chip--warning"
              onClick={() => onNavigateMailDrafts?.("awaiting")}
              disabled={!onNavigateMailDrafts}
            >
              <UiIcon name="file-text" size={12} />
              <span>待审批草稿 {workSummary.awaiting_drafts_count} 封</span>
              {onNavigateMailDrafts && <span className="today-attention-chip__cta">去放行 →</span>}
            </button>
          )}
          {(workSummary.unverified_deliveries_count ?? 0) > 0 && (
            <button
              type="button"
              className="today-attention-chip today-attention-chip--warning"
              onClick={() => onNavigateMailDrafts?.(workSummary.unverified_target || "personal")}
              disabled={!onNavigateMailDrafts}
            >
              <UiIcon name="clock" size={12} />
              <span>投递待核验/失败 {workSummary.unverified_deliveries_count} 封</span>
              {onNavigateMailDrafts && <span className="today-attention-chip__cta">核验</span>}
            </button>
          )}
        </div>
      )}
    </>
  );

  const trailingControls = (
    <>
      <button
            type="button"
            className={`btn btn-sm today-split-toggle${pinnedSplit ? " btn-primary" : " btn-ghost"}`}
            aria-pressed={pinnedSplit}
            aria-label="切换分栏视图"
            title="切换宽屏常驻双栏视图"
            onClick={togglePinnedSplit}
          >
            <svg className="today-split-toggle__icon" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
              <rect x="1.5" y="2.5" width="13" height="11" rx="1.8" />
              <line x1="6.5" y1="2.5" x2="6.5" y2="13.5" />
            </svg>
            <span className="today-split-toggle__label">分栏</span>
          </button>
          <button
            type="button"
            className="btn btn-sm btn-ghost today-plan-btn"
            aria-label="规划今天"
            title="规划今天"
            onClick={() => setPlanDrawerOpen(true)}
          >
            <UiIcon name="calendar" size={13} className="today-plan-btn__icon" />
            <span className="today-plan-btn__label">规划今天</span>
          </button>
          <button
            type="button"
            className="btn btn-icon btn-ghost today-refresh-btn"
            disabled={loading}
            aria-label={loading ? "更新中" : "刷新"}
            title="刷新今日工作视图（拉取新邮件请使用顶部同步收件）"
            onClick={() => {
              void Promise.all([
                refresh(),
                loadWorkSummary().catch(() => {}),
                activeTab === "waiting" ? loadWaitingCandidates().catch(() => {}) : Promise.resolve(),
              ]);
            }}
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              width="15"
              height="15"
              className={loading ? "today-spin" : undefined}
              aria-hidden="true"
            >
              <path d="M21 12a9 9 0 1 1-2.64-6.36" />
              <polyline points="21 3 21 9 15 9" />
            </svg>
            <span className="sr-only">{loading ? "更新中…" : "刷新"}</span>
          </button>
    </>
  );

  return (
    <div className={`today-page${showInspectorPane ? " today-page--detail" : ""}`}>
      <PageHeaderPortal
        className="today-command-bar today-page-header"
        leading={<div className="today-topbar-leading today-command-left today-page-title ui-header-leading">{leadingControls}</div>}
        trailing={<div className="today-topbar-trailing today-command-right today-header-actions">{trailingControls}</div>}
      />

      {/* Session warning is already surfaced in the global topbar ("Coremail 待重登") when needs_action;
          draft/job chips are merged into .today-cockpit to keep top chrome within 2 rows. */}

      <div className="today-workspace-body">
      <section
        className="today-overview"
        ref={overviewRef}
        tabIndex={-1}
        aria-label="今日工作列表"
      >
        {activeTab === "today" && (
          <div className="today-overview__header">
            <div className="today-cockpit" role="region" aria-label="今日工作概览">
              {metaControls}
            </div>
          </div>
        )}
        {activeTab !== "today" && showFilterToolbar && (
          <div className="today-overview__header">
            <div
              className="today-filter-strip today-filter-toolbar"
              role="toolbar"
              aria-label="分类筛选"
            >
              <div
                className="today-filter-chips"
                role="radiogroup"
                aria-label="分类筛选"
                onKeyDown={(event) => {
                  if (event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
                  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
                  if (filterChipDefs.length === 0) return;
                  event.preventDefault();
                  const radios = Array.from(
                    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
                  );
                  const current = filterChipDefs.findIndex((cat) => cat.id === filterCategory);
                  const delta = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
                  const next =
                    event.key === "Home"
                      ? 0
                      : event.key === "End"
                        ? filterChipDefs.length - 1
                        : (Math.max(0, current) + delta + filterChipDefs.length) % filterChipDefs.length;
                  const target = filterChipDefs[next];
                  if (!target) return;
                  setFilterCategory(target.id);
                  radios[next]?.focus();
                  radios[next]?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
                }}
              >
                {filterChipDefs.map((cat) => {
                  const count = categoryCounts[cat.id];
                  const isActive = filterCategory === cat.id;
                  return (
                    <button
                      key={cat.id}
                      type="button"
                      role="radio"
                      aria-checked={isActive}
                      tabIndex={isActive ? 0 : -1}
                      aria-label={`${cat.full} (${count})`}
                      title={cat.hint}
                      className={`today-filter-chip${isActive ? " today-filter-chip--active active" : ""}${count === 0 && !isActive ? " today-filter-chip--empty" : ""}`}
                      onClick={() => setFilterCategory(cat.id)}
                    >
                      <span className="today-filter-chip__label">
                        <span className="today-chip-text-full">{cat.full}</span>
                        <span className="today-chip-text-short">{cat.short}</span>
                      </span>
                      <span
                        className={`today-filter-chip__count${count === 0 ? " today-filter-chip__count--zero" : ""}`}
                      >
                        {count}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        <div
          className="today-list-scroll"
          ref={listRef}
          onScroll={(event) => {
            if (restoringView) return;
            scrollPositions.current.list = event.currentTarget.scrollTop;
            publishViewState();
          }}
        >
        <div className="today-overview-inner">

          <div className="today-sections">
            {filterCategory !== "all" && visibleCards.length === 0 && categoryCounts.all > 0 ? (
              <>
                {activeTab === "today" && showFilterToolbar && (
                  <div className="today-inline-filters" role="toolbar" aria-label="分类筛选">
                    <div
                      className="today-filter-chips today-filter-chips--inline today-filter-strip"
                      role="radiogroup"
                      aria-label="分类筛选"
                      onKeyDown={(event) => {
                        if (event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
                        if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
                        if (filterChipDefs.length === 0) return;
                        event.preventDefault();
                        const radios = Array.from(
                          event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
                        );
                        const current = filterChipDefs.findIndex((cat) => cat.id === filterCategory);
                        const delta = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
                        const next =
                          event.key === "Home"
                            ? 0
                            : event.key === "End"
                              ? filterChipDefs.length - 1
                              : (Math.max(0, current) + delta + filterChipDefs.length) % filterChipDefs.length;
                        const target = filterChipDefs[next];
                        if (!target) return;
                        setFilterCategory(target.id);
                        radios[next]?.focus();
                        radios[next]?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
                      }}
                    >
                      {filterChipDefs.map((cat) => {
                        const count = categoryCounts[cat.id];
                        const isActive = filterCategory === cat.id;
                        return (
                          <button
                            key={cat.id}
                            type="button"
                            role="radio"
                            aria-checked={isActive}
                            tabIndex={isActive ? 0 : -1}
                            aria-label={`${cat.full} (${count})`}
                            title={cat.hint}
                            className={`today-filter-chip${isActive ? " today-filter-chip--active active" : ""}${count === 0 && !isActive ? " today-filter-chip--empty" : ""}`}
                            onClick={() => setFilterCategory(cat.id)}
                          >
                            <span className="today-filter-chip__label">
                              <span className="today-chip-text-full">{cat.full}</span>
                              <span className="today-chip-text-short">{cat.short}</span>
                            </span>
                            <span className={`today-filter-chip__count${count === 0 ? " today-filter-chip__count--zero" : ""}`}>
                              {count}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
                <div className="today-filter-empty" role="status">
                  <p>当前筛选分类下暂无事项，共有 {categoryCounts.all} 项位于全部视图。</p>
                  <button
                    type="button"
                    className="btn btn-sm btn-secondary"
                    onClick={() => setFilterCategory("all")}
                  >
                    查看全部 ({categoryCounts.all})
                  </button>
                </div>
              </>
            ) : visibleSections.map((section) => {
              const state = states[section];
              const filteredItems = orderedVisibleSectionItems(section);

              if (section === "upcoming" && (state.feed?.total ?? 0) === 0 && !state.error) {
                return null;
              }
              if (section === "review" && bothTodayAndReviewEmpty) {
                return null;
              }

              const isTodaySection = section === "today";
              const isTodayEmpty = (state.feed?.total ?? 0) === 0;
              const reviewPending = states.review.feed?.total ?? 0;
              const allTodayCleared = isTodayEmpty && reviewPending === 0;
              const todayClearedWithReviewPending =
                isTodaySection &&
                isTodayEmpty &&
                reviewPending > 0 &&
                completedToday > 0;
              const showZeroInbox =
                isTodaySection && allTodayCleared && completedToday > 0;
              const showMergedIdleEmpty =
                isTodaySection && bothTodayAndReviewEmpty && completedToday === 0;
              const showCompactEmptyToday =
                isTodaySection && isTodayEmpty && reviewPending > 0 && completedToday === 0;
              const hideTodayListEmptyState =
                isTodaySection && (showZeroInbox || todayClearedWithReviewPending || showMergedIdleEmpty || showCompactEmptyToday);

              return (
                <section
                  className="today-section"
                  key={section}
                  aria-labelledby={`today-section-${section}`}
                >
                  {(todayClearedWithReviewPending || showZeroInbox || showMergedIdleEmpty || showCompactEmptyToday) ? (
                    <>
                      <h2 id={`today-section-${section}`} className="sr-only">
                        {sectionCopy[section][0]}
                      </h2>
                      {isTodaySection && activeTab === "today" && showFilterToolbar && (
                        <div className="today-inline-filters" role="toolbar" aria-label="分类筛选">
                          <div
                            className="today-filter-chips today-filter-chips--inline"
                            role="radiogroup"
                            aria-label="分类筛选"
                            onKeyDown={(event) => {
                              if (event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
                              if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
                              if (filterChipDefs.length === 0) return;
                              event.preventDefault();
                              const radios = Array.from(
                                event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
                              );
                              const current = filterChipDefs.findIndex((cat) => cat.id === filterCategory);
                              const delta = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
                              const next =
                                event.key === "Home"
                                  ? 0
                                  : event.key === "End"
                                    ? filterChipDefs.length - 1
                                    : (Math.max(0, current) + delta + filterChipDefs.length) % filterChipDefs.length;
                              const target = filterChipDefs[next];
                              if (!target) return;
                              setFilterCategory(target.id);
                              radios[next]?.focus();
                              radios[next]?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
                            }}
                          >
                            {filterChipDefs.map((cat) => {
                              const count = categoryCounts[cat.id];
                              const isActive = filterCategory === cat.id;
                              return (
                                <button
                                  key={cat.id}
                                  type="button"
                                  role="radio"
                                  aria-checked={isActive}
                                  tabIndex={isActive ? 0 : -1}
                                  aria-label={`${cat.full} (${count})`}
                                  title={cat.hint}
                                  className={`today-filter-chip${isActive ? " today-filter-chip--active active" : ""}${count === 0 && !isActive ? " today-filter-chip--empty" : ""}`}
                                  onClick={() => setFilterCategory(cat.id)}
                                >
                                  <span className="today-filter-chip__label">
                                    <span className="today-chip-text-full">{cat.full}</span>
                                    <span className="today-chip-text-short">{cat.short}</span>
                                  </span>
                                  <span className={`today-filter-chip__count${count === 0 ? " today-filter-chip__count--zero" : ""}`}>
                                    {count}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </>
                  ) : section === "upcoming" ? (() => {
                    const highCount = filteredItems.filter((c) => c.actions.some((a) => a.priority === "high") || c.situation?.priority === "P0" || c.mail?.level === "P0").length;
                    const p1Count = filteredItems.filter((c) => c.situation?.priority === "P1" || c.mail?.level === "P1" || (!highCount && c.actions.some((a) => a.priority === "normal"))).length;
                    return (
                    <header className="today-section-heading today-section-heading--collapsible">
                      <button
                        type="button"
                        className="today-upcoming-toggle today-collapsible-row"
                        aria-expanded={upcomingExpanded}
                        onClick={() => setUpcomingExpanded((expanded) => !expanded)}
                      >
                        <span className="today-collapsible-row__title">
                          <h2 id={`today-section-${section}`}>
                            {sectionCopy[section][0]}
                            {state.feed && (
                              <span className="today-section-count">
                                {filteredItems.length !== state.feed.total
                                  ? `${filteredItems.length}/${state.feed.total}`
                                  : state.feed.total} 项
                              </span>
                            )}
                          </h2>
                          {highCount > 0 ? (
                            <span className="zy-badge zy-badge--danger today-upcoming-priority-pill">含 {highCount} 项高优</span>
                          ) : p1Count > 0 ? (
                            <span className="zy-badge zy-badge--warning today-upcoming-priority-pill">含 {p1Count} 项 P1</span>
                          ) : null}
                          <span className="today-section-desc">{sectionCopy[section][1]}</span>
                        </span>
                        <span className="today-collapsible-row__action">
                          {upcomingExpanded ? "收起 ▴" : "展开查看 ▾"}
                        </span>
                      </button>
                    </header>
                    );
                  })() : (() => {
                    const handleFilterKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
                      if (event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
                      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
                      if (filterChipDefs.length === 0) return;
                      event.preventDefault();
                      const radios = Array.from(
                        event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
                      );
                      const current = filterChipDefs.findIndex((cat) => cat.id === filterCategory);
                      const delta = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
                      const next =
                        event.key === "Home"
                          ? 0
                          : event.key === "End"
                            ? filterChipDefs.length - 1
                            : (Math.max(0, current) + delta + filterChipDefs.length) % filterChipDefs.length;
                      const target = filterChipDefs[next];
                      if (!target) return;
                      setFilterCategory(target.id);
                      radios[next]?.focus();
                      radios[next]?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
                    };
                    return (
                    <header className="today-section-heading today-section-heading--with-filters">
                      <div className="today-section-heading__left">
                        <h2 id={`today-section-${section}`}>
                          {sectionCopy[section][0]}
                          {state.feed && (
                            <span className="today-section-count">
                              {filteredItems.length !== state.feed.total
                                ? `${filteredItems.length}/${state.feed.total}`
                                : state.feed.total}
                            </span>
                          )}
                        </h2>
                        <span className="today-section-desc">{sectionCopy[section][1]}</span>
                      </div>
                      {isTodaySection && activeTab === "today" && showFilterToolbar && (
                        <div className="today-filter-chips today-filter-chips--inline today-filter-strip" role="radiogroup" aria-label="分类筛选" onKeyDown={handleFilterKeyDown}>
                          {filterChipDefs.map((cat) => {
                            const count = categoryCounts[cat.id];
                            const isActive = filterCategory === cat.id;
                            return (
                              <button
                                key={cat.id}
                                type="button"
                                role="radio"
                                aria-checked={isActive}
                                tabIndex={isActive ? 0 : -1}
                                aria-label={`${cat.full} (${count})`}
                                title={cat.hint}
                                className={`today-filter-chip${isActive ? " today-filter-chip--active active" : ""}${count === 0 && !isActive ? " today-filter-chip--empty" : ""}`}
                                onClick={() => setFilterCategory(cat.id)}
                              >
                                <span className="today-filter-chip__label">
                                  <span className="today-chip-text-full">{cat.full}</span>
                                  <span className="today-chip-text-short">{cat.short}</span>
                                </span>
                                <span className={`today-filter-chip__count${count === 0 ? " today-filter-chip__count--zero" : ""}`}>
                                  {count}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </header>
                    );
                  })()}
                  {(section !== "upcoming" || upcomingExpanded) && (
                  <TodayWorkList
                    showCounts={false}
                    feed={
                      state.feed
                        ? {
                            ...state.feed,
                            items: filteredItems,
                          }
                        : null
                    }
                    section={section}
                    loading={state.loading}
                    error={state.error}
                    hideEmptyState={hideTodayListEmptyState}
                    selectedCardKey={selectedKey}
                    snoozeOpenCardKey={snoozeOpenCardKey}
                    onSnoozeOpenChange={setSnoozeOpenCardKey}
                    onSelectCard={select}
                    onReplyCard={handleReplyCard}
                    onCompleteAction={(id, ver) => {
                      const owner = visibleCards.find((c) => c.actions.some((a) => a.id === id));
                      const advanceKey =
                        owner?.key === selectedKey && canAdvanceOnActionMutation(owner, "complete")
                          ? owner.key
                          : undefined;
                      return completeAction(id, ver, advanceKey);
                    }}
                    onPlanCardToday={(id, ver) =>
                      patchAction(
                        id,
                        ver,
                        { planned_for: getCstTodayDateStr(), snoozed_until: null },
                        "已安排今天",
                      )
                    }
                    onSnoozeCard={handleSnoozeCard}
                    onTriageMail={(id, st, days, sel, untilIso) => {
                      const owner = visibleCards.find((c) => c.mail?.id === id);
                      const advanceKey = owner?.key === selectedKey ? owner.key : undefined;
                      return triage(id, st, days, sel, untilIso, advanceKey);
                    }}
                    onLoadMore={() => void load(section, true)}
                    hasMore={state.feed?.next_offset != null}
                    loadingMore={state.loading}
                    onRetry={() => void load(section)}
                  />
                  )}
                  {showMergedIdleEmpty && (
                    <div className="today-empty today-merged-empty">
                      <UiIcon name="calendar" size={28} />
                      <div className="today-merged-empty__copy">
                        <h3>今天暂无已安排事项</h3>
                        <p>待你回应的新进展也已清空，可以从待办中挑选今天要推进的工作。</p>
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm btn-secondary today-empty-action"
                        onClick={() => setPlanDrawerOpen(true)}
                      >
                        规划今天
                      </button>
                    </div>
                  )}
                  {showCompactEmptyToday && (
                    <div className="today-empty-strip" role="status">
                      <span className="today-empty-strip__lead">
                        <UiIcon name="calendar" size={14} />
                        <span>今天暂无已安排事项</span>
                      </span>
                      <button
                        type="button"
                        className="today-empty-strip__cta"
                        onClick={() => setPlanDrawerOpen(true)}
                      >
                        规划今天 →
                      </button>
                    </div>
                  )}
                  {todayClearedWithReviewPending && (
                    <div className="today-section-cleared">
                      <span className="today-section-cleared__badge" aria-hidden="true">✓</span>
                      <div className="today-section-cleared__copy">
                        <span>
                          今天要做已清空（待办 {workSummary?.pending_actions_total ?? "—"} · 待阅 {reviewPending}）
                        </span>
                        {upcomingCount > 0 && (
                          <button
                            type="button"
                            className="today-text-button today-section-cleared__jump"
                            onClick={() => {
                              setUpcomingExpanded(true);
                              setTimeout(() => {
                                document.getElementById("today-section-upcoming")?.scrollIntoView({ behavior: "smooth", block: "start" });
                              }, 0);
                            }}
                          >
                            未来 3 天临期 {upcomingCount} 项 ↓
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                  {showZeroInbox && (
                    <div className="today-zero-inbox">
                      <div className="today-zero-icon"><UiIcon name="check-circle" size={24} /></div>
                      <div className="today-zero-text">
                        <h3>今日重点已全部完成</h3>
                        <p>
                          今天已完成 {completedToday} 项重点（待办 {workSummary?.completed_actions_today ?? 0} 项 · 邮件 {workSummary?.handled_mails_today ?? 0} 封），可以安心推进深度工作或稍作休息。
                        </p>
                        {(upcomingCount > 0 || (workSummary?.pending_actions_total ?? 0) > 0) && (
                          <p className="today-zero-subnote">
                            {upcomingCount > 0 ? `未来 3 天临期 ${upcomingCount} 项` : ""}
                            {upcomingCount > 0 && (workSummary?.pending_actions_total ?? 0) > 0 ? " · " : ""}
                            {(workSummary?.pending_actions_total ?? 0) > 0
                              ? `全部仍有 ${workSummary?.pending_actions_total ?? 0} 项未完成待办`
                              : ""}
                          </p>
                        )}
                      </div>
                      <div className="today-zero-actions">
                        <button
                          type="button"
                          className="btn btn-sm btn-secondary"
                          onClick={() => setShowDoneList(true)}
                        >
                          查看今日已完成{doneRecords.length > 0 ? ` (${doneRecords.length})` : ""}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          onClick={() => setPlanDrawerOpen(true)}
                        >
                          从待办安排今天
                        </button>
                      </div>
                    </div>
                  )}
                  {section === "waiting" && waitingCandidates.length > 0 && (
                    <details className="today-waiting-candidates">
                      <summary>
                        最近 7 天已发/已回未收到回复的线程 ({waitingCandidates.length}) · 展开补录跟踪
                      </summary>
                      <ul className="today-waiting-candidates__list">
                        {waitingCandidates.map((cand) => {
                          const formOpen = candidateFormEmailId === cand.email_id;
                          return (
                            <li key={cand.email_id} className="today-waiting-candidate">
                              <div className="today-waiting-candidate__head">
                                <div className="today-waiting-candidate__meta">
                                  <strong>{cand.subject || "(无主题)"}</strong>
                                  <span className="today-muted">
                                    发送给：{formatDefaultWaitingOn(cand.to_addr) || "未知收件人"} · {formatFocusDate(cand.date)}
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  className="btn btn-xs btn-secondary"
                                  disabled={busy}
                                  onClick={() =>
                                    setCandidateFormEmailId((prev) =>
                                      prev === cand.email_id ? null : cand.email_id,
                                    )
                                  }
                                >
                                  {formOpen ? "收起" : "+ 加入等待"}
                                </button>
                              </div>
                              {formOpen && (
                                <TrackProgressForm
                                  defaultTitle={cand.subject}
                                  defaultWaitingOn={cand.to_addr}
                                  emailIds={[cand.email_id]}
                                  threadIds={cand.thread_id ? [cand.thread_id] : []}
                                  submitting={busy}
                                  onCancel={() => setCandidateFormEmailId(null)}
                                  onSubmit={handleTrackProgress}
                                />
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    </details>
                  )}
                </section>
              );
            })}
          </div>
          {!showInspectorPane && visibleCards.length > 0 && (
            <div className="today-hotkey-hints" aria-label="键盘快捷键提示">
              <span className="today-hotkey-hints__item"><kbd>J</kbd>/<kbd>K</kbd> 切换焦点</span>
              <span className="today-hotkey-hints__item"><kbd>E</kbd> 标记完成</span>
              <span className="today-hotkey-hints__item"><kbd>R</kbd> 起草回复</span>
              <span className="today-hotkey-hints__item"><kbd>Space</kbd> 快速预览</span>
            </div>
          )}
        </div>
        </div>
      </section>

      {hasDetail && (
        <aside
          className="today-inspector"
          ref={detailRef}
          tabIndex={-1}
          aria-label="工作处理区"
          onScroll={(event) => {
            if (restoringView) return;
            scrollPositions.current.detail = event.currentTarget.scrollTop;
            publishViewState();
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              if (e.defaultPrevented) return;
              if (reading) setReading(null);
              else close();
            }
          }}
        >
          {reading ? (
            <div className="today-reader">
              <div className="today-reader-nav">
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  onClick={() => setReading(null)}
                >
                  {selected ? "返回工作详情" : "关闭阅读"}
                </button>
              </div>
              {reading.mode === "mail" ? (
                <MailDetail
                  key={reading.id}
                  id={reading.id}
                  version={version}
                  onSelectMailById={showMail}
                  onReadChange={handleLocalReadChange}
                  onTriageChange={() => {
                    void refresh();
                    void loadWorkSummary().catch(() => {});
                  }}
                  onClassificationChange={() => {
                    void refresh();
                    void loadWorkSummary().catch(() => {});
                  }}
                  onTrackCreated={() => {
                    void refresh();
                  }}
                  onOpenActions={onOpenActions}
                  onOpenHumanCompose={openHumanCompose}
                  onOpenDailyReport={(runId) => openReportPreview(runId)}
                />
              ) : (
                <ThreadDetail
                  key={reading.id}
                  anchorEmailId={reading.id}
                  version={version}
                  onReadChange={handleLocalReadChange}
                  onReadChanges={handleLocalReadChanges}
                  onTriageChange={() => {
                    void refresh();
                    void loadWorkSummary().catch(() => {});
                  }}
                  onClassificationChange={() => {
                    void refresh();
                    void loadWorkSummary().catch(() => {});
                  }}
                  onOpenHumanCompose={openHumanCompose}
                  onOpenActions={onOpenActions}
                />
              )}
            </div>
          ) : selected ? (
            <TodayWorkDetail
              key={selected.key}
              card={selected}
              busy={busy}
              queuePosition={selectedQueuePosition}
              onSelectPrev={handleSelectPrevCard}
              onSelectNext={handleSelectNextCard}
              onClose={close}
              onSelectMailById={showMail}
              onSelectThread={showThread}
              onOpenHumanCompose={openHumanCompose}
              onCompleteAction={(id, ver) =>
                completeAction(
                  id,
                  ver,
                  canAdvanceOnActionMutation(selected, "complete") ? selected.key : undefined,
                )
              }
              onTriageMail={(id, st, days, sel, untilIso) =>
                triage(id, st, days, sel, untilIso, selected.key)
              }
              onHandleMailWithActions={reviewLinkedActions}
              onTrackProgress={handleTrackProgress}
              renderInlineMail={(mailId, todaySlot) => (
                <MailDetail
                  key={`inline-${mailId}`}
                  id={mailId}
                  version={version}
                  embeddedInToday={true}
                  todaySlot={todaySlot}
                  readState={selected.mail?.id === mailId ? selected.mail.is_read : undefined}
                  onSelectMailById={showMail}
                  onReadChange={handleLocalReadChange}
                  onTriageChange={() => {
                    void refresh();
                    void loadWorkSummary().catch(() => {});
                  }}
                  onClassificationChange={() => {
                    void refresh();
                    void loadWorkSummary().catch(() => {});
                  }}
                  onOpenActions={onOpenActions}
                  onOpenHumanCompose={openHumanCompose}
                  onOpenDailyReport={(runId) => openReportPreview(runId)}
                />
              )}
              onReviewSituation={(id, ver, inbound) => {
                const shouldAdvance =
                  selected.section === "review" &&
                  selected.actions.filter((action) => action.status === "pending").length === 0;
                return run(
                  async () => {
                    await api.reviewSituation(id, {
                      expected_version: ver,
                      observed_inbound_id: inbound,
                    });
                    return { text: "已确认这次邮件进展" };
                  },
                  shouldAdvance ? selected.key : undefined,
                );
              }}
              onCompleteSituation={(id, ver) =>
                run(async () => {
                  await api.updateSituation(id, {
                    expected_version: ver,
                    status: "completed",
                    reason: "End tracking from Today",
                  });
                  return { text: "已结束跟踪" };
                }, selected.key)
              }
              onUpdateSituation={(id, ver, change) =>
                run(async () => {
                  let expectedVersion = ver;
                  const returningToWaiting =
                    change.status === "waiting" ||
                    Boolean(typeof change.waiting_on === "string" && change.waiting_on.trim());
                  const sit = selected?.situation?.situation_id === id ? selected.situation : null;
                  if (
                    returningToWaiting &&
                    sit &&
                    sit.latest_inbound_id > sit.reviewed_inbound_id
                  ) {
                    const reviewed = await api.reviewSituation(id, {
                      expected_version: expectedVersion,
                      observed_inbound_id: sit.latest_inbound_id,
                    });
                    expectedVersion = reviewed?.situation?.version ?? expectedVersion + 1;
                  }
                  await api.updateSituation(id, {
                    expected_version: expectedVersion,
                    ...change,
                  });
                  return { text: "事项状态已更新" };
                })
              }
              onPlanAction={(id, ver) =>
                patchAction(
                  id,
                  ver,
                  {
                    planned_for: getCstTodayDateStr(),
                    snoozed_until: null,
                  },
                  "已安排今天",
                )
              }
              onUnplanAction={(id, ver) =>
                patchAction(
                  id,
                  ver,
                  { planned_for: null },
                  "已移出今天",
                  canAdvanceOnActionMutation(selected, "unplan") ? selected.key : undefined,
                )
              }
              onSnoozeAction={(id, ver, until) =>
                patchAction(
                  id,
                  ver,
                  {
                    snoozed_until: until || computeNextMorningIso(1),
                  },
                  "已推迟提醒",
                  canAdvanceOnActionMutation(selected, "snooze") ? selected.key : undefined,
                )
              }
              onSkipAction={(id, ver) =>
                patchAction(
                  id,
                  ver,
                  { status: "skipped" },
                  "已跳过此待办",
                  canAdvanceOnActionMutation(selected, "skip") ? selected.key : undefined,
                )
              }
              onEditAction={(id, ver, change) =>
                patchAction(
                  id,
                  ver,
                  change,
                  "待办已更新",
                )
              }
              onCreateAction={(emailId, input) =>
                run(async () => {
                  await api.createEmailAction(emailId, input);
                  return { text: "已创建本地待办" };
                })
              }
              onAttachAction={(id, ver, situationId) =>
                patchAction(
                  id,
                  ver,
                  { situation_id: situationId },
                  "已关联事项",
                )
              }
              onDetachAction={(id, ver) =>
                patchAction(
                  id,
                  ver,
                  { situation_id: null },
                  "已解除归属",
                )
              }
              onReopenAction={(id, ver) =>
                patchAction(
                  id,
                  ver,
                  { status: "pending" },
                  "已恢复本地待办",
                )
              }
              availableSituations={situations}
            />
          ) : null}
        </aside>
      )}
      {!hasDetail && pinnedSplit && (
        <aside className="today-inspector today-inspector--empty" aria-label="工作区概览">
          <div className="today-inspector-empty">
            <div className="today-inspector-empty__icon">
              <UiIcon name={activeTab === "waiting" ? "hourglass" : "check-circle"} size={24} />
            </div>
            <h3>
              {visibleCards.length > 0
                ? "选择一条工作开始处理"
                : activeTab === "today"
                  ? "今日队列已清零"
                  : "当前视图暂无待处理事项"}
            </h3>
            <p className="today-muted">
              {visibleCards.length > 0
                ? "在左侧列表点选或按 j / k 切换条目，处理完会自动推进到下一条。"
                : "可点击「规划今天」从临期或持续跟踪中挑选下一阶段的工作。"}
            </p>
            <div className="today-actions">
              {visibleCards.length > 0 && (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => select(visibleCards[0])}
                >
                  打开第一条
                </button>
              )}
              <button
                type="button"
                className={`btn btn-sm ${visibleCards.length > 0 ? "btn-secondary" : "btn-primary"}`}
                onClick={() => setPlanDrawerOpen(true)}
              >
                规划今天
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={togglePinnedSplit}
              >
                收起分栏
              </button>
            </div>
          </div>
        </aside>
      )}
      </div>



      <TodayPlanDrawer
        isOpen={planDrawerOpen}
        busy={busy}
        todayCards={states.today.feed?.items || []}
        upcomingCards={states.upcoming.feed?.items || []}
        trackingCards={states.tracking.feed?.items || []}
        onClose={() => setPlanDrawerOpen(false)}
        onPlanAction={(id, ver) =>
          patchAction(
            id,
            ver,
            { planned_for: getCstTodayDateStr(), snoozed_until: null },
            "已安排今天",
          )
        }
        onUnplanAction={(id, ver) =>
          patchAction(
            id,
            ver,
            { planned_for: null },
            "已移出今天",
          )
        }
      />

      {pendingMailDecision && (
        <LinkedActionsDialog
          actions={pendingMailDecision.actions}
          onCancel={() => setPendingMailDecision(null)}
          onConfirm={async (selectedIds) => {
            const advanceKey =
              selected?.mail?.id === pendingMailDecision.id ? selected.key : undefined;
            await triage(pendingMailDecision.id, "handled", 1, selectedIds, undefined, advanceKey);
            setPendingMailDecision(null);
          }}
        />
      )}

      <TodayDailyReportDrawer
        isOpen={reportPreviewOpen}
        initialRunId={reportPreviewRunId}
        fallbackReport={workSummary?.latest_report}
        version={version}
        busy={busy}
        onClose={() => {
          setReportPreviewOpen(false);
          setReportPreviewRunId(null);
        }}
        onReviewed={() => void loadWorkSummary().catch(() => {})}
        onOpenEmail={(emailId) => {
          const match = allCards.find(
            (card) => card.mail?.id === emailId || card.email_ids.includes(emailId),
          );
          if (match) {
            select(match);
            if (match.mail?.id !== emailId) {
              showMail(emailId);
            }
          } else {
            setSelectedKey(null);
            showMail(emailId);
          }
        }}
        onReplyEmail={(emailId) => {
          if (openHumanCompose) {
            openHumanCompose({ mode: "reply", sourceEmailId: emailId, replyScope: "sender" });
          } else {
            onSelectMailById?.(emailId);
          }
        }}
        onTriageEmail={(emailId, state, meta) =>
          triage(
            emailId,
            state,
            1,
            undefined,
            meta?.untilIso,
            selected?.mail?.id === emailId ? selected.key : undefined,
            meta,
          )
        }
        onTrackProgress={handleTrackProgress}
        onCompleteAction={(id, ver) => completeAction(id, ver)}
        onPlanActionToday={(id, ver) =>
          patchAction(
            id,
            ver,
            { planned_for: getCstTodayDateStr(), snoozed_until: null },
            "已安排今天",
          )
        }
        onAdoptSuggestion={(emailId, action) =>
          run(async () => {
            await api.createEmailAction(emailId, {
              description: action.description,
              deadline: action.deadline ?? null,
              priority: action.priority === "high" ? "high" : "normal",
            });
            return { text: "已将晨报建议转为待办" };
          })
        }
        onOpenActions={onOpenActions}
        onUndo={notice?.undo ? triggerNoticeUndo : undefined}
      />

      {notice && (
        <div className="today-notice" role="status">
          <span>{notice.text}</span>
          {onOpenActions && notice.relatedPendingCount !== undefined && (
            <button type="button" className="today-text-button" onClick={() => onOpenActions(notice.relatedEmailId)}>
              查看待办
            </button>
          )}
          {notice.undo && (
            <span className="today-notice-undo-group">
              <button
                type="button"
                className="today-text-button"
                disabled={busy}
                onClick={triggerNoticeUndo}
              >
                撤销
              </button>
              <kbd className="today-kbd" aria-hidden="true">Z</kbd>
            </span>
          )}
          <button
            type="button"
            className="today-text-button"
            aria-label="关闭操作提示"
            onClick={() => setNotice(null)}
          >
            关闭
          </button>
        </div>
      )}
    </div>
  );
}
