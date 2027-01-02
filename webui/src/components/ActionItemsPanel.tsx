import React, { useEffect, useMemo, useRef, useState } from "react";
import { ActionItem, isSpamEmail, Mail } from "../types";
import { formatThreadDate } from "../thread-view";
import { PriorityBadge } from "./Badge";
import type { HumanComposeLaunch } from "./ComposeMailView";
import { ConfirmModal } from "./ConfirmModal";
import { MailboxPagination } from "./MailboxPagination";
import { FilterPopover, Kbd, PageHeaderPortal, SideDrawer, SubToolbar } from "./ui";
import { UiIcon } from "./ui/SvgIcon";

interface ActionItemsPanelProps {
  onSelectMailById?: (id: number) => void;
  onOpenHumanCompose?: (launch: HumanComposeLaunch) => void;
  onCompleted?: () => void;
  sourceEmailId?: number | null;
  onClearSource?: () => void;
  focusTodoId?: number | null;
  onConsumeFocusTodo?: () => void;
}

type PreviewMail = Mail & {
  from_email?: string;
  text_body?: string;
  html_body?: string;
  body_text?: string;
  body_clean?: string;
  summary?: string;
  to_addr?: string;
};

type BannerMessage = {
  tone: "success" | "warning" | "error";
  text: string;
};

type UndoToastState =
  | {
      kind: "complete";
      item: ActionItem;
      nextVersion?: number;
      text: string;
      tone: "success" | "warning";
    }
  | {
      kind: "plan_today";
      item: ActionItem;
      previousPlannedFor: string | null;
      nextVersion?: number;
      text: string;
      tone: "success" | "warning";
    };

type HorizonBucketKey = "overdue" | "today" | "upcoming";

const HORIZON_LABELS: Record<HorizonBucketKey, string> = {
  overdue: "已逾期",
  today: "今日到期",
  upcoming: "后续跟进",
};

const UNDO_TIMEOUT_MS = 5000;

function stripHtmlToPlainText(html: string | undefined): string {
  if (!html) return "";
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function formatRecipientList(raw: unknown, fallback?: string): string {
  if (Array.isArray(raw)) {
    const cleaned = raw.map((item) => String(item ?? "").trim()).filter(Boolean);
    if (cleaned.length > 0) return cleaned.join("、");
  } else if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          const cleaned = parsed.map((item) => String(item ?? "").trim()).filter(Boolean);
          if (cleaned.length > 0) return cleaned.join("、");
        }
      } catch {
        // Not JSON; fall through to raw text
      }
    }
    return trimmed;
  }
  return fallback?.trim() || "";
}

