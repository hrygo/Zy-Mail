import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  DailyReportActionItem,
  DailyReportDetail,
  DailyReportListItem,
  DailyReportPriorityItem,
  TodayWorkSummary,
} from "../types";
import { createWorkspaceApi } from "../workspace/api";
import { TodaySnoozeMenu } from "./TodaySnoozeMenu";
import { TrackProgressForm, type TrackProgressPayload } from "./TrackProgressForm";
import { isTopmostModalDialog, restoreFocusSafely, trapFocusInContainer } from "../utils/focusTrap";
import { formatFocusDate, getCstTodayDateStr } from "./today-presentation";
import { UiIcon } from "./ui/SvgIcon";
import { DailyScheduleGuide } from "./DailyScheduleGuide";
import { formatPriorityLabel } from "../utils/priority-labels";

export interface TodayDailyReportDrawerProps {
  isOpen: boolean;
  initialRunId?: string | null;
  fallbackReport?: TodayWorkSummary["latest_report"];
  version?: number;
  busy?: boolean;
  onClose: () => void;
  onReviewed?: () => void;
  onOpenEmail: (emailId: number) => void;
  onReplyEmail: (emailId: number) => void;
  onTriageEmail: (
    emailId: number,
    state: "handled" | "snoozed",
    meta?: { subject?: string | null; triage_version?: number; untilIso?: string },
  ) => Promise<void> | void;
  onTrackProgress: (payload: TrackProgressPayload) => Promise<void> | void;
  onCompleteAction: (actionId: number, version: number) => Promise<void> | void;
  onPlanActionToday: (actionId: number, version: number) => Promise<void> | void;
  onAdoptSuggestion: (emailId: number, action: DailyReportActionItem) => Promise<void> | void;
  onOpenActions?: (emailId?: number) => void;
  onSwitchToPlan?: () => void;
  onUndo?: () => Promise<void> | void;
}

type ReportFilterTab = "all" | "p0" | "p1" | "actions";

const deliveryStatusCopy: Record<string, { label: string; tone: "success" | "warning" | "danger" | "info" }> = {
  delivered: { label: "已推送归档", tone: "success" },
  partial: { label: "部分交付", tone: "warning" },
  failed: { label: "交付异常", tone: "danger" },
  local_ready: { label: "本地已生成", tone: "info" },
};

const dispositionLabels: Record<DailyReportActionItem["disposition"], string> = {
  create: "已建待办",
  suggest: "建议待办",
  relate: "关联待办",
  needs_evidence: "待核实",
};

const triageStateLabels: Record<string, string> = {
  handled: "已处理",
  snoozed: "已推迟",
  spam: "垃圾邮件",
  open: "待处置",
};

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

function parseSummarySegments(raw: string): {
  lead: string;
  bullets: string[];
  gapsNote: string | null;
} {
  const text = raw.trim();
  if (!text) return { lead: "", bullets: [], gapsNote: null };

  let mainPart = text;
  let gapsNote: string | null = null;
  const gapIdx = text.search(/证据缺口[：:]/);
  if (gapIdx >= 0) {
    mainPart = text.slice(0, gapIdx).trim().replace(/[。；;]+$/, "");
    gapsNote = text.slice(gapIdx).trim();
  }

  const circledRegex = /[①②③④⑤⑥⑦⑧⑨⑩]/g;
  const matches = Array.from(mainPart.matchAll(circledRegex));
  if (matches.length === 0) {
    return { lead: mainPart, bullets: [], gapsNote };
  }

  const firstIndex = matches[0].index ?? 0;
  const lead = mainPart.slice(0, firstIndex).trim().replace(/[：:]+$/, "");
  const bullets: string[] = [];
  for (let i = 0; i < matches.length; i += 1) {
    const start = matches[i].index ?? 0;
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? mainPart.length) : mainPart.length;
    const segment = mainPart
      .slice(start + 1, end)
      .trim()
      .replace(/[；;]+$/, "");
    if (segment) bullets.push(segment);
  }
  return { lead, bullets, gapsNote };
}

function formatShortDateLabel(reportDate?: string | null): string | null {
  if (!reportDate) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(reportDate.trim());
  if (!m) return reportDate;
  return `${Number(m[2])}月${Number(m[3])}日`;
}

function getCardTakeaway(item: DailyReportPriorityItem): string {
  if (item.interpretation?.trim()) return item.interpretation.trim();
  if (Array.isArray(item.facts) && item.facts.length > 0) {
    return item.facts[0]?.trim() || "";
  }
  return "";
}

export function TodayDailyReportDrawer({
  isOpen,
  initialRunId,
  fallbackReport,
  version = 0,
  busy = false,
  onClose,
  onReviewed,
  onOpenEmail,
  onReplyEmail,
  onTriageEmail,
  onTrackProgress,
  onCompleteAction,
  onPlanActionToday,
  onAdoptSuggestion,
  onOpenActions,
  onSwitchToPlan,
  onUndo,
}: TodayDailyReportDrawerProps) {
  const api = useRef(createWorkspaceApi()).current;
  const [reports, setReports] = useState<DailyReportListItem[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(initialRunId ?? null);
  const [detail, setDetail] = useState<DailyReportDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedbackNote, setFeedbackNote] = useState<string | null>(null);
  const [feedbackUndoable, setFeedbackUndoable] = useState(false);
  const [mutatingKey, setMutatingKey] = useState<string | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);
  const [trackEmailId, setTrackEmailId] = useState<number | null>(null);
  const [markdownMode, setMarkdownMode] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const [risksExpanded, setRisksExpanded] = useState(false);
  const [activeTab, setActiveTab] = useState<ReportFilterTab>("all");
  const [hideHandled, setHideHandled] = useState(false);
  const [expandedMailIds, setExpandedMailIds] = useState<Set<number>>(() => new Set());
  const [focusedMailId, setFocusedMailId] = useState<number | null>(null);
  const [snoozeOpenMailId, setSnoozeOpenMailId] = useState<number | null>(null);

  const moreMenuRef = useRef<HTMLDivElement>(null);
  const scheduleTrigger = useRef<HTMLButtonElement>(null);
  const [markdownLoading, setMarkdownLoading] = useState(false);
  const [markdownError, setMarkdownError] = useState<string | null>(null);
  const [markdownCache, setMarkdownCache] = useState<{ key: string; content: string } | null>(null);
  const selectedRunIdRef = useRef<string | null>(initialRunId ?? null);
  const lastInitialRunIdRef = useRef<string | null>(null);
  const wasOpenRef = useRef(false);
  const detailAbortRef = useRef<AbortController | null>(null);
  const autoReviewedRef = useRef<Set<string>>(new Set());
  const onReviewedRef = useRef(onReviewed);
  onReviewedRef.current = onReviewed;

  const resetReadingUiState = useCallback(() => {
    setSummaryExpanded(false);
    setRisksExpanded(false);
    setActiveTab("all");
    setHideHandled(false);
    setExpandedMailIds(new Set());
    setFocusedMailId(null);
    setSnoozeOpenMailId(null);
    setTrackEmailId(null);
    setMoreMenuOpen(false);
    setFeedbackNote(null);
    setFeedbackUndoable(false);
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
  }, []);

  const showFeedback = useCallback((note: string, undoable = false) => {
    setFeedbackNote(note);
    setFeedbackUndoable(undoable);
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
    }
    feedbackTimerRef.current = window.setTimeout(() => {
      setFeedbackNote(null);
      setFeedbackUndoable(false);
      feedbackTimerRef.current = null;
    }, 2600);
  }, []);

  useEffect(() => () => {
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
  }, []);

  const loadMarkdown = useCallback(async (fileRoot: string, filePath: string) => {
    const key = `${fileRoot}:${filePath}`;
    setMarkdownLoading(true);
    setMarkdownError(null);
    try {
      const url = `/api/files/content?root=${encodeURIComponent(fileRoot)}&path=${encodeURIComponent(filePath)}`;
      const res = await fetch(url, { credentials: "same-origin", cache: "no-store" });
      if (!res.ok) {
        let message = "无法读取日报文件内容";
        try {
          const body = (await res.json()) as { message?: string };
          if (body?.message) message = body.message;
        } catch {
          // Non-JSON error body
        }
        throw new Error(message);
      }
      const text = await res.text();
      setMarkdownCache({ key, content: text });
    } catch (caught) {
      setMarkdownError(caught instanceof Error ? caught.message : "无法读取日报文件内容");
    } finally {
      setMarkdownLoading(false);
    }
  }, []);

  const markAutoReviewedIfNeeded = useCallback((loaded: DailyReportDetail | null, signal?: AbortSignal) => {
    if (!loaded || loaded.reviewed_at || autoReviewedRef.current.has(loaded.run_id)) return;
    autoReviewedRef.current.add(loaded.run_id);
    void api.reviewDailyReport(loaded.run_id, true)
      .then((res) => {
        if (signal?.aborted || !res?.report) return;
        const reviewedAt = res.report.reviewed_at;
        setDetail((prev) => (prev && prev.run_id === loaded.run_id ? { ...prev, reviewed_at: reviewedAt } : prev));
        setReports((prev) =>
          prev.map((item) => (item.run_id === loaded.run_id ? { ...item, reviewed_at: reviewedAt } : item)),
        );
        onReviewedRef.current?.();
      })
      .catch(() => {
        autoReviewedRef.current.delete(loaded.run_id);
      });
  }, [api]);

  const loadReportDetailOnly = useCallback(async (runId: string, signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const detailRes = await api.dailyReport(runId, signal);
      if (signal?.aborted) return;
      const loaded = detailRes?.report ?? null;
      setDetail(loaded);
      markAutoReviewedIfNeeded(loaded, signal);
    } catch (caught) {
      if (signal?.aborted) return;
      setError(caught instanceof Error ? caught.message : "无法加载晨报内容");
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [api, markAutoReviewedIfNeeded]);

  const loadDrawerData = useCallback(async (targetRunId: string | null, signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const listRes = await api.dailyReports({ limit: 20 }, signal);
      if (signal?.aborted) return;
      const items = Array.isArray(listRes?.items) ? listRes.items : [];
      setReports(items);

      const todayStr = getCstTodayDateStr();
      const todayItem = items.find((r) => r.report_date === todayStr) ?? null;
      const resolvedRunId = targetRunId
        ? targetRunId
        : (todayItem?.run_id ?? null);

      if (!resolvedRunId) {
        selectedRunIdRef.current = null;
        setSelectedRunId(null);
        setDetail(null);
        const fallbackDate = fallbackReport?.report_date || fallbackReport?.date || null;
        if (fallbackDate === todayStr && fallbackReport?.file_root && fallbackReport?.file_path) {
          setMarkdownMode(true);
          void loadMarkdown(fallbackReport.file_root, fallbackReport.file_path);
        } else {
          setMarkdownMode(false);
        }
        return;
      }

      selectedRunIdRef.current = resolvedRunId;
      setSelectedRunId(resolvedRunId);
      const detailRes = await api.dailyReport(resolvedRunId, signal);
      if (signal?.aborted) return;
      const loaded = detailRes?.report ?? null;
      setDetail(loaded);
      markAutoReviewedIfNeeded(loaded, signal);
    } catch (caught) {
      if (signal?.aborted) return;
      const todayStr = getCstTodayDateStr();
      const fallbackDate = fallbackReport?.report_date || fallbackReport?.date || null;
      if (fallbackDate === todayStr && fallbackReport?.file_root && fallbackReport?.file_path) {
        setDetail(null);
        setMarkdownMode(true);
        void loadMarkdown(fallbackReport.file_root, fallbackReport.file_path);
        return;
      }
      setError(caught instanceof Error ? caught.message : "无法加载晨报内容");
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [api, fallbackReport?.date, fallbackReport?.file_path, fallbackReport?.file_root, fallbackReport?.report_date, loadMarkdown, markAutoReviewedIfNeeded]);

  useEffect(() => {
    if (!isOpen) {
      wasOpenRef.current = false;
      lastInitialRunIdRef.current = null;
      detailAbortRef.current?.abort();
      detailAbortRef.current = null;
      selectedRunIdRef.current = null;
      setSelectedRunId(null);
      setDetail(null);
      setError(null);
      setScheduleOpen(false);
      setMarkdownMode(false);
      setMarkdownCache(null);
      setMarkdownError(null);
      resetReadingUiState();
      return undefined;
    }

    const isFreshOpen = !wasOpenRef.current;
    const normalizedInitialRunId = initialRunId ?? null;
    const initialRunChanged = normalizedInitialRunId !== lastInitialRunIdRef.current;
    wasOpenRef.current = true;
    lastInitialRunIdRef.current = normalizedInitialRunId;
    if (isFreshOpen || initialRunChanged) {
      resetReadingUiState();
    }
    const preferredRunId = (isFreshOpen || initialRunChanged)
      ? normalizedInitialRunId
      : (selectedRunIdRef.current ?? normalizedInitialRunId);

    detailAbortRef.current?.abort();
    const controller = new AbortController();
    detailAbortRef.current = controller;
    void loadDrawerData(preferredRunId, controller.signal);
    return () => {
      controller.abort();
      if (detailAbortRef.current === controller) {
        detailAbortRef.current = null;
      }
    };
  }, [isOpen, initialRunId, version, loadDrawerData, resetReadingUiState]);

  const drawerRef = useRef<HTMLDivElement | null>(null);
  const previousActiveRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!isOpen) return undefined;
    previousActiveRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const raf = window.requestAnimationFrame(() => {
      drawerRef.current?.focus({ preventScroll: true });
    });
    return () => {
      window.cancelAnimationFrame(raf);
      restoreFocusSafely(previousActiveRef.current);
    };
  }, [isOpen]);

  useEffect(() => {
    if (!moreMenuOpen) return undefined;
    const handleOutside = (event: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(event.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, [moreMenuOpen]);

  const actionsByMailIndex = useMemo(() => {
    const map = new Map<number, DailyReportActionItem[]>();
    if (!detail) return map;
    for (const action of detail.actions) {
      const list = map.get(action.mail_index) ?? [];
      list.push(action);
      map.set(action.mail_index, list);
    }
    return map;
  }, [detail]);

  const priorityMailSet = useMemo(() => {
    const set = new Set<number>();
    if (!detail) return set;
    for (const item of detail.priorities) {
      set.add(item.mail_index);
    }
    return set;
  }, [detail]);

  const standaloneActions = useMemo(() => {
    if (!detail) return [];
    return detail.actions.filter((action) => !priorityMailSet.has(action.mail_index));
  }, [detail, priorityMailSet]);

  const getPriorityClearState = useCallback(
    (item: DailyReportPriorityItem): "explicit" | "actions_cleared" | null => {
      const live = item.email_live;
      if (live.triage_state === "handled" || live.triage_state === "spam") {
        return "explicit";
      }
      if (live.triage_state === "snoozed") return null;
      const linked = actionsByMailIndex.get(item.mail_index) ?? [];
      const tracked = linked.filter(
        (action) => action.disposition === "create" || action.disposition === "relate",
      );
      if (
        tracked.length > 0 &&
        tracked.every(
          (action) =>
            action.live_action &&
            (action.live_action.status === "done" || action.live_action.status === "skipped"),
        ) &&
        (live.pending_action_count ?? 0) === 0
      ) {
        return "actions_cleared";
      }
      return null;
    },
    [actionsByMailIndex],
  );

  const priorityCounts = useMemo(() => {
    if (!detail) return { all: 0, p0: 0, p1: 0, handled: 0 };
    let p0 = 0;
    let p1 = 0;
    let handled = 0;
    for (const item of detail.priorities) {
      if (item.level === "P0") p0 += 1;
      else if (item.level === "P1") p1 += 1;
      if (getPriorityClearState(item) !== null) {
        handled += 1;
      }
    }
    return { all: detail.priorities.length, p0, p1, handled };
  }, [detail, getPriorityClearState]);

  const pendingActionCount = useMemo(() => {
    if (!detail) return 0;
    return detail.actions.filter((action) => {
      if (action.disposition === "suggest") return !action.live_action;
      if (action.disposition === "create") return !action.live_action || action.live_action.status === "pending";
      if (action.disposition === "relate") return action.live_action?.status === "pending";
      if (action.disposition === "needs_evidence") return true;
      return false;
    }).length;
  }, [detail]);

  const filteredPriorities = useMemo(() => {
    if (!detail) return [];
    return detail.priorities.filter((item) => {
      if (activeTab === "p0" && item.level !== "P0") return false;
      if (activeTab === "p1" && item.level !== "P1") return false;
      if (hideHandled && getPriorityClearState(item) !== null) {
        return false;
      }
      return true;
    });
  }, [detail, activeTab, hideHandled, getPriorityClearState]);

  const runMutation = useCallback(async (
    key: string,
    fn: () => Promise<void> | void,
    feedback?: { text: string; undoable?: boolean },
  ) => {
    if (mutatingKey || busy) return;
    setMutatingKey(key);
    setError(null);
    let controller: AbortController | null = null;
    try {
      await fn();
      detailAbortRef.current?.abort();
      controller = new AbortController();
      detailAbortRef.current = controller;
      await loadDrawerData(selectedRunIdRef.current, controller.signal);
      if (feedback) showFeedback(feedback.text, Boolean(feedback.undoable));
    } catch (caught) {
      if (controller?.signal.aborted) return;
      setError(caught instanceof Error ? caught.message : "操作失败，请重试");
    } finally {
      if (controller && detailAbortRef.current === controller) {
        detailAbortRef.current = null;
      }
      setMutatingKey(null);
    }
  }, [busy, loadDrawerData, mutatingKey, showFeedback]);

  useEffect(() => {
    if (!isOpen || focusedMailId === null || activeTab === "actions") return;
    const card = drawerRef.current?.querySelector(`[data-mail-index="${focusedMailId}"]`);
    if (card instanceof HTMLElement) {
      card.scrollIntoView?.({ block: "nearest" });
    }
  }, [activeTab, focusedMailId, isOpen]);

  const toggleExpandCard = useCallback((mailIndex: number) => {
    setFocusedMailId(mailIndex);
    setExpandedMailIds((prev) => {
      const next = new Set(prev);
      if (next.has(mailIndex)) next.delete(mailIndex);
      else next.add(mailIndex);
      return next;
    });
  }, []);

  const returnToReport = useCallback(() => {
    setScheduleOpen(false);
    requestAnimationFrame(() => scheduleTrigger.current?.focus());
  }, []);

  useEffect(() => {
    if (!isOpen) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isTopmostModalDialog(drawerRef.current)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (snoozeOpenMailId !== null) {
          setSnoozeOpenMailId(null);
        } else if (moreMenuOpen) {
          setMoreMenuOpen(false);
        } else if (scheduleOpen) {
          returnToReport();
        } else if (markdownMode && detail) {
          setMarkdownMode(false);
        } else {
          onClose();
        }
        return;
      }

      if (event.key === "Tab") {
        trapFocusInContainer(drawerRef.current, event);
        return;
      }

      if (scheduleOpen || markdownMode || moreMenuOpen || !detail) return;
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "z") {
        if (!isEditableTarget(event.target) && onUndo) {
          event.preventDefault();
          void runMutation("undo", () => onUndo(), { text: "已撤销上一步操作" });
        }
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;
      if (event.key.toLowerCase() === "z" && onUndo) {
        event.preventDefault();
        void runMutation("undo", () => onUndo(), { text: "已撤销上一步操作" });
        return;
      }
      if (activeTab === "actions") return;
      if (filteredPriorities.length === 0) return;

      if (event.key === "h" && focusedMailId !== null) {
        const target = filteredPriorities.find((p) => p.mail_index === focusedMailId);
        if (
          target &&
          target.email_live.exists &&
          target.email_live.triage_state !== "handled" &&
          target.email_live.triage_state !== "spam"
        ) {
          event.preventDefault();
          setSnoozeOpenMailId((prev) => (prev === target.mail_index ? null : target.mail_index));
        }
        return;
      }

      if (event.key === "j" || event.key === "ArrowDown") {
        event.preventDefault();
        const idx = filteredPriorities.findIndex((p) => p.mail_index === focusedMailId);
        const nextIdx = idx < filteredPriorities.length - 1 ? idx + 1 : 0;
        const target = filteredPriorities[nextIdx];
        if (target) setFocusedMailId(target.mail_index);
        return;
      }
      if (event.key === "k" || event.key === "ArrowUp") {
        event.preventDefault();
        const idx = filteredPriorities.findIndex((p) => p.mail_index === focusedMailId);
        const prevIdx = idx > 0 ? idx - 1 : filteredPriorities.length - 1;
        const target = filteredPriorities[prevIdx];
        if (target) setFocusedMailId(target.mail_index);
        return;
      }
      if ((event.key === "Enter" || event.key === " ") && focusedMailId !== null) {
        if (event.target instanceof HTMLElement && event.target.closest("button, a, summary")) return;
        event.preventDefault();
        toggleExpandCard(focusedMailId);
        return;
      }
      if (event.key === "e" && focusedMailId !== null) {
        const target = filteredPriorities.find((p) => p.mail_index === focusedMailId);
        if (
          target &&
          target.email_live.exists &&
          target.email_live.triage_state !== "handled" &&
          target.email_live.triage_state !== "spam"
        ) {
          event.preventDefault();
          const displaySubject = target.email_live.subject || target.subject || `邮件 #${target.mail_index}`;
          void runMutation(`triage:${target.mail_index}`, () =>
            onTriageEmail(target.mail_index, "handled", {
              subject: displaySubject,
              triage_version: target.email_live.triage_version,
            }),
          );
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    activeTab,
    detail,
    filteredPriorities,
    focusedMailId,
    isOpen,
    markdownMode,
    moreMenuOpen,
    onClose,
    onTriageEmail,
    onUndo,
    returnToReport,
    runMutation,
    scheduleOpen,
    snoozeOpenMailId,
    toggleExpandCard,
  ]);

  const parsedSummary = useMemo(
    () => parseSummarySegments(detail?.summary || ""),
    [detail?.summary],
  );

  if (!isOpen) return null;

  const handleToggleReviewed = async () => {
    if (!detail) return;
    const targetRunId = detail.run_id;
    const nextReviewed = !detail.reviewed_at;
    autoReviewedRef.current.add(targetRunId);
    setMoreMenuOpen(false);
    await runMutation(`review:${targetRunId}`, async () => {
      const res = await api.reviewDailyReport(targetRunId, nextReviewed);
      if (res?.report) {
        setDetail((prev) => (prev ? { ...prev, reviewed_at: res.report.reviewed_at } : prev));
        onReviewed?.();
      }
    });
  };

  const mdLocation = detail
    ? detail.markdown
    : (fallbackReport?.file_root && fallbackReport?.file_path
      ? { file_root: fallbackReport.file_root, file_path: fallbackReport.file_path }
      : null);
  const mdKey = mdLocation ? `${mdLocation.file_root}:${mdLocation.file_path}` : null;
  const activeMarkdownContent = mdKey && markdownCache?.key === mdKey ? markdownCache.content : "";

  const deliveryMeta = detail
    ? (deliveryStatusCopy[detail.delivery_status] ?? deliveryStatusCopy.local_ready)
    : null;
  const cstToday = getCstTodayDateStr();
  const hasTodayReport = reports.some((item) => item.report_date === cstToday);
  const isHistoricalDetail = Boolean(detail && detail.report_date !== cstToday);
  const fallbackDate = fallbackReport?.report_date || fallbackReport?.date || null;
  const isHistoricalMarkdown = Boolean(!detail && markdownMode && fallbackDate && fallbackDate !== cstToday);
  const latestHistoricalReport = reports.find((item) => item.report_date !== cstToday) ?? null;
  const todayAvailable = hasTodayReport || (fallbackDate === cstToday && Boolean(fallbackReport?.file_root && fallbackReport?.file_path));
  const showHistorySelect = reports.length > 1 || (reports.length > 0 && !hasTodayReport);

  const viewTodayReport = () => {
    returnToReport();
    if (detail?.report_date === cstToday || (markdownMode && fallbackDate === cstToday && !detail)) return;
    detailAbortRef.current?.abort();
    const controller = new AbortController();
    detailAbortRef.current = controller;
    setMarkdownMode(false);
    void loadDrawerData(null, controller.signal);
  };

  const priorityTotal = detail?.progress.priority_total ?? 0;
  const priorityHandled = detail?.progress.priority_handled ?? 0;
  const priorityPct = priorityTotal > 0 ? Math.round((priorityHandled / priorityTotal) * 100) : 100;
  const isAllCleared = priorityTotal > 0 && priorityHandled >= priorityTotal;

  const promotedRisks = Array.isArray(detail?.promoted_p2_risks) ? detail.promoted_p2_risks : [];
  const unhandledPromotedRiskCount = promotedRisks.filter(
    (r) => r.email_live?.triage_state !== "handled" && r.email_live?.triage_state !== "spam",
  ).length;

  const renderActionRow = (action: DailyReportActionItem, compact = false) => {
    const live = action.live_action;
    const isDone = live?.status === "done" || live?.status === "skipped";
    const isPlannedToday = Boolean(live?.planned_for && live.planned_for <= cstToday);

    return (
      <div
        key={`${action.index}:${action.mail_index}`}
        className={`today-report-action-row${compact ? " today-report-action-row--inline" : ""}`}
      >
        <div className="today-report-action-row__main">
          <div className="today-report-action-row__title-line">
            <span className={`today-report-disposition today-report-disposition--${action.disposition}`}>
              {dispositionLabels[action.disposition] || action.disposition}
            </span>
            <span className={isDone ? "today-action-title--done" : undefined}>
              {action.description}
            </span>
          </div>
          <p className="today-report-action-row__meta">
            {!compact && (
              <span>来源：{action.email_live?.subject || `邮件 #${action.mail_index}`}</span>
            )}
            {action.deadline && (
              <span className="today-report-deadline-text">
                {!compact ? " · " : ""}截止 {action.deadline}
              </span>
            )}
            {live && (
              <span>
                {(!compact || action.deadline) ? " · " : ""}
                {live.status === "done"
                  ? "已完成"
                  : live.status === "skipped"
                    ? "已跳过"
                    : isPlannedToday
                      ? "已安排今天"
                      : "待完成"}
              </span>
            )}
          </p>
        </div>

        <div className="today-report-action-row__controls">
          {action.disposition === "create" && live && live.status === "pending" && (
            <>
              <button
                type="button"
                className="btn btn-xs btn-primary"
                disabled={busy || Boolean(mutatingKey)}
                onClick={() =>
                  void runMutation(
                    `complete:${live.id}`,
                    () => onCompleteAction(live.id, live.version),
                    { text: "已完成待办", undoable: true },
                  )
                }
              >
                完成
              </button>
              {!isPlannedToday && (
                <button
                  type="button"
                  className="btn btn-xs btn-secondary"
                  disabled={busy || Boolean(mutatingKey)}
                  onClick={() =>
                    void runMutation(
                      `plan:${live.id}`,
                      () => onPlanActionToday(live.id, live.version),
                      { text: "已安排今天" },
                    )
                  }
                >
                  + 今天
                </button>
              )}
            </>
          )}
          {action.disposition === "suggest" && (
            live ? (
              <span className="today-report-badge today-report-badge--success">✓ 已转待办</span>
            ) : action.email_live?.exists ? (
              <button
                type="button"
                className="btn btn-xs btn-primary"
                disabled={busy || Boolean(mutatingKey)}
                onClick={() =>
                  void runMutation(
                    `adopt:${action.index}`,
                    () => onAdoptSuggestion(action.mail_index, action),
                    { text: "已采纳为待办" },
                  )
                }
              >
                + 采纳为待办
              </button>
            ) : null
          )}
          {action.disposition === "relate" && (
            <>
              {live && live.status === "pending" && (
                <>
                  <button
                    type="button"
                    className="btn btn-xs btn-primary"
                    disabled={busy || Boolean(mutatingKey)}
                    onClick={() =>
                      void runMutation(
                        `complete:${live.id}`,
                        () => onCompleteAction(live.id, live.version),
                        { text: "已完成待办", undoable: true },
                      )
                    }
                  >
                    完成
                  </button>
                  {!isPlannedToday && (
                    <button
                      type="button"
                      className="btn btn-xs btn-secondary"
                      disabled={busy || Boolean(mutatingKey)}
                      onClick={() =>
                        void runMutation(
                          `plan:${live.id}`,
                          () => onPlanActionToday(live.id, live.version),
                          { text: "已安排今天" },
                        )
                      }
                    >
                      + 今天
                    </button>
                  )}
                </>
              )}
              {onOpenActions && (
                <button
                  type="button"
                  className="btn btn-xs btn-secondary"
                  onClick={() => {
                    onOpenActions(action.mail_index);
                    onClose();
                  }}
                >
                  查看待办
                </button>
              )}
            </>
          )}
          {action.disposition === "needs_evidence" && action.email_live?.exists && (
            <button
              type="button"
              className="btn btn-xs btn-secondary"
              onClick={() => {
                onOpenEmail(action.mail_index);
                onClose();
              }}
            >
              查看原邮件
            </button>
          )}
        </div>
      </div>
    );
  };

  const renderPriorityCard = (item: DailyReportPriorityItem) => {
    const live = item.email_live;
    const clearState = getPriorityClearState(item);
    const isHandled = clearState !== null;
    const isExpanded = expandedMailIds.has(item.mail_index);
    const isFocused = focusedMailId === item.mail_index;
    const isTrackingFormOpen = trackEmailId === item.mail_index;
    const displaySubject = live.subject || item.subject || `邮件 #${item.mail_index}`;
    const sender = live.from_name || live.from_addr || "未知发件人";
    const linkedActions = actionsByMailIndex.get(item.mail_index) ?? [];
    const pendingSuggestions = linkedActions.filter((a) => a.disposition === "suggest" && !a.live_action);
    const earliestDeadline = linkedActions.find((a) => a.deadline)?.deadline ?? null;
    const takeaway = getCardTakeaway(item);
    const hasRisk = Boolean(item.risk?.trim());
    const hasGaps = Array.isArray(item.evidence_gaps) && item.evidence_gaps.length > 0;

    return (
      <article
        key={item.mail_index}
        data-mail-index={item.mail_index}
        className={[
          "today-report-card",
          `today-report-card--${item.level.toLowerCase()}`,
          isHandled ? "today-report-card--handled" : "",
          isExpanded ? "today-report-card--expanded" : "today-report-card--collapsed",
          isFocused ? "today-report-card--focused" : "",
        ].filter(Boolean).join(" ")}
      >
        <div
          className="today-report-card__summary"
          onClick={() => toggleExpandCard(item.mail_index)}
        >
          <div className="today-report-card__head">
            <div className="today-report-card__title-row">
              <span className={`today-report-level today-report-level--${item.level.toLowerCase()}`}>
                {formatPriorityLabel(item.level)}
              </span>
              <h3 className="today-report-card__subject">{displaySubject}</h3>
            </div>
            <div
              className="today-report-card__quick-bar"
              onClick={(e) => e.stopPropagation()}
            >
              {live.exists && !isHandled && (
                <>
                  <button
                    type="button"
                    className="btn btn-xs btn-ghost today-report-quick-btn"
                    disabled={busy || Boolean(mutatingKey)}
                    title="标为已处理 (E)"
                    onClick={() =>
                      void runMutation(
                        `triage:${item.mail_index}`,
                        () => onTriageEmail(item.mail_index, "handled", {
                          subject: displaySubject,
                          triage_version: live.triage_version,
                        }),
                        { text: "已标为已处理", undoable: true },
                      )
                    }
                  >
                    ✓ 已处理
                  </button>
                  <TodaySnoozeMenu
                    compact
                    label="推迟"
                    defaultOpen={snoozeOpenMailId === item.mail_index}
                    onOpenChange={(open) =>
                      setSnoozeOpenMailId((prev) =>
                        open ? item.mail_index : prev === item.mail_index ? null : prev,
                      )
                    }
                    disabled={busy || Boolean(mutatingKey)}
                    onSelectSnooze={(untilIso) =>
                      runMutation(`snooze:${item.mail_index}`, () =>
                        onTriageEmail(item.mail_index, "snoozed", {
                          subject: displaySubject,
                          triage_version: live.triage_version,
                          untilIso,
                        }),
                      )
                    }
                  />
                </>
              )}
              {isHandled && (
                <span className="today-report-badge today-report-badge--success">
                  {clearState === "actions_cleared" ? "待办已清" : "已处理"}
                </span>
              )}
              {!isHandled && live.triage_state === "snoozed" && (
                <span className="today-report-badge today-report-badge--warning">
                  {triageStateLabels.snoozed}
                </span>
              )}
              {!live.exists && (
                <span className="today-report-badge today-report-badge--neutral">原邮件已移除</span>
              )}
              <button
                type="button"
                className="today-report-expand-btn"
                aria-expanded={isExpanded}
                aria-label={isExpanded ? "收起详情" : "展开详情"}
                onClick={() => toggleExpandCard(item.mail_index)}
              >
                <UiIcon
                  name="chevron-down"
                  size={14}
                  className={isExpanded ? "today-report-chevron--open" : undefined}
                />
              </button>
            </div>
          </div>

          <div className="today-report-card__subline">
            <span className="today-report-card__sender">{sender}</span>
            {live.date && <span className="today-report-card__date">· {formatFocusDate(live.date)}</span>}
            {live.reply_status === "replied" && (
              <span className="today-report-mini-tag today-report-mini-tag--success">已回复</span>
            )}
            {earliestDeadline && (
              <span className="today-report-mini-tag today-report-mini-tag--deadline">
                <UiIcon name="clock" size={11} />
                截止 {earliestDeadline}
              </span>
            )}
            {pendingSuggestions.length > 0 && (
              <span className="today-report-mini-tag today-report-mini-tag--action">
                {pendingSuggestions.length} 条建议待办
              </span>
            )}
            {hasRisk && (
              <span className="today-report-mini-tag today-report-mini-tag--danger" title={item.risk}>
                <UiIcon name="alert-triangle" size={11} />
                含风险
              </span>
            )}
            {hasGaps && (
              <span className="today-report-mini-tag today-report-mini-tag--muted" title={item.evidence_gaps?.join("；")}>
                <UiIcon name="paperclip" size={11} />
                附件待核
              </span>
            )}
          </div>

          {!isExpanded && takeaway && (
            <p className="today-report-card__takeaway">{takeaway}</p>
          )}
        </div>

        {isExpanded && (
          <div className="today-report-card__details">
            {Array.isArray(item.facts) && item.facts.length > 0 && (
              <ul className="today-report-card__facts">
                {item.facts.map((fact, idx) => (
                  <li key={idx}>{fact}</li>
                ))}
              </ul>
            )}

            {item.interpretation && (
              <p className="today-report-card__interpretation">{item.interpretation}</p>
            )}

            {item.risk && (
              <div className="today-report-card__risk" role="note">
                <UiIcon name="alert-triangle" size={13} />
                <span>风险提示：{item.risk}</span>
              </div>
            )}

            {hasGaps && (
              <p className="today-report-card__gaps">
                <UiIcon name="paperclip" size={12} />
                <span>部分材料未完整解析：{item.evidence_gaps?.join("；")}</span>
              </p>
            )}

            {linkedActions.length > 0 && (
              <div className="today-report-card__linked-actions">
                <span className="today-report-card__linked-label">关联行动与建议</span>
                {linkedActions.map((action) => renderActionRow(action, true))}
              </div>
            )}

            {live.exists && (
              <div className="today-report-card__actions">
                <button
                  type="button"
                  className="btn btn-xs btn-primary"
                  disabled={busy || Boolean(mutatingKey)}
                  onClick={() => {
                    onReplyEmail(item.mail_index);
                    onClose();
                  }}
                >
                  回复邮件
                </button>
                <button
                  type="button"
                  className="btn btn-xs btn-secondary"
                  onClick={() => {
                    onOpenEmail(item.mail_index);
                    onClose();
                  }}
                >
                  查看原邮件
                </button>
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  disabled={busy || Boolean(mutatingKey)}
                  onClick={() => setTrackEmailId((prev) => (prev === item.mail_index ? null : item.mail_index))}
                >
                  {isTrackingFormOpen ? "收起跟踪" : "+ 跟踪进展"}
                </button>
              </div>
            )}

            {isTrackingFormOpen && live.exists && (
              <div className="today-report-card__track-wrap">
                <TrackProgressForm
                  defaultTitle={displaySubject}
                  defaultWaitingOn={sender}
                  defaultPriority={item.level}
                  emailIds={[item.mail_index]}
                  threadIds={live.thread_id ? [live.thread_id] : []}
                  submitting={Boolean(mutatingKey)}
                  onCancel={() => setTrackEmailId(null)}
                  onSubmit={async (payload) => {
                    await runMutation(`track:${item.mail_index}`, async () => {
                      await onTrackProgress(payload);
                      setTrackEmailId(null);
                    });
                  }}
                />
              </div>
            )}
          </div>
        )}
      </article>
    );
  };

  const displayTitle = detail?.title
    || (markdownMode && fallbackReport?.title)
    || `${cstToday} 晨间日报`;
  const shortDate = formatShortDateLabel(detail?.report_date || (markdownMode ? fallbackDate : cstToday));

  return (
    <div
      className="today-plan-backdrop"
      role="presentation"
      onClick={onClose}
    >
      <div
        ref={drawerRef}
        className="today-plan-drawer today-plan-drawer--report today-daily-report-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={scheduleOpen ? "日报定时设置" : detail ? "晨报工作台" : "最新日报预览"}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        {scheduleOpen && (
          <div className="today-report-drawer__settings">
            <header className="today-report-settings-header">
              <div className="today-report-settings-header__left">
                <button type="button" className="btn btn-sm btn-ghost" autoFocus onClick={returnToReport}>
                  <UiIcon name="chevron-down" size={14} style={{ transform: "rotate(90deg)" }} />
                  <span>返回晨报</span>
                </button>
                <h2>晨间日报定时设置</h2>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={onClose}
                aria-label="关闭定时设置"
              >
                关闭
              </button>
            </header>
            <DailyScheduleGuide
              initialExpanded
              todayReportAvailable={loading || error ? undefined : todayAvailable}
              onViewReport={viewTodayReport}
            />
          </div>
        )}

        <div className="today-report-drawer__reading" hidden={scheduleOpen}>
          {onSwitchToPlan && (
            <nav className="today-drawer-tabs" role="tablist" aria-label="晨报与规划切换">
              <button
                type="button"
                role="tab"
                aria-selected={true}
                className="today-drawer-tab today-drawer-tab--active"
              >
                <span>晨报重点</span>
                {(detail?.progress.unhandled_priority_count ?? 0) > 0 && (
                  <span className="today-drawer-tab__count">{detail?.progress.unhandled_priority_count}</span>
                )}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={false}
                className="today-drawer-tab"
                onClick={onSwitchToPlan}
              >
                <span>规划今天</span>
              </button>
            </nav>
          )}
          <header className="today-report-header">
            <div className="today-report-header__left">
              <div className="today-report-header__title-wrap">
                <h2>{shortDate ? `${shortDate} 晨报` : displayTitle}</h2>
                {(isHistoricalDetail || isHistoricalMarkdown) && (detail?.report_date || fallbackDate) && (
                  <span className="today-report-badge today-report-badge--warning">
                    历史归档 · {detail?.report_date || fallbackDate}
                  </span>
                )}
                {!detail && !markdownMode && !loading && !error && (
                  <span className="today-report-badge today-report-badge--neutral">
                    今日暂未生成
                  </span>
                )}
              </div>

              {showHistorySelect && (
                <div className="today-report-header__history">
                  <label className="sr-only" htmlFor="today-report-history-select">切换历史晨报</label>
                  <select
                    id="today-report-history-select"
                    className="today-report-history-select"
                    value={selectedRunId ?? ""}
                    onChange={(e) => {
                      const nextRunId = e.target.value || null;
                      setMarkdownMode(false);
                      setMarkdownError(null);
                      resetReadingUiState();
                      selectedRunIdRef.current = nextRunId;
                      setSelectedRunId(nextRunId);
                      if (nextRunId) {
                        detailAbortRef.current?.abort();
                        const controller = new AbortController();
                        detailAbortRef.current = controller;
                        void loadReportDetailOnly(nextRunId, controller.signal);
                      } else {
                        setDetail(null);
                      }
                    }}
                  >
                    {!hasTodayReport && (
                      <option value="">今日暂未生成（{cstToday}）</option>
                    )}
                    {reports.map((item) => (
                      <option key={item.run_id} value={item.run_id}>
                        {item.report_date}
                        {item.progress.unhandled_priority_count > 0
                          ? ` · 余 ${item.progress.unhandled_priority_count} 项`
                          : " · 已清零"}
                        {item.reviewed_at ? "" : " (未阅)"}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>

            <div className="today-report-header__right">
              {detail && priorityTotal > 0 && !markdownMode && (
                <div
                  className={`today-report-progress-pill${isAllCleared ? " today-report-progress-pill--done" : ""}`}
                  title={`重点邮件已处置 ${priorityHandled}/${priorityTotal}`}
                >
                  <span className="today-report-progress-pill__track" aria-hidden="true">
                    <span className="today-report-progress-pill__fill" style={{ width: `${priorityPct}%` }} />
                  </span>
                  <span>
                    {isAllCleared ? "✓ 重点已清" : `${priorityHandled}/${priorityTotal}`}
                  </span>
                </div>
              )}

              {markdownMode && detail && (
                <button
                  type="button"
                  className="btn btn-xs btn-secondary"
                  onClick={() => setMarkdownMode(false)}
                >
                  返回结构化视图
                </button>
              )}

              {reports.length === 0 && !detail && markdownMode && (
                <button
                  type="button"
                  className="btn btn-xs btn-secondary"
                  onClick={() => {
                    setMarkdownMode(false);
                    setMarkdownError(null);
                  }}
                >
                  返回说明
                </button>
              )}

              <div className="today-report-more-wrap" ref={moreMenuRef}>
                <button
                  type="button"
                  ref={scheduleTrigger}
                  className="btn btn-icon btn-ghost today-report-more-trigger"
                  aria-label="更多选项"
                  aria-expanded={moreMenuOpen}
                  title="定时设置、Markdown 与状态"
                  onClick={() => setMoreMenuOpen((prev) => !prev)}
                >
                  <UiIcon name="more-horizontal" size={16} />
                </button>
                {moreMenuOpen && (
                  <div className="today-report-more-menu" role="menu">
                    <button
                      type="button"
                      role="menuitem"
                      className="today-report-more-item"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        setScheduleOpen(true);
                      }}
                    >
                      <UiIcon name="clock" size={13} />
                      <span>定时设置</span>
                    </button>
                    {detail && mdLocation && (
                      <button
                        type="button"
                        role="menuitem"
                        className="today-report-more-item"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          const next = !markdownMode;
                          setMarkdownMode(next);
                          if (next && (!markdownCache || markdownCache.key !== mdKey) && !markdownLoading) {
                            void loadMarkdown(mdLocation.file_root, mdLocation.file_path);
                          }
                        }}
                      >
                        <UiIcon name="file-text" size={13} />
                        <span>{markdownMode ? "返回结构化视图" : "查看 Markdown"}</span>
                      </button>
                    )}
                    {detail && (
                      <button
                        type="button"
                        role="menuitem"
                        className={`today-report-more-item today-report-reviewed-btn${detail.reviewed_at ? " today-report-reviewed-btn--done" : ""}`}
                        disabled={Boolean(mutatingKey)}
                        onClick={() => void handleToggleReviewed()}
                      >
                        <UiIcon name="check-circle" size={13} />
                        <span>{detail.reviewed_at ? "✓ 已阅（点击恢复未阅）" : "标为已阅"}</span>
                      </button>
                    )}
                    {deliveryMeta && (
                      <div className="today-report-more-meta">
                        <span>归档状态</span>
                        <span className={`today-report-badge today-report-badge--${deliveryMeta.tone}`}>
                          {deliveryMeta.label}
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={onClose}
                aria-label={detail ? "关闭晨报工作台" : "关闭日报预览"}
              >
                关闭
              </button>
            </div>
          </header>

          {feedbackNote && (
            <div className="today-report-feedback" role="status" aria-live="polite">
              <span>{feedbackNote}</span>
              {feedbackUndoable && onUndo && (
                <button
                  type="button"
                  className="btn btn-xs btn-secondary"
                  disabled={Boolean(mutatingKey)}
                  onClick={() => void runMutation("undo", () => onUndo(), { text: "已撤销上一步操作" })}
                >
                  撤销 (Z)
                </button>
              )}
            </div>
          )}

          {error && (
            <div className="today-inline-error" role="alert">
              <span>{error}</span>
              {!detail && !markdownMode ? (
                <button
                  type="button"
                  className="btn btn-xs btn-secondary"
                  disabled={loading}
                  onClick={() => {
                    detailAbortRef.current?.abort();
                    const controller = new AbortController();
                    detailAbortRef.current = controller;
                    void loadDrawerData(selectedRunIdRef.current, controller.signal);
                  }}
                >
                  重试
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-icon btn-xs btn-ghost"
                  aria-label="关闭错误提示"
                  onClick={() => setError(null)}
                >
                  <UiIcon name="x" size={12} />
                </button>
              )}
            </div>
          )}

          {loading && !detail && !markdownMode ? (
            <p className="today-muted">正在加载晨报数据…</p>
          ) : markdownMode ? (
            markdownLoading ? (
              <p className="today-muted">正在加载日报 Markdown 内容…</p>
            ) : markdownError ? (
              <div className="today-inline-error" role="alert">
                <span>{markdownError}</span>
                {mdLocation && (
                  <button
                    type="button"
                    className="btn btn-xs btn-secondary"
                    onClick={() => void loadMarkdown(mdLocation.file_root, mdLocation.file_path)}
                  >
                    重试
                  </button>
                )}
              </div>
            ) : (
              <>
                {(isHistoricalDetail || isHistoricalMarkdown) && (detail?.report_date || fallbackDate) && (
                  <div className="today-report-archive-notice" role="note">
                    <UiIcon name="calendar" size={14} />
                    <span>
                      当前正在查阅历史归档晨报（{detail?.report_date || fallbackDate}），内容中的「今日」与截止时间表述均基于当日快照。
                    </span>
                  </div>
                )}
                <pre className="today-report-preview-body">{activeMarkdownContent}</pre>
              </>
            )
          ) : detail ? (
            <div className="today-report-drawer__body">
              {isHistoricalDetail && (
                <div className="today-report-archive-notice" role="note">
                  <UiIcon name="calendar" size={14} />
                  <span>
                    当前正在查阅历史归档晨报（{detail.report_date}），摘要中的「今日」与截止时间表述均基于当日快照。
                  </span>
                </div>
              )}

              {/* Compact Collapsible AI Summary Bar */}
              <section className="today-report-brief-bar">
                <button
                  type="button"
                  className="today-report-brief-bar__toggle"
                  aria-expanded={summaryExpanded}
                  onClick={() => setSummaryExpanded((prev) => !prev)}
                >
                  <span className="today-report-brief-bar__lead">
                    <UiIcon name="sparkles" size={13} className="today-report-brief-bar__icon" />
                    <span className="today-report-brief-bar__stats">
                      共 {detail.counts.total} 封（紧急 {detail.counts.p0} / 重要 {detail.counts.p1} / 常规 {detail.counts.p2}）
                    </span>
                    {(detail.signals?.risk_count ?? 0) > 0 && (
                      <span className="today-report-badge today-report-badge--danger">
                        风险 {detail.signals!.risk_count}
                      </span>
                    )}
                    {(detail.signals?.gap_count ?? 0) > 0 && (
                      <span className="today-report-badge today-report-badge--warning">
                        附件待核 {detail.signals!.gap_count}
                      </span>
                    )}
                  </span>
                  <span className="today-report-brief-bar__action">
                    {summaryExpanded ? "收起综述" : "晨报综述"}
                    <UiIcon
                      name="chevron-down"
                      size={13}
                      className={summaryExpanded ? "today-report-chevron--open" : undefined}
                    />
                  </span>
                </button>

                {summaryExpanded && (
                  <div className="today-report-brief-bar__content">
                    {parsedSummary.lead && (
                      <p className="today-report-brief-bar__paragraph">{parsedSummary.lead}</p>
                    )}
                    {parsedSummary.bullets.length > 0 && (
                      <ol className="today-report-brief-bar__list">
                        {parsedSummary.bullets.map((bullet, idx) => (
                          <li key={idx}>{bullet}</li>
                        ))}
                      </ol>
                    )}
                    {parsedSummary.gapsNote && (
                      <p className="today-report-brief-bar__gaps">{parsedSummary.gapsNote}</p>
                    )}
                    {!parsedSummary.lead && parsedSummary.bullets.length === 0 && (
                      <p className="today-muted">暂无晨报摘要</p>
                    )}
                  </div>
                )}
              </section>

              {/* Compact Collapsible Promoted P2 Risk Banner */}
              {promotedRisks.length > 0 && (
                <section
                  className={`today-report-risk-banner${unhandledPromotedRiskCount === 0 ? " today-report-risk-banner--cleared" : ""}`}
                  role="region"
                  aria-label="常规邮件风险提级"
                >
                  <button
                    type="button"
                    className="today-report-risk-banner__toggle"
                    aria-expanded={risksExpanded}
                    onClick={() => setRisksExpanded((prev) => !prev)}
                  >
                    <span className="today-report-risk-banner__lead">
                      <UiIcon name="shield-alert" size={14} />
                      <strong>
                        {unhandledPromotedRiskCount > 0
                          ? `${unhandledPromotedRiskCount} 条风险提级待核查`
                          : `风险提级（${promotedRisks.length} 条均已核查）`}
                      </strong>
                      {!risksExpanded && promotedRisks[0] && (
                        <span className="today-report-risk-banner__preview">
                          {promotedRisks[0].email_live?.subject || promotedRisks[0].subject}
                          {promotedRisks.length > 1 ? ` 等 ${promotedRisks.length} 封` : ""}
                        </span>
                      )}
                    </span>
                    <span className="today-report-risk-banner__action">
                      {risksExpanded ? "收起" : "展开核查"}
                      <UiIcon
                        name="chevron-down"
                        size={13}
                        className={risksExpanded ? "today-report-chevron--open" : undefined}
                      />
                    </span>
                  </button>

                  {risksExpanded && (
                    <div className="today-report-promoted-risks">
                      {promotedRisks.map((item) => {
                        const live = item.email_live;
                        const isRiskHandled = live?.triage_state === "handled" || live?.triage_state === "spam";
                        const displaySubject = live?.subject || item.subject || `邮件 #${item.mail_index}`;
                        return (
                          <div
                            key={`p2-risk:${item.mail_index}`}
                            className={`today-report-promoted-risk${isRiskHandled ? " today-report-promoted-risk--handled" : ""}`}
                          >
                            <div className="today-report-promoted-risk__copy">
                              <div className="today-report-promoted-risk__title">
                                <strong>{displaySubject}</strong>
                                {isRiskHandled && (
                                  <span className="today-report-badge today-report-badge--success">已核查</span>
                                )}
                              </div>
                              {item.risk && <p className="today-report-promoted-risk__reason">{item.risk}</p>}
                            </div>
                            <div className="today-report-promoted-risk__actions">
                              {live?.exists && !isRiskHandled && (
                                <button
                                  type="button"
                                  className="btn btn-xs btn-ghost"
                                  disabled={busy || Boolean(mutatingKey)}
                                  onClick={() =>
                                    void runMutation(
                                      `triage-risk:${item.mail_index}`,
                                      () => onTriageEmail(item.mail_index, "handled", {
                                        subject: displaySubject,
                                        triage_version: live.triage_version,
                                      }),
                                      { text: "已标记风险核查", undoable: true },
                                    )
                                  }
                                >
                                  标记已核查
                                </button>
                              )}
                              {live?.exists && (
                                <button
                                  type="button"
                                  className="btn btn-xs btn-secondary"
                                  onClick={() => {
                                    onOpenEmail(item.mail_index);
                                    onClose();
                                  }}
                                >
                                  查看原邮件
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              )}

              {/* Filter & Triage Toolbar */}
              {(detail.priorities.length > 0 || detail.actions.length > 0) && (
                <div className="today-report-toolbar">
                  <div className="today-report-tabs" role="tablist" aria-label="晨报分诊筛选">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeTab === "all"}
                      className={`today-report-tab${activeTab === "all" ? " today-report-tab--active" : ""}`}
                      onClick={() => setActiveTab("all")}
                    >
                      <span>全部重点</span>
                      <span className="today-report-tab__count">{priorityCounts.all}</span>
                    </button>
                    {priorityCounts.p0 > 0 && (
                      <button
                        type="button"
                        role="tab"
                        aria-selected={activeTab === "p0"}
                        className={`today-report-tab${activeTab === "p0" ? " today-report-tab--active" : ""}`}
                        onClick={() => setActiveTab("p0")}
                      >
                        <span>紧急</span>
                        <span className="today-report-tab__count">{priorityCounts.p0}</span>
                      </button>
                    )}
                    {priorityCounts.p1 > 0 && (
                      <button
                        type="button"
                        role="tab"
                        aria-selected={activeTab === "p1"}
                        className={`today-report-tab${activeTab === "p1" ? " today-report-tab--active" : ""}`}
                        onClick={() => setActiveTab("p1")}
                      >
                        <span>重要</span>
                        <span className="today-report-tab__count">{priorityCounts.p1}</span>
                      </button>
                    )}
                    {detail.actions.length > 0 && (
                      <button
                        type="button"
                        role="tab"
                        aria-selected={activeTab === "actions"}
                        className={`today-report-tab${activeTab === "actions" ? " today-report-tab--active" : ""}`}
                        onClick={() => setActiveTab("actions")}
                      >
                        <span>行动建议</span>
                        <span className="today-report-tab__count">{pendingActionCount}</span>
                      </button>
                    )}
                  </div>

                  {activeTab !== "actions" && priorityCounts.handled > 0 && (
                    <button
                      type="button"
                      className={`today-report-filter-toggle${hideHandled ? " today-report-filter-toggle--active" : ""}`}
                      aria-pressed={hideHandled}
                      onClick={() => setHideHandled((prev) => !prev)}
                    >
                      {hideHandled ? `显示已处理 (${priorityCounts.handled})` : "隐藏已处理"}
                    </button>
                  )}
                </div>
              )}

              {/* Primary Triage Content */}
              {activeTab === "actions" ? (
                <section className="today-report-section">
                  {detail.actions.length === 0 ? (
                    <p className="today-muted">本次晨报无待办或行动建议。</p>
                  ) : (
                    <div className="today-report-action-list">
                      {detail.actions.map((action) => renderActionRow(action, false))}
                    </div>
                  )}
                </section>
              ) : (
                <>
                  <section className="today-report-section">
                    {detail.priorities.length === 0 ? (
                      <p className="today-muted">本次晨报无紧急或重要重点邮件。</p>
                    ) : filteredPriorities.length === 0 ? (
                      <div className="today-report-filtered-empty">
                        <p className="today-muted">当前筛选下已全部处理完毕。</p>
                        <button
                          type="button"
                          className="btn btn-xs btn-secondary"
                          onClick={() => {
                            setActiveTab("all");
                            setHideHandled(false);
                          }}
                        >
                          查看全部重点 ({priorityCounts.all})
                        </button>
                      </div>
                    ) : (
                      <div className="today-report-card-list">
                        {filteredPriorities.map(renderPriorityCard)}
                      </div>
                    )}
                  </section>

                  {activeTab === "all" && standaloneActions.length > 0 && (
                    <section className="today-report-section">
                      <div className="today-report-section__head">
                        <h3>其余行动建议</h3>
                        <span className="today-muted">{standaloneActions.length} 项</span>
                      </div>
                      <div className="today-report-action-list">
                        {standaloneActions.map((action) => renderActionRow(action, false))}
                      </div>
                    </section>
                  )}
                </>
              )}

              {/* Secondary Collapsible Disclosures */}
              {detail.connections.length > 0 && (
                <section className="today-report-section">
                  <details className="today-more-expandable">
                    <summary>跨信关联（{detail.connections.length} 组）</summary>
                    <div className="today-more-content">
                      {detail.connections.map((conn, idx) => (
                        <div key={idx} className="today-report-connection">
                          <p>{conn.description || conn.summary || conn.topic || conn.title || "跨邮件上下文关联"}</p>
                          {conn.linked_emails.length > 0 && (
                            <div className="today-report-connection__links">
                              {conn.linked_emails.map((link) => (
                                <button
                                  key={link.mail_index}
                                  type="button"
                                  className="today-text-button"
                                  disabled={!link.exists}
                                  onClick={() => {
                                    onOpenEmail(link.mail_index);
                                    onClose();
                                  }}
                                >
                                  {link.subject}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </details>
                </section>
              )}

              {detail.other_messages.length > 0 && (
                <section className="today-report-section">
                  <details className="today-more-expandable">
                    <summary>其余常规邮件（{detail.other_messages.length} 封）</summary>
                    <div className="today-more-content">
                      {detail.other_messages.map((item) => (
                        <div key={item.mail_index} className="today-report-p2-row">
                          <div className="today-report-p2-row__copy">
                            <strong>{item.email_live?.subject || item.subject}</strong>
                            {item.interpretation && <p className="today-muted">{item.interpretation}</p>}
                          </div>
                          {item.email_live?.exists && (
                            <button
                              type="button"
                              className="btn btn-xs btn-secondary"
                              onClick={() => {
                                onOpenEmail(item.mail_index);
                                onClose();
                              }}
                            >
                              查看原邮件
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </details>
                </section>
              )}
            </div>
          ) : error ? null : (
            <div className="today-report-empty-card" role="status">
              <div className="today-report-empty-card__icon">
                <UiIcon name="calendar" size={22} />
              </div>
              <h3>今日暂未生成晨间日报</h3>
              <p>
                今天（{cstToday}）的日报生成后会出现在这里。点击下方「定时设置」，按提示在常用 Agent 的聊天框里请它创建或核对定时任务。
              </p>
              <div className="today-report-empty-card__actions">
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={onClose}
                >
                  返回今日聚焦
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  onClick={() => setScheduleOpen(true)}
                >
                  定时设置
                </button>
                {latestHistoricalReport ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-secondary"
                    onClick={() => {
                      setMarkdownMode(false);
                      setMarkdownError(null);
                      resetReadingUiState();
                      selectedRunIdRef.current = latestHistoricalReport.run_id;
                      setSelectedRunId(latestHistoricalReport.run_id);
                      detailAbortRef.current?.abort();
                      const controller = new AbortController();
                      detailAbortRef.current = controller;
                      void loadReportDetailOnly(latestHistoricalReport.run_id, controller.signal);
                    }}
                  >
                    查看最近历史晨报（{latestHistoricalReport.report_date}）
                  </button>
                ) : fallbackReport?.file_root && fallbackReport?.file_path ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-secondary"
                    onClick={() => {
                      setMarkdownMode(true);
                      void loadMarkdown(fallbackReport.file_root!, fallbackReport.file_path!);
                    }}
                  >
                    查看最近历史日报（{fallbackDate || "历史"}）
                  </button>
                ) : null}
              </div>
            </div>
          )}

          <div className="today-report-schedule-strip" data-testid="today-report-schedule-strip">
            <span className="today-report-schedule-strip__copy">
              <UiIcon name="clock" size={13} />
              <span>晨间日报定时任务由本机 Agent 驱动</span>
            </span>
            <button
              type="button"
              className="btn btn-xs btn-secondary"
              onClick={() => setScheduleOpen(true)}
            >
              定时设置
            </button>
          </div>

          {detail && !markdownMode && (activeTab === "actions" || detail.priorities.length > 0) && (
            <footer className="today-report-footer-hints" aria-hidden="true">
              {activeTab !== "actions" && (
                <>
                  <span><kbd className="today-kbd">J</kbd>/<kbd className="today-kbd">K</kbd> 切换</span>
                  <span><kbd className="today-kbd">Enter</kbd> 展开</span>
                  <span><kbd className="today-kbd">E</kbd> 已处理</span>
                  <span><kbd className="today-kbd">H</kbd> 推迟</span>
                </>
              )}
              {onUndo && <span><kbd className="today-kbd">Z</kbd> 撤销</span>}
              <span><kbd className="today-kbd">Esc</kbd> 关闭</span>
            </footer>
          )}
        </div>
      </div>
    </div>
  );
}