function getCstDateStr(date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function extractIsoDate(value?: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  if (match) return match[1];
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return getCstDateStr(parsed);
}

function diffDaysFromToday(dateStr: string, todayStr: string): number {
  const [y1, m1, d1] = dateStr.split("-").map(Number);
  const [y2, m2, d2] = todayStr.split("-").map(Number);
  const ms1 = Date.UTC(y1, m1 - 1, d1);
  const ms2 = Date.UTC(y2, m2 - 1, d2);
  return Math.round((ms1 - ms2) / 86_400_000);
}

type MailPreviewState =
  | { kind: "idle" }
  | { kind: "loading"; emailId: number }
  | { kind: "ready"; emailId: number; mail: PreviewMail; threadCount?: number }
  | { kind: "not_found"; emailId: number }
  | { kind: "error"; emailId: number; message: string };

export function ActionItemsPanel({
  onSelectMailById,
  onOpenHumanCompose,
  onCompleted,
  sourceEmailId,
  onClearSource,
  focusTodoId = null,
  onConsumeFocusTodo,
}: ActionItemsPanelProps) {
  const [status, setStatus] = useState<"pending" | "done" | "skipped" | "all">("pending");
  const [reviewHandled, setReviewHandled] = useState(false);
  const [repliedOnly, setRepliedOnly] = useState(false);
  const [priority, setPriority] = useState<"high" | "normal" | "all">("all");
  const [items, setItems] = useState<ActionItem[]>([]);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [loading, setLoading] = useState(false);
  const [banner, setBanner] = useState<BannerMessage | null>(null);
  const [undoToast, setUndoToast] = useState<UndoToastState | null>(null);
  const [undoPaused, setUndoPaused] = useState(false);
  const [busyItemId, setBusyItemId] = useState<number | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkMode, setBulkMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(() => new Set());
  const [focusedItemId, setFocusedItemId] = useState<number | null>(null);
  const [openMenuItemId, setOpenMenuItemId] = useState<number | null>(null);
  const [skipItem, setSkipItem] = useState<ActionItem | null>(null);
  const [deleteItem, setDeleteItem] = useState<ActionItem | null>(null);
  const [previewState, setPreviewState] = useState<MailPreviewState>({ kind: "idle" });
  const loadGeneration = useRef(0);
  const previewGeneration = useRef(0);
  const cardRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const onConsumeFocusTodoRef = useRef(onConsumeFocusTodo);
  onConsumeFocusTodoRef.current = onConsumeFocusTodo;
  const attemptedFocusWidenRef = useRef<number | null>(null);
  const attemptedFocusReloadRef = useRef<number | null>(null);
  const [loadedFilterKey, setLoadedFilterKey] = useState<string | null>(null);
  const currentFilterKey = `${status}|${priority}|${reviewHandled ? 1 : 0}|${repliedOnly ? 1 : 0}|${sourceEmailId ?? ""}`;
  const bannerTimerRef = useRef<number | null>(null);
  const undoTimerRef = useRef<number | null>(null);
  const undoRemainingRef = useRef<number>(UNDO_TIMEOUT_MS);
  const undoStartedAtRef = useRef<number>(0);
  const undoPausedRef = useRef<boolean>(false);

  const clearUndoTimer = () => {
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
  };

  const scheduleUndoDismiss = (delay: number) => {
    clearUndoTimer();
    undoRemainingRef.current = Math.max(0, delay);
    undoStartedAtRef.current = Date.now();
    undoTimerRef.current = window.setTimeout(() => {
      setUndoToast(null);
      undoTimerRef.current = null;
    }, undoRemainingRef.current);
  };

  const pauseUndoTimer = () => {
    if (!undoToast || undoPausedRef.current) return;
    undoPausedRef.current = true;
    setUndoPaused(true);
    const elapsed = Date.now() - undoStartedAtRef.current;
    undoRemainingRef.current = Math.max(1000, undoRemainingRef.current - elapsed);
    clearUndoTimer();
  };

  const resumeUndoTimer = () => {
    if (!undoToast || !undoPausedRef.current) return;
    undoPausedRef.current = false;
    setUndoPaused(false);
    scheduleUndoDismiss(undoRemainingRef.current);
  };

  const showUndoToast = (toast: UndoToastState) => {
    undoPausedRef.current = false;
    setUndoPaused(false);
    setUndoToast(toast);
    scheduleUndoDismiss(UNDO_TIMEOUT_MS);
  };

  const showBanner = (tone: BannerMessage["tone"], text: string) => {
    setBanner({ tone, text });
    if (bannerTimerRef.current !== null) {
      window.clearTimeout(bannerTimerRef.current);
      bannerTimerRef.current = null;
    }
    if (tone === "success") {
      bannerTimerRef.current = window.setTimeout(() => {
        setBanner(null);
        bannerTimerRef.current = null;
      }, 3500);
    }
  };

  useEffect(() => () => {
    if (bannerTimerRef.current !== null) {
      window.clearTimeout(bannerTimerRef.current);
      bannerTimerRef.current = null;
    }
    clearUndoTimer();
  }, []);

  useEffect(() => {
    if (openMenuItemId === null) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(".action-item-card__more-wrap")) return;
      setOpenMenuItemId(null);
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [openMenuItemId]);

  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const paginatedItems = items.slice((page - 1) * pageSize, page * pageSize);

  const cstToday = getCstDateStr();

  const groupedPending = useMemo(() => {
    if (status !== "pending") return null;
    const buckets: Record<HorizonBucketKey, ActionItem[]> = {
      overdue: [],
      today: [],
      upcoming: [],
    };
    for (const item of paginatedItems) {
      const deadlineDate = extractIsoDate(item.deadline);
      const daysDiff = deadlineDate ? diffDaysFromToday(deadlineDate, cstToday) : null;
      const isPlannedToday = Boolean(item.planned_for && item.planned_for <= cstToday);
      if (daysDiff !== null && daysDiff < 0) buckets.overdue.push(item);
      else if (daysDiff === 0 || isPlannedToday) buckets.today.push(item);
      else buckets.upcoming.push(item);
    }
    return (["overdue", "today", "upcoming"] as const)
      .filter((key) => buckets[key].length > 0)
      .map((key) => ({ key, label: HORIZON_LABELS[key], items: buckets[key] }));
  }, [status, paginatedItems, cstToday]);

  const displayedItems = useMemo(
    () => (groupedPending ? groupedPending.flatMap((group) => group.items) : paginatedItems),
    [groupedPending, paginatedItems],
  );

  useEffect(() => {
    if (page > totalPages) {
      setPage(totalPages);
    }
  }, [page, totalPages]);

  useEffect(() => {
    setPage(1);
    setBanner(null);
    setBulkMode(false);
    setSelectedIds(new Set());
    setOpenMenuItemId(null);
    setFocusedItemId(null);
  }, [status, priority, reviewHandled, repliedOnly, sourceEmailId]);

  const loadItems = () => {
    const generation = ++loadGeneration.current;
    const keyAtRequest = currentFilterKey;
    setLoading(true);
    fetch(`/api/action-items?status=${status}&priority=${priority}${repliedOnly ? "&replied_only=true" : reviewHandled ? "&source_triage=handled" : ""}${sourceEmailId ? `&email_id=${sourceEmailId}` : ""}`)
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || "无法加载行动项");
        return data as { items: ActionItem[] };
      })
      .then((data) => {
        if (generation !== loadGeneration.current) return;
        setItems(data.items || []);
        setLoadedFilterKey(keyAtRequest);
        setLoading(false);
      })
      .catch((error: unknown) => {
        if (generation !== loadGeneration.current) return;
        showBanner("error", error instanceof Error ? error.message : "无法加载行动项");
        setLoadedFilterKey(keyAtRequest);
        setLoading(false);
      });
  };

  useEffect(() => {
    loadItems();
    return () => { loadGeneration.current++; };
  }, [status, priority, reviewHandled, repliedOnly, sourceEmailId]);

  useEffect(() => {
    if (focusTodoId == null) {
      attemptedFocusWidenRef.current = null;
      attemptedFocusReloadRef.current = null;
      return;
    }
    if (loading || loadedFilterKey !== currentFilterKey) return;

    const idx = items.findIndex((item) => item.id === focusTodoId);
    if (idx === -1) {
      if (attemptedFocusReloadRef.current !== focusTodoId) {
        attemptedFocusReloadRef.current = focusTodoId;
        setLoadedFilterKey(null);
        loadItems();
        return;
      }
      if (
        attemptedFocusWidenRef.current !== focusTodoId
        && (status !== "all" || priority !== "all" || reviewHandled || repliedOnly)
      ) {
        attemptedFocusWidenRef.current = focusTodoId;
        if (status !== "all") setStatus("all");
        if (priority !== "all") setPriority("all");
        if (reviewHandled) setReviewHandled(false);
        if (repliedOnly) setRepliedOnly(false);
        return;
      }
      attemptedFocusWidenRef.current = null;
      attemptedFocusReloadRef.current = null;
      showBanner("warning", "该关联待办已不存在");
      onConsumeFocusTodoRef.current?.();
      return;
    }

    const targetPage = Math.floor(idx / pageSize) + 1;
    if (page !== targetPage) {
      setPage(targetPage);
      return;
    }

    setFocusedItemId(focusTodoId);
    cardRefs.current.get(focusTodoId)?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    attemptedFocusWidenRef.current = null;
    attemptedFocusReloadRef.current = null;
    onConsumeFocusTodoRef.current?.();
  }, [
    focusTodoId,
    loading,
    loadedFilterKey,
    currentFilterKey,
    items,
    page,
    pageSize,
    status,
    priority,
    reviewHandled,
    repliedOnly,
  ]);

  const openSourcePreview = (emailId: number) => {
    const generation = ++previewGeneration.current;
    setPreviewState({ kind: "loading", emailId });
    fetch(`/api/emails/${emailId}`)
      .then(async (response) => {
        if (response.status === 404) {
          if (generation !== previewGeneration.current) return;
          setPreviewState({ kind: "not_found", emailId });
          return;
        }
        const data = await response.json();
        if (!response.ok) throw new Error(data?.message || "无法读取来源邮件");
        const mail = (data?.email ?? data) as PreviewMail | undefined;
        if (generation !== previewGeneration.current) return;
        if (!mail || typeof mail.id !== "number") {
          setPreviewState({ kind: "not_found", emailId });
          return;
        }
        setPreviewState({ kind: "ready", emailId, mail });
        void fetch(`/api/emails/${emailId}/thread`)
          .then(async (threadRes) => {
            if (!threadRes?.ok) return;
            const threadData = await threadRes.json() as { count?: unknown };
            if (generation !== previewGeneration.current) return;
            if (typeof threadData?.count === "number" && threadData.count > 1) {
              setPreviewState((prev) =>
                prev.kind === "ready" && prev.emailId === emailId
                  ? { ...prev, threadCount: threadData.count as number }
                  : prev,
              );
            }
          })
          .catch(() => {
            // Optional enrichment only; ignore missing or offline thread count.
          });
      })
      .catch((error: unknown) => {
        if (generation !== previewGeneration.current) return;
        setPreviewState({
          kind: "error",
          emailId,
          message: error instanceof Error ? error.message : "无法读取来源邮件",
        });
      });
  };

  const closeSourcePreview = () => {
    previewGeneration.current += 1;
    setPreviewState({ kind: "idle" });
  };

  const completeItem = async (target: ActionItem) => {
    if (busyItemId !== null || bulkBusy) return;
    setOpenMenuItemId(null);
    setBusyItemId(target.id);
    try {
      const response = await fetch(`/api/action-items/${target.id}/complete`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
        body: JSON.stringify({ version: target.version }),
      });
      const result = await response.json();
      if (response.status === 409) {
        showBanner("warning", "待办已在其他页面修改，已刷新，请核对后重试。");
        loadItems();
        return;
      }
      if (!response.ok) throw new Error(result.message || "行动项完成失败");
      const nextVersion = typeof result?.actionItem?.version === "number"
        ? result.actionItem.version
        : typeof result?.item?.version === "number"
          ? result.item.version
          : typeof result?.version === "number"
            ? result.version
            : typeof target.version === "number"
              ? target.version + 1
              : undefined;
      const toastText = result.warning
        ? String(result.warning)
        : target.feishu_linked
          ? "已完成本地待办（飞书任务不会自动联动）"
          : "行动项已完成";
      showUndoToast({
        kind: "complete",
        item: target,
        nextVersion,
        text: toastText,
        tone: result.warning ? "warning" : "success",
      });
      setSelectedIds((prev) => {
        if (!prev.has(target.id)) return prev;
        const next = new Set(prev);
        next.delete(target.id);
        return next;
      });
      loadItems();
      onCompleted?.();
    } catch (error: unknown) {
      showBanner("error", error instanceof Error ? error.message : "行动项完成失败");
    } finally {
      setBusyItemId(null);
    }
  };

  const undoComplete = async () => {
    if (!undoToast || busyItemId !== null || bulkBusy) return;
    const target = undoToast;
    clearUndoTimer();
    setUndoToast(null);
    setBusyItemId(target.item.id);
    try {
      const payload: { status?: "pending"; planned_for?: string | null; version?: number } =
        target.kind === "plan_today"
          ? { planned_for: target.previousPlannedFor }
          : { status: "pending" };
      if (target.nextVersion !== undefined) payload.version = target.nextVersion;
      const response = await fetch(`/api/action-items/${target.item.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
        body: JSON.stringify(payload),
      });
      const result = await response.json();
      if (response.status === 409) {
        showBanner("warning", "待办已在其他页面修改，已刷新，请核对后重试。");
        loadItems();
        return;
      }
      if (!response.ok) throw new Error(result.message || (target.kind === "plan_today" ? "撤销安排失败" : "撤销完成失败"));
      showBanner("success", target.kind === "plan_today" ? "已撤销安排今天" : "已撤销完成，恢复为待处理");
      loadItems();
      onCompleted?.();
    } catch (error: unknown) {
      showBanner("error", error instanceof Error ? error.message : (target.kind === "plan_today" ? "撤销安排失败" : "撤销完成失败"));
    } finally {
      setBusyItemId(null);
    }
  };

  const updateReviewItem = async (
    item: ActionItem,
    change: { status?: "skipped" | "pending"; planned_for?: string },
    text: string,
    undoKind?: "plan_today",
  ) => {
    if (busyItemId !== null || bulkBusy) return;
    setBusyItemId(item.id);
    try {
      const response = await fetch(`/api/action-items/${item.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
        body: JSON.stringify({ ...change, version: item.version }),
      });
      const result = await response.json();
      if (response.status === 409) {
        showBanner("warning", "待办已在其他页面修改，已刷新，请核对后重试。");
        loadItems();
        return;
      }
      if (!response.ok) throw new Error(result.message || "待办更新失败");
      if (undoKind === "plan_today") {
        const nextVersion = typeof result?.actionItem?.version === "number"
          ? result.actionItem.version
          : typeof result?.item?.version === "number"
            ? result.item.version
            : typeof result?.version === "number"
              ? result.version
              : typeof item.version === "number"
                ? item.version + 1
                : undefined;
        showUndoToast({
          kind: "plan_today",
          item,
          previousPlannedFor: item.planned_for ?? null,
          nextVersion,
          text,
          tone: "success",
        });
      } else {
        showBanner("success", text);
      }
      loadItems();
      onCompleted?.();
    } catch (error) {
      showBanner("error", error instanceof Error ? error.message : "待办更新失败");
    } finally {
      setBusyItemId(null);
    }
  };

  const planReviewItem = (item: ActionItem) => {
    const date = getCstDateStr();
    void updateReviewItem(item, { planned_for: date }, "已安排今天，待办仍保持未完成", "plan_today");
  };

  const runBulkPatch = async (change: { planned_for?: string; status?: "skipped" }, label: string) => {
    const targets = items.filter((item) => selectedIds.has(item.id));
    if (targets.length === 0 || bulkBusy || busyItemId !== null) return;
    setBulkBusy(true);
    let succeeded = 0;
    let conflicts = 0;
    try {
      for (const item of targets) {
        const response = await fetch(`/api/action-items/${item.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json", "x-zymail-ui": "1" },
          body: JSON.stringify({ ...change, version: item.version }),
        });
        if (response.status === 409) {
          conflicts += 1;
          continue;
        }
        if (response.ok) succeeded += 1;
      }
      setSelectedIds(new Set());
      setBulkMode(false);
      if (conflicts > 0) {
        showBanner("warning", `已${label} ${succeeded} 项，${conflicts} 项因版本冲突已跳过并刷新。`);
      } else {
        showBanner("success", `已${label} ${succeeded} 项`);
      }
      loadItems();
      onCompleted?.();
    } catch (error: unknown) {
      showBanner("error", error instanceof Error ? error.message : `批量${label}失败`);
    } finally {
      setBulkBusy(false);
    }
  };

  const toggleSelectItem = (id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleDelete = async () => {
    if (!deleteItem || busyItemId !== null || bulkBusy) return;
    const target = deleteItem;
    setDeleteItem(null);
    setBusyItemId(target.id);
    try {
      const response = await fetch(`/api/action-items/${target.id}`, {
        method: "DELETE",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
        body: JSON.stringify({ version: target.version }),
      });
      const result = await response.json();
      if (response.status === 409) {
        showBanner("warning", "待办已在其他页面修改，已刷新，请核对后重试。");
        loadItems();
        return;
      }
      if (!response.ok) throw new Error(result.message || "删除行动项失败");
      showBanner("success", "行动项已删除");
      loadItems();
      onCompleted?.();
    } catch (error: unknown) {
      showBanner("error", error instanceof Error ? error.message : "删除行动项失败");
    } finally {
      setBusyItemId(null);
    }
  };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      const isEditable = Boolean(
        target
        && (target.tagName === "INPUT"
          || target.tagName === "TEXTAREA"
          || target.tagName === "SELECT"
          || target.isContentEditable),
      );
      if (event.key === "Escape" && openMenuItemId !== null) {
        event.preventDefault();
        setOpenMenuItemId(null);
        return;
      }
      if (
        undoToast !== null
        && (event.metaKey || event.ctrlKey)
        && !event.shiftKey
        && !event.altKey
        && event.key.toLowerCase() === "z"
        && !isEditable
        && !skipItem
        && !deleteItem
        && !target?.closest('[role="dialog"], dialog[open]')
      ) {
        event.preventDefault();
        void undoComplete();
        return;
      }
      if (
        event.defaultPrevented
        || event.metaKey
        || event.ctrlKey
        || event.altKey
        || skipItem
        || deleteItem
        || previewState.kind !== "idle"
        || target?.closest('[role="dialog"], dialog[open]')
      ) {
        return;
      }
      if (isEditable) {
        return;
      }
      if (displayedItems.length === 0) return;

      const currentIdx = displayedItems.findIndex((item) => item.id === focusedItemId);
      if (event.key === "j" || event.key === "ArrowDown") {
        event.preventDefault();
        const nextIdx = currentIdx < 0 ? 0 : Math.min(displayedItems.length - 1, currentIdx + 1);
        setFocusedItemId(displayedItems[nextIdx].id);
        return;
      }
      if (event.key === "k" || event.key === "ArrowUp") {
        event.preventDefault();
        const prevIdx = currentIdx < 0 ? 0 : Math.max(0, currentIdx - 1);
        setFocusedItemId(displayedItems[prevIdx].id);
        return;
      }
      const focused = currentIdx >= 0 ? displayedItems[currentIdx] : null;
      if (!focused) return;

      if (event.key === "e" && focused.status === "pending") {
        event.preventDefault();
        void completeItem(focused);
      } else if (event.key === "t" && focused.status === "pending") {
        event.preventDefault();
        planReviewItem(focused);
      } else if (event.key === "x") {
        event.preventDefault();
        setBulkMode(true);
        toggleSelectItem(focused.id);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  });

  const activeFilterCount = (priority !== "all" ? 1 : 0);
  const hasNarrowFilter = reviewHandled || repliedOnly || priority !== "all" || Boolean(sourceEmailId) || status !== "all";
  const showBulkBar = bulkMode || selectedIds.size > 0;

  const resetAllFilters = () => {
    setStatus("pending");
    setReviewHandled(false);
    setRepliedOnly(false);
    setPriority("all");
    if (sourceEmailId && onClearSource) onClearSource();
  };

  const headerLeading = (
    <div className="action-items-topbar-leading ui-header-leading">
      <h1 className="action-items-title ui-header-title">行动项</h1>
      <span className="ui-header-pill action-items-count" title="邮件已处理不等于待办已完成">
        共 {items.length} 项
      </span>
      {sourceEmailId && (
        <>
          <span className="ui-header-pill">已按邮件 #{sourceEmailId} 筛选</span>
          <button type="button" className="btn btn-sm btn-secondary" onClick={onClearSource}>查看全部待办</button>
        </>
      )}
    </div>
  );

  const headerTrailing = (
    <button
      type="button"
      className="btn btn-sm btn-secondary action-items-refresh-btn"
      onClick={loadItems}
      disabled={loading}
      title="刷新待办"
      aria-label="刷新待办"
    >
      <svg
        className={`action-items-refresh-icon${loading ? " spin-icon" : ""}`}
        viewBox="0 0 24 24"
        width="14"
        height="14"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        aria-hidden="true"
      >
        <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
        <path d="M3 3v5h5" />
        <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
        <path d="M16 16h5v5" />
      </svg>
      <span>刷新</span>
    </button>
  );

  const previewOpen = previewState.kind !== "idle";
  const previewEmailId = previewState.kind === "idle" ? null : previewState.emailId;

  return (
    <section className="action-items-container">
      <PageHeaderPortal
        leading={headerLeading}
        trailing={headerTrailing}
        className="action-items-header"
      />

      <SubToolbar
        className="action-items-subtoolbar"
        leading={(
          <div className="action-items-filters" role="group" aria-label="行动项筛选">
            <fieldset className="action-items-status-control">
              <legend className="sr-only">行动项状态</legend>
              {([
                { value: "pending", label: "待处理" },
                { value: "done", label: "已完成" },
                { value: "skipped", label: "已跳过" },
                { value: "all", label: "全部" },
              ] as const).map((option) => (
                <label
                  key={option.value}
                  className={`action-items-status-option${status === option.value ? " action-items-status-option--active" : ""}`}
                >
                  <input
                    type="radio"
                    name="action-items-status"
                    value={option.value}
                    checked={status === option.value}
                    onChange={() => {
                      setStatus(option.value);
                      if (option.value !== "pending") {
                        setReviewHandled(false);
                        setRepliedOnly(false);
                      }
                    }}
                  />
                  <span>{option.label}</span>
                </label>
              ))}
            </fieldset>

            <button
              type="button"
              className={`action-items-filter-toggle${reviewHandled ? " action-items-filter-toggle--active" : ""}`}
              aria-label="只看邮件已处理、待办仍未完成"
              aria-pressed={reviewHandled}
              aria-describedby="action-items-review-hint"
              title="只看邮件已处理、待办仍未完成"
              onClick={() => {
                const next = !reviewHandled;
                setReviewHandled(next);
                if (next) {
                  setStatus("pending");
                  setRepliedOnly(false);
                }
              }}
            >
              <span className="action-items-filter-toggle__indicator" aria-hidden="true">
                {reviewHandled ? "✓" : ""}
              </span>
              <span>遗留待办</span>
            </button>

            <button
              type="button"
              className={`action-items-filter-toggle${repliedOnly ? " action-items-filter-toggle--active" : ""}`}
              aria-label="只看已回复、待办仍未完成"
              aria-pressed={repliedOnly}
              aria-describedby="action-items-replied-hint"
              title="只看已回复、待办仍未完成"
              onClick={() => {
                const next = !repliedOnly;
                setRepliedOnly(next);
                if (next) {
                  setStatus("pending");
                  setReviewHandled(false);
                }
              }}
            >
              <span className="action-items-filter-toggle__indicator" aria-hidden="true">
                {repliedOnly ? "✓" : ""}
              </span>
              <span>已回复未关闭</span>
            </button>
            <span id="action-items-review-hint" className="sr-only">只看邮件已处理、待办仍未完成</span>
            <span id="action-items-replied-hint" className="sr-only">只看已回复、待办仍未完成</span>
          </div>
        )}
        trailing={(
          <div className="action-items-subtoolbar-trailing">
            <button
              type="button"
              className="btn btn-sm btn-secondary action-items-bulk-toggle"
              data-testid="action-items-bulk-toggle"
              aria-pressed={bulkMode}
              onClick={() => {
                setBulkMode((prev) => {
                  const next = !prev;
                  if (!next) setSelectedIds(new Set());
                  return next;
                });
              }}
            >
              {bulkMode ? "退出多选" : "批量选择"}
            </button>
            <FilterPopover
              activeCount={activeFilterCount}
              onResetAll={() => setPriority("all")}
              label="优先级"
            >
              <label className={`action-items-select-field${priority !== "all" ? " action-items-select-field--active" : ""}`}>
                <span className="action-items-select-field__label">优先级</span>
                <select
                  aria-label="行动项优先级"
                  name="action-items-priority"
                  value={priority}
                  onChange={(event) => setPriority(event.target.value as typeof priority)}
                  className="action-items-select"
                >
                  <option value="all">全部</option>
                  <option value="high">高</option>
                  <option value="normal">普通</option>
                </select>
              </label>
            </FilterPopover>
          </div>
        )}
      />

      <div className="archetype-canvas" data-canvas-size="md">
        <div className="archetype-canvas__inner action-items-body">
        <p className="action-items-hint sr-only">邮件已处理不等于待办已完成；当前筛选 {items.length} 项。</p>

        {banner && (
          <div
            role={banner.tone === "error" ? "alert" : "status"}
            aria-live="polite"
            className={`action-items-message action-items-message--${banner.tone}`}
          >
            <span className="action-items-message__text">{banner.text}</span>
            <button
              type="button"
              className="btn btn-icon btn-xs btn-ghost action-items-message__dismiss"
              aria-label="关闭提示"
              title="关闭提示"
              onClick={() => setBanner(null)}
            >
              <UiIcon name="x" size={12} />
            </button>
          </div>
        )}
        {loading && <p className="action-items-subtitle" role="status" aria-live="polite">加载中…</p>}
        {!loading && items.length === 0 && (
          <div className="action-items-empty-state">
            <p className="action-items-subtitle action-items-empty">
              没有符合条件的行动项。
            </p>
            {hasNarrowFilter && (
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                onClick={resetAllFilters}
              >
                重置筛选
              </button>
            )}
          </div>
        )}
        {!loading && showBulkBar && paginatedItems.length > 0 && (
          <div className="action-items-bulk-bar" role="region" aria-label="批量操作">
            <span className="action-items-bulk-bar__count">已选 {selectedIds.size} 项</span>
            <div className="action-items-bulk-bar__actions" role="toolbar" aria-label="批量待办操作">
              <button
                type="button"
                className="btn btn-xs btn-secondary"
                disabled={bulkBusy}
                onClick={() => {
                  const pageIds = paginatedItems.map((item) => item.id);
                  const allSelected = pageIds.every((id) => selectedIds.has(id));
                  setSelectedIds(allSelected ? new Set() : new Set(pageIds));
                }}
              >
                {paginatedItems.every((item) => selectedIds.has(item.id)) ? "取消全选" : "全选当前页"}
              </button>
              <button
                type="button"
                className="btn btn-xs btn-primary"
                disabled={bulkBusy || selectedIds.size === 0}
                onClick={() => void runBulkPatch({ planned_for: cstToday }, "安排今天")}
              >
                批量安排今天
              </button>
              <button
                type="button"
                className="btn btn-xs btn-secondary"
                disabled={bulkBusy || selectedIds.size === 0}
                onClick={() => void runBulkPatch({ status: "skipped" }, "跳过")}
              >
                批量跳过
              </button>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                disabled={bulkBusy}
                onClick={() => {
                  setSelectedIds(new Set());
                  setBulkMode(false);
                }}
              >
                取消选择
              </button>
            </div>
          </div>
        )}
        {!loading && (() => {
          const renderCard = (item: ActionItem) => {
            const deadlineDate = extractIsoDate(item.deadline);
            const daysDiff = deadlineDate ? diffDaysFromToday(deadlineDate, cstToday) : null;
            const isOverdue = item.status === "pending" && daysDiff !== null && daysDiff < 0;
            const isDueToday = item.status === "pending" && daysDiff === 0;
            const isPlannedToday = Boolean(item.planned_for && item.planned_for <= cstToday);
            const itemBusy = busyItemId === item.id || bulkBusy;
            const priorityLabel = item.priority === "high" ? "高优" : "普通";
            const isSelected = selectedIds.has(item.id);
            const isFocused = focusedItemId === item.id;
            const menuOpen = openMenuItemId === item.id;

            return (
              <div
                key={item.id}
                ref={(el) => {
                  if (el) cardRefs.current.set(item.id, el);
                  else cardRefs.current.delete(item.id);
                }}
                data-action-item-id={item.id}
                data-focused={isFocused ? "true" : undefined}
                className={`action-item-card${isFocused ? " action-item-card--focused" : ""}${isSelected ? " action-item-card--selected" : ""}`}
                onClick={() => setFocusedItemId(item.id)}
              >
                <div className="action-item-card__row">
                  <div className="action-item-card__lead">
                    {showBulkBar && (
                      <input
                        type="checkbox"
                        className="action-item-card__select-checkbox"
                        aria-label={`选择行动项“${item.description || item.task}”`}
                        checked={isSelected}
                        disabled={itemBusy}
                        onChange={() => toggleSelectItem(item.id)}
                      />
                    )}
                    {item.status === "pending" && (
                      <button
                        type="button"
                        className="btn btn-icon btn-ghost action-item__complete-button action-item-card__checkbox"
                        disabled={itemBusy}
                        aria-label={`将行动项“${item.description || item.task}”标记为已完成`}
                        title="标记为已完成 (E)"
                        onClick={(event) => {
                          event.stopPropagation();
                          void completeItem(item);
                        }}
                      >
                        <span className="action-item-card__checkbox-ring" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                  <div className="action-item-card__main">
                    <div className="action-item-card__title-row">
                      <span
                        className={`action-item-card__dot ${
                          item.priority === "high" ? "action-item-card__dot--high" : "action-item-card__dot--normal"
                        }`}
                        aria-hidden="true"
                      />
                      <span
                        className={`action-item-card__priority-badge action-item-card__priority-badge--${
                          item.priority === "high" ? "high" : "normal"
                        }`}
                      >
                        {priorityLabel}
                      </span>
                      <strong className="action-item-card__desc">{item.description || item.task}</strong>
                      {item.status === "pending" && isPlannedToday && (
                        <span className="action-item-card__planned-badge">已安排今天</span>
                      )}
                    </div>
                    {item.outcome && item.outcome !== item.description && (
                      <p className="action-items-subtitle">交付成果：{item.outcome}</p>
                    )}
                    {item.deadline && (
                      <div className={`action-item-card__deadline${isOverdue ? " action-item-card__deadline--overdue" : ""}`}>
                        截止：{formatThreadDate(item.deadline)}
                        {isOverdue && daysDiff !== null ? `（已逾期 ${Math.abs(daysDiff)} 天）` : ""}
                        {isDueToday ? "（今日截止）" : ""}
                      </div>
                    )}
                  </div>
                  <div className="action-item-card__actions">
                    {reviewHandled && item.status === "pending" && (
                      <button
                        type="button"
                        className="btn btn-sm btn-secondary"
                        disabled={itemBusy}
                        onClick={() => planReviewItem(item)}
                      >
                        安排今天继续跟进
                      </button>
                    )}
                    {!reviewHandled && item.status === "pending" && !isPlannedToday && (
                      <button
                        type="button"
                        className="btn btn-sm btn-secondary"
                        disabled={itemBusy}
                        onClick={() => planReviewItem(item)}
                      >
                        安排今天
                      </button>
                    )}
                    {item.status !== "pending" && (
                      <button
                        type="button"
                        className="btn btn-sm btn-secondary"
                        disabled={itemBusy}
                        onClick={() => void updateReviewItem(item, { status: "pending" }, "已重开待办")}
                      >
                        重开待办
                      </button>
                    )}
                    <div className="action-item-card__more-wrap">
                      <button
                        type="button"
                        className="btn btn-icon btn-ghost action-item-card__more-btn"
                        data-testid={`action-item-more-${item.id}`}
                        aria-label={`更多操作：${item.description || item.task}`}
                        title="更多操作"
                        aria-haspopup="menu"
                        aria-expanded={menuOpen}
                        disabled={itemBusy}
                        onClick={(event) => {
                          event.stopPropagation();
                          setOpenMenuItemId((prev) => (prev === item.id ? null : item.id));
                        }}
                      >
                        <UiIcon name="more-horizontal" size={15} />
                      </button>
                      {menuOpen && (
                        <div className="action-item-card__more-menu" role="menu">
                          {item.status === "pending" && (
                            <button
                              type="button"
                              role="menuitem"
                              className="action-item-card__more-item"
                              disabled={itemBusy}
                              onClick={() => {
                                setOpenMenuItemId(null);
                                setSkipItem(item);
                              }}
                            >
                              跳过 / 不需要
                            </button>
                          )}
                          <button
                            type="button"
                            role="menuitem"
                            className="action-item-card__more-item action-item-card__more-item--danger action-item__delete-button"
                            disabled={itemBusy}
                            aria-label={`删除行动项“${item.description || item.task}”`}
                            onClick={() => {
                              setOpenMenuItemId(null);
                              setDeleteItem(item);
                            }}
                          >
                            删除
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
                <div className="action-item-card__footer">
                  <button
                    type="button"
                    onClick={() => item.email_id && openSourcePreview(item.email_id)}
                    className="action-item-card__source"
                    disabled={!item.email_id}
                  >
                    <UiIcon name="mail" size={13} /> {item.subject || "来源邮件"} {item.from_name ? `· ${item.from_name}` : ""}
                  </button>
                  {status === "all" && (
                    <span className="action-item-card__status">
                      {item.status === "pending" ? "待处理" : item.status === "done" ? "已完成" : item.status === "skipped" ? "已跳过" : "未知状态"}
                    </span>
                  )}
                </div>
              </div>
            );
          };

          if (groupedPending && groupedPending.length > 0) {
            return groupedPending.map((group) => (
              <section key={group.key} className="action-items-group" aria-label={group.label}>
                <header className="action-items-group__header">
                  <h2 className={`action-items-group__title action-items-group__title--${group.key}`}>
                    {group.label}
                  </h2>
                  <span className="action-items-group__count">{group.items.length}</span>
                </header>
                {group.items.map(renderCard)}
              </section>
            ));
          }
          return paginatedItems.map(renderCard);
        })()}

        {!loading && items.length > 0 && (
          <>
            <MailboxPagination
              page={page}
              pageCount={totalPages}
              total={items.length}
              limit={pageSize}
              unit="项"
              pageSizeOptions={[10, 20, 50]}
              onPageChange={setPage}
              onLimitChange={(nextSize) => {
                setPageSize(nextSize);
                setPage(1);
              }}
            />
            <p className="action-items-hotkey-hints" aria-hidden="true">
              J/K 切换 · E 完成 · T 安排今天 · X 多选
            </p>
          </>
        )}
        </div>
      </div>

      <SideDrawer
        open={previewOpen}
        title={previewState.kind === "ready" ? (previewState.mail.subject || "来源邮件预览") : "来源邮件预览"}
        subtitle={
          previewState.kind === "ready"
            ? `${previewState.mail.from_name || previewState.mail.from_addr || previewState.mail.from_email || ""} · ${formatThreadDate(previewState.mail.date)}${previewState.threadCount && previewState.threadCount > 1 ? ` · 会话共 ${previewState.threadCount} 封` : ""}`
            : undefined
        }
        width="wide"
        onClose={closeSourcePreview}
        headerActions={
          previewState.kind === "ready" && previewEmailId !== null ? (
            <>
              {onOpenHumanCompose && !isSpamEmail(previewState.mail) && (
                <button
                  type="button"
                  className="btn btn-xs btn-secondary"
                  onClick={() => {
                    const targetId = previewEmailId;
                    closeSourcePreview();
                    onOpenHumanCompose({ mode: "reply", sourceEmailId: targetId, replyScope: "sender" });
                  }}
                >
                  回复原信
                </button>
              )}
              {onSelectMailById && (
                <button
                  type="button"
                  className="btn btn-xs btn-primary"
                  onClick={() => {
                    const targetId = previewEmailId;
                    closeSourcePreview();
                    onSelectMailById(targetId);
                  }}
                >
                  在收件箱中打开
                </button>
              )}
            </>
          ) : undefined
        }
      >
        {previewState.kind === "loading" && (
          <p className="action-items-subtitle" role="status">正在加载来源邮件…</p>
        )}
        {previewState.kind === "not_found" && (
          <p className="action-items-subtitle" role="status">未找到该来源邮件，可能已被移除或尚未同步。</p>
        )}
        {previewState.kind === "error" && (
          <div className="action-items-message action-items-message--warning" role="alert">
            <span>{previewState.message}</span>
            <button
              type="button"
              className="btn btn-xs btn-secondary"
              onClick={() => openSourcePreview(previewState.emailId)}
            >
              重试
            </button>
          </div>
        )}
        {previewState.kind === "ready" && (() => {
          const mail = previewState.mail;
          const recipients = formatRecipientList(mail.to_list, mail.to_addr);
          const bodyText =
            mail.text_body?.trim() ||
            mail.body_text?.trim() ||
            mail.body_clean?.trim() ||
            mail.summary?.trim() ||
            stripHtmlToPlainText(mail.html_body) ||
            mail.snippet?.trim() ||
            "暂无纯文本正文预览。";
          return (
            <article className="action-item-preview" data-testid="action-item-mail-preview">
              <div className="action-item-preview__meta">
                <div className="action-item-preview__meta-row">
                  <span>发件人：{mail.from_name || mail.from_addr || mail.from_email || "未知"}</span>
                  {mail.level && <PriorityBadge level={mail.level} />}
                </div>
                {recipients && <span>收件人：{recipients}</span>}
              </div>
              <pre className="action-item-preview__body">{bodyText}</pre>
            </article>
          );
        })()}
      </SideDrawer>

      {undoToast && (
        <div
          className={`action-items-undo-toast action-items-undo-toast--${undoToast.tone}${undoPaused ? " action-items-undo-toast--paused" : ""}`}
          data-testid="action-items-undo-toast"
          role="status"
          aria-live="polite"
          onMouseEnter={pauseUndoTimer}
          onMouseLeave={resumeUndoTimer}
          onFocus={pauseUndoTimer}
          onBlur={resumeUndoTimer}
        >
          <span className="action-items-undo-toast__text">{undoToast.text}</span>
          <button
            type="button"
            className="btn btn-xs btn-secondary action-items-undo-toast__btn"
            data-testid="action-items-undo-btn"
            onClick={() => void undoComplete()}
            disabled={busyItemId !== null}
          >
            撤销
          </button>
          <Kbd size="sm" variant={undoToast.tone === "warning" ? "default" : "inverted"} aria-hidden="true">⌘Z</Kbd>
          <button
            type="button"
            className="btn btn-icon btn-xs btn-ghost action-items-message__dismiss action-items-undo-toast__dismiss"
            aria-label="关闭撤销提示"
            title="关闭撤销提示"
            onClick={() => {
              clearUndoTimer();
              setUndoToast(null);
            }}
          >
            <UiIcon name="x" size={12} />
          </button>
          <span
            key={`${undoToast.item.id}-${undoToast.nextVersion ?? 0}`}
            className="action-items-undo-toast__progress"
            aria-hidden="true"
          />
        </div>
      )}

      <ConfirmModal
        isOpen={Boolean(skipItem)}
        title="确认跳过待办"
        message={skipItem?.feishu_linked ? "仅将本地待办标记为跳过；关联飞书任务不会自动关闭。" : "确认这项工作不再需要完成？可在“已跳过”筛选中查看。"}
        confirmText="确认跳过"
        cancelText="取消"
        onConfirm={() => {
          if (!skipItem) return;
          const target = skipItem;
          setSkipItem(null);
          void updateReviewItem(target, { status: "skipped" }, "已跳过本地待办");
        }}
        onCancel={() => setSkipItem(null)}
      />

      <ConfirmModal
        isOpen={Boolean(deleteItem)}
        title="确认删除行动项"
        message={`确定要删除行动项“${deleteItem?.description || deleteItem?.task || ""}”吗？此操作将记录审计日志。`}
        confirmText="删除"
        cancelText="取消"
        onConfirm={handleDelete}
        onCancel={() => setDeleteItem(null)}
      />
    </section>
  );
}
