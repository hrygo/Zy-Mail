import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ClassificationSuggestion,
  Dashboard,
  Health,
  HealthResponse,
  JobResponse,
  ListMode,
  Mail,
  MailboxSyncStatus,
  MailDetailTab,
  MailSearchContext,
  MailSearchFilters,
  MailSearchRecord,
  MailSearchResponse,
  SystemStatus,
  ThreadSummary,
  TodayWorkSummary,
  WorkspaceSelection,
  isSpamEmail,
} from "./types";
import { Header, type HeaderUpdateBadge } from "./components/Header";
import { HeaderSlotContext } from "./components/HeaderSlotContext";
import { UnifiedBannerSlot } from "./components/UnifiedBannerSlot";
import {
  checkDesktopUpdate,
  fetchDesktopPreferences,
  fetchDesktopRuntimeStatus,
  fetchDesktopUpdateStatus,
  getCachedRuntimeSurface,
  hasTauriBridge,
  loadRuntimeSurface,
  openCoremailLoginWebview,
  restartToApplyDesktopUpdate,
  setDesktopAppearanceMode,
  subscribeDesktopUpdateState,
  subscribeTrayCommand,
  revealDownloadedFile,
  subscribeDownloadFinished,
  type DesktopUpdateSnapshot,
  type RuntimeSurfaceInfo,
} from "./utils/hostSurface";
import {
  applyAppearanceMode,
  readStoredAppearanceMode,
  subscribeAppearanceChanges,
  type AppearanceMode,
} from "./utils/appearance";
import { presentDownloadFinished } from "./utils/downloadFeedback";
import { formatPriorityLabel } from "./utils/priority-labels";
import {
  getEmbedMode,
  readSidebarPreference,
  writeSidebarPreference,
  type EmbedMode,
} from "./embed-mode";
import { Sidebar } from "./components/Sidebar";
import { MailList } from "./components/MailList";
import { MailboxListPanel } from "./components/MailboxListPanel";
import { ThreadDetail } from "./components/ThreadDetail";
import { ThreadList } from "./components/ThreadList";
import { MailDetail } from "./components/MailDetail";
import { MailBatchBar, type MailBatchAction, type MailBatchActionOptions } from "./components/MailBatchBar";
import { MailSelectionBar, type MailSelectionPreset } from "./components/MailSelectionBar";
import { useMailboxHotkeys } from "./hooks/useMailboxHotkeys";
import {
  isUpdateCheckRunning,
  KNOWN_UPDATE_HANDOFF_CODES,
  needsFreshUpdateCheck,
  updateErrorHint,
  type WorkbenchUpdateStatus,
} from "./update/workbench-update-state";
import {
  deriveUpdatePresentation,
  updateBadgeKind as updateBadgeKindFor,
  updateBadgeProgressPercent as updateBadgeProgressPercentFor,
  updateBadgeStatusLabel as updateBadgeStatusLabelFor,
  updateBadgeVersion as updateBadgeVersionFor,
} from "./update/update-presentation";
import { APP_VERSION, normalizeAppVersion } from "./version";
import { ONBOARDING_STORAGE_KEY } from "./onboarding-state";
import { TodayPanel, type TodayViewState } from "./components/TodayPanel";
import { getCstTodayDateStr } from "./components/today-presentation";
import { MailRecallApprovalView } from "./components/MailRecallApprovalView";
import { CommandPalette } from "./components/CommandPalette";
import type { MailDraftsNavigationState } from "./components/MailDraftsPanel";
import type { ComposeMailLiveController, HumanComposeLaunch } from "./components/ComposeMailView";
import {
  AgentHandoffProvider,
  useAgentHandoffContext,
} from "./agent-handoff";
import type {
  ReplyDraftBackfillChoice,
  ReplyDraftBackfillPendingConfirm,
} from "./components/AgentRunDrawer";

function lazyWithPreload<T extends React.ComponentType<any>>(loader: () => Promise<{ default: T }>) {
  let Loaded: T | null = null;
  let promise: Promise<{ default: T }> | null = null;
  const preload = () => {
    if (!promise) {
      promise = loader().then((mod) => {
        Loaded = mod.default;
        return mod;
      });
    }
    return promise;
  };
  const Lazy = lazy(preload);
  const Preloadable = (props: React.ComponentProps<T>) => (Loaded ? <Loaded {...props} /> : <Lazy {...props} />);
  Preloadable.preload = preload;
  return Preloadable;
}

const HotkeysHelpModal = lazyWithPreload(() => import("./components/HotkeysHelpModal").then((m) => ({ default: m.HotkeysHelpModal })));
const SoftwareUpdateModal = lazyWithPreload(() => import("./components/SoftwareUpdateModal").then((m) => ({ default: m.SoftwareUpdateModal })));
const OnboardingModal = lazyWithPreload(() => import("./components/OnboardingModal").then((m) => ({ default: m.OnboardingModal })));
const ActionItemsPanel = lazyWithPreload(() => import("./components/ActionItemsPanel").then((m) => ({ default: m.ActionItemsPanel })));
const MailDraftsPanel = lazyWithPreload(() => import("./components/MailDraftsPanel").then((m) => ({ default: m.MailDraftsPanel })));
const ComposeMailView = lazyWithPreload(() => import("./components/ComposeMailView").then((m) => ({ default: m.ComposeMailView })));
const SearchView = lazyWithPreload(() => import("./components/SearchView").then((m) => ({ default: m.SearchView })));
const KnowledgeWorkbench = lazyWithPreload(() => import("./workspace/KnowledgeWorkbench").then((m) => ({ default: m.KnowledgeWorkbench })));
const SettingsPanel = lazyWithPreload(() => import("./components/SettingsPanel").then((m) => ({ default: m.SettingsPanel })));
const AgentRunDrawer = lazyWithPreload(() => import("./components/AgentRunDrawer").then((m) => ({ default: m.AgentRunDrawer })));
const ReplyDraftBackfillDialog = lazyWithPreload(() => import("./components/AgentRunDrawer").then((m) => ({ default: m.ReplyDraftBackfillDialog })));
import type { SettingsSection } from "./components/SettingsPanel";

function AppAgentRunDrawerHost({
  activeEmailId,
  activeThreadId,
  onSwitchToEmail,
  onSwitchToThread,
  onOpenDraft,
  onOpenTodo,
  onInsertReplyDraft,
  onOpenAgentHub,
}: {
  activeEmailId: number | null;
  activeThreadId: string | null;
  onSwitchToEmail: (emailId: number) => void;
  onSwitchToThread: (threadId: string, anchorEmailId?: number | null) => void;
  onOpenDraft: (draftId: string, closeDrawer: () => void) => void;
  onOpenTodo: (todoId: number, closeDrawer: () => void) => void;
  onInsertReplyDraft: (params: { emailId: number; extractedText: string; closeDrawer: () => void }) => void;
  onOpenAgentHub: () => void;
}) {
  const ctx = useAgentHandoffContext();
  if (!ctx || !ctx.drawerState.open) return null;
  return (
    <Suspense fallback={null}>
      <AgentRunDrawer
        open={ctx.drawerState.open}
        runId={ctx.drawerState.runId}
        slotContext={ctx.drawerState.slotContext}
        launchError={ctx.drawerState.launchError}
        providers={ctx.providers}
        defaultProviderId={ctx.defaultProviderId}
        activeEmailId={activeEmailId}
        activeThreadId={activeThreadId}
        onClose={ctx.closeDrawer}
        onSelectRunId={(nextRunId) => ctx.openDrawerForRun(nextRunId)}
        onRunSummaryChange={ctx.syncRunSummary}
        onStartNewRun={(params) => ctx.startRun(params)}
        onSwitchToEmail={onSwitchToEmail}
        onSwitchToThread={onSwitchToThread}
        onOpenDraft={(draftId) => onOpenDraft(draftId, ctx.closeDrawer)}
        onOpenTodo={(todoId) => onOpenTodo(todoId, ctx.closeDrawer)}
        onInsertReplyDraft={({ emailId, extractedText }) => onInsertReplyDraft({ emailId, extractedText, closeDrawer: ctx.closeDrawer })}
        onOpenAgentHub={onOpenAgentHub}
      />
    </Suspense>
  );
}

export function preloadLazyViews(): Promise<unknown> {
  const isTauriDesktop = hasTauriBridge();
  const tasks: Array<Promise<unknown>> = [
    HotkeysHelpModal.preload(),
    OnboardingModal.preload(),
    ActionItemsPanel.preload(),
    MailDraftsPanel.preload(),
    ComposeMailView.preload(),
    SearchView.preload(),
    KnowledgeWorkbench.preload(),
    SettingsPanel.preload(),
  ];
  if (!isTauriDesktop) {
    tasks.push(SoftwareUpdateModal.preload());
  }
  return Promise.all(tasks);
}
import { InitialAppView, PrimaryAppView, resolveWorkspaceEntry } from "./workspace/state";
import { WorkspaceEntry, WorkspaceSection, type HumanComposeSession, type HumanComposeSendResult } from "./workspace/types";
import { SyncToast, SyncToastInfo } from "./components/SyncToast";
import { useMediaQuery } from "./use-media-query";
import { persistLocalReadState } from "./read-state";
import { ensureLocalSession, subscribeMutationDataVersion } from "./local-session";
import { subscribeRealtimeEvents } from "./realtime";
import {
  createEmptyMailSearchContext,
  DEFAULT_MAIL_SEARCH_FILTERS,
  isMailSearchContextEffective,
  normalizeMailSearchFilters,
  recordRecentMailSearch,
  sanitizeEffectiveMailSearchFilters,
  toMailSearchQuery,
} from "./search-state";
import { createWorkspaceApi, WorkspaceApiError } from "./workspace/api";
import {
  getInitialNavigation,
  parseNavigationFromUrl,
  PersistedNavigation,
  saveNavigationState,
} from "./navigation";

const DISMISSED_UPDATE_KEY = "zymail_dismissed_update_candidate";
const UPDATE_STATUS_POLL_MS = 60_000;
const UPDATE_STATUS_TIMEOUT_MS = 10_000;
const UPDATE_APPLY_POLL_MS = 1_500;
const UPDATE_CHECK_POLL_MS = 2_000;
const UPDATE_RECONNECT_POLL_MS = 10_000;
const UPDATE_RECONNECT_DELAY_MS = 120_000;

export function initialListMode(): ListMode {
  let stored: string | null = null;
  try {
    stored = typeof localStorage === "undefined" ? null : localStorage.getItem("zymail_list_mode");
  } catch {
    stored = null;
  }
  return stored === "mail" || stored === "thread" ? stored : "mail";
}

type ViewSnapshot = {
  folder: "inbound" | "outbound";
  page: number;
  limit: number;
  levelFilter: string;
  readStatusFilter: string;
  triageFilter: string;
  sortFilter: string;
  listMode: ListMode;
};

type SearchOriginSnapshot = ViewSnapshot & {
  view: Exclude<PrimaryAppView, "search">;
  label: string;
  selection: WorkspaceSelection;
  scrollTop: number;
  compose?: {
    id: string | null;
    launch: HumanComposeLaunch;
    returnTo: ComposeReturnSnapshot | null;
  };
};

type ListResult = {
  results?: unknown[];
  total?: number;
  count?: number;
  pageCount?: number;
  message?: string;
};

type AppView = PrimaryAppView;

type ComposeReturnSnapshot = ViewSnapshot & {
  view: Exclude<AppView, "compose">;
  scrollTop: number;
  selection: WorkspaceSelection;
  searchSelectedEmailId: number | null;
  searchSelectedTab: MailDetailTab;
  searchDetailStack: Array<{ id: number; tab: MailDetailTab }>;
  search?: {
    context: MailSearchContext;
    draft: string;
    keywordMode: MailSearchContext["keywordMode"];
    filters: MailSearchFilters;
    origin: SearchOriginSnapshot | null;
  };
};

function mailboxViewKey(snapshot: ViewSnapshot): string {
  return [snapshot.folder, snapshot.listMode, snapshot.page, snapshot.limit, snapshot.levelFilter,
    snapshot.readStatusFilter, snapshot.triageFilter, snapshot.sortFilter].join(":");
}

async function readListResponse(response: Response): Promise<ListResult> {
  let result: unknown;
  try {
    result = await response.json();
  } catch {
    throw new Error("无法加载邮件列表");
  }
  if (!response.ok) {
    const message = result && typeof result === "object" && typeof (result as { message?: unknown }).message === "string"
      ? (result as { message: string }).message
      : "无法加载邮件列表";
    throw new Error(message);
  }
  return result as ListResult;
}

function projectMailboxSync(row: NonNullable<HealthResponse["sync"]>["inbound"]): MailboxSyncStatus | undefined {
  if (!row) return undefined;
  const { last_attempt_at, last_success_at, consecutive_failures, last_inserted_count } = row;
  return {
    last_sync_at: last_success_at || last_attempt_at,
    last_success_at,
    failed: (consecutive_failures ?? 0) > 0,
    last_inserted_count,
  };
}

function projectHealth({ sessionState, systemOverall, sync }: HealthResponse): Health {
  return {
    sessionState,
    ...(systemOverall ? { systemOverall } : {}),
    sync: { inbound: projectMailboxSync(sync?.inbound), outbound: projectMailboxSync(sync?.outbound) },
  };
}

function projectDashboard(dashboard: Dashboard): Dashboard {
  const { total, unreadTotal, awaitingDraftsCount, todayFocusCount, todayOverdueCount } = dashboard;
  const byDirection = ["inbound", "outbound"].flatMap((direction) => {
    const row = dashboard.byDirection?.find((item) => item.direction === direction);
    return row ? [{ direction, cnt: row.cnt, unread_cnt: row.unread_cnt }] : [];
  });
  return { total, unreadTotal, awaitingDraftsCount, todayFocusCount, todayOverdueCount, byDirection };
}

function isSameDisplayState(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length
      && a.every((item, index) => isSameDisplayState(item, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length
    && keys.every((key) => Object.hasOwn(right, key) && isSameDisplayState(left[key], right[key]));
}

function updateIfChanged<T, V extends T>(
  setter: React.Dispatch<React.SetStateAction<T>>,
  next: V,
  isEqual?: (prev: T, next: V) => boolean,
) {
  setter((prev) => {
    if (Object.is(prev, next)) return prev;
    if (isEqual) return isEqual(prev, next) ? prev : next;
    try {
      if (JSON.stringify(prev) === JSON.stringify(next)) return prev;
    } catch {
      // Fall through when non-serializable values are present.
    }
    return next;
  });
}

function nextHealthVersionOnMutation(
  current: number | null,
  dataVersion: number | undefined,
  beforeVersion?: number,
): number | null {
  if (typeof dataVersion !== "number" || !Number.isSafeInteger(dataVersion)) return current;
  if (current === null) return dataVersion;
  if (dataVersion <= current) return current;
  const isContiguous = typeof beforeVersion === "number"
    ? beforeVersion === current
    : dataVersion === current + 1;
  return isContiguous ? dataVersion : current;
}

function mailMatchesTriageFilter(mail: Mail, triageFilter: string): boolean {
  const spam = isSpamEmail(mail) || mail.triage_state === "spam";
  if (triageFilter === "spam") return spam;
  if (spam) return false;
  if (triageFilter === "open") return mail.triage_state !== "handled" && mail.triage_state !== "snoozed";
  if (triageFilter === "handled") return mail.triage_state === "handled";
  if (triageFilter === "snoozed") return mail.triage_state === "snoozed";
  return true;
}

function mergeRetainedUnreadRows<T>(
  prev: T[],
  incoming: T[],
  getId: (item: T) => number,
  isRetained: (item: T) => boolean,
): T[] {
  const incomingIds = new Set(incoming.map(getId));
  const result = [...incoming];
  for (let i = 0; i < prev.length; i += 1) {
    const item = prev[i];
    const id = getId(item);
    if (incomingIds.has(id) || !isRetained(item)) continue;

    let insertIndex = -1;
    for (let j = i + 1; j < prev.length; j += 1) {
      const nextId = getId(prev[j]);
      const pos = result.findIndex((entry) => getId(entry) === nextId);
      if (pos !== -1) {
        insertIndex = pos;
        break;
      }
    }
    if (insertIndex === -1) {
      for (let k = i - 1; k >= 0; k -= 1) {
        const prevId = getId(prev[k]);
        const pos = result.findIndex((entry) => getId(entry) === prevId);
        if (pos !== -1) {
          insertIndex = pos + 1;
          break;
        }
      }
    }
    if (insertIndex === -1) {
      result.splice(Math.min(i, result.length), 0, item);
    } else {
      result.splice(insertIndex, 0, item);
    }
  }
  return result;
}

export function App({ initialView = "today" }: { initialView?: InitialAppView } = {}) {
  const recallRequests = typeof window === "undefined" ? []
    : new URLSearchParams(window.location.search).getAll("mail_recall_approval_request_id");
  if (recallRequests.length > 0) {
    const requestId = recallRequests.length === 1 ? recallRequests[0] : "";
    return <MailRecallApprovalView key={requestId} requestId={requestId} />;
  }
  return <MailWorkspace initialView={initialView} />;
}

function MailWorkspace({ initialView }: { initialView: InitialAppView }) {
  const initialNav = useMemo(() => getInitialNavigation(initialView), [initialView]);
  const resolvedInitialView = resolveWorkspaceEntry(initialNav.view);
  const [health, setHealth] = useState<Health | null>(null);
  const [systemOverall, setSystemOverall] = useState<SystemStatus["overall"] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<AppView>(initialNav.view);
  const navigationGuardRef = useRef<(() => Promise<boolean>) | null>(null);
  // A rejected or failed navigation must explain itself; the health pill's error
  // slot is unrelated here and is cleared by the next successful poll.
  const [navigationError, setNavigationError] = useState<string | null>(null);
  const navigationPendingRef = useRef(false);
  const activeViewRef = useRef(view);
  activeViewRef.current = view;
  const navigationUrlRef = useRef(typeof window === "undefined" ? "" : window.location.href);
  const lastNavViewRef = useRef<{ view: AppView; folder: "inbound" | "outbound"; triageFilter: string } | null>(null);
  const isRestoringPopStateRef = useRef(false);
  const registerNavigationGuard = useCallback((guard: (() => Promise<boolean>) | null) => {
    navigationGuardRef.current = guard;
  }, []);
  // Guard the complete transition so a rejected save cannot partially change
  // the folder, search context or selected mail behind the still-open editor.
  const requestNavigation = useCallback(async (navigate: () => void): Promise<boolean> => {
    if (navigationPendingRef.current) {
      setNavigationError("上一步导航尚未完成，请稍候再试。");
      return false;
    }
    const guard = navigationGuardRef.current;
    if (!guard) {
      setNavigationError(null);
      invalidateSelection();
      navigate();
      return true;
    }
    navigationPendingRef.current = true;
    const originView = activeViewRef.current;
    try {
      if (!await guard() || activeViewRef.current !== originView) return false;
      setNavigationError(null);
      invalidateSelection();
      navigate();
      return true;
    } catch {
      setNavigationError("暂时无法确认草稿是否已保存，请留在当前页面重试。");
      return false;
    } finally {
      navigationPendingRef.current = false;
    }
  }, []);
  const [actionSourceEmailId, setActionSourceEmailId] = useState<number | null>(initialNav.actionSourceEmailId ?? null);
  const [pendingFocusTodoId, setPendingFocusTodoId] = useState<number | null>(null);
  useEffect(() => {
    if (view !== "actions" && pendingFocusTodoId !== null) {
      setPendingFocusTodoId(null);
    }
  }, [view, pendingFocusTodoId]);
  const openActions = (sourceEmailId?: number, focusTodoId?: number | null) => {
    setActionSourceEmailId(sourceEmailId ?? null);
    setPendingFocusTodoId(focusTodoId ?? null);
    setView("actions");
  };
  const [workspaceEntry, setWorkspaceEntry] = useState<WorkspaceEntry>(
    resolvedInitialView.app_view === "knowledge-workbench"
      ? resolvedInitialView
      : { app_view: "knowledge-workbench", section: "overview" },
  );
  const [knowledgeSelectedEntryId, setKnowledgeSelectedEntryId] = useState<string | null>(
    initialNav.knowledgeEntryId ?? null,
  );
  const [folder, setFolder] = useState<"inbound" | "outbound">(initialNav.folder ?? "inbound");
  const [listMode, setListMode] = useState<ListMode>(initialListMode);
  const [mails, setMails] = useState<Mail[]>([]);
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [selection, setSelection] = useState<WorkspaceSelection>(() => {
    if (initialNav.view === "mail") {
      if (initialNav.mailId) {
        return { kind: "mail", emailId: initialNav.mailId, initialTab: initialNav.mailTab || "body", historySample: initialNav.historySample };
      }
      if (initialNav.threadAnchorId) {
        return { kind: "thread", anchorEmailId: initialNav.threadAnchorId };
      }
    }
    return null;
  });
  const [activeLoadedThreadId, setActiveLoadedThreadId] = useState<string | null>(null);
  const selectionThreadAnchor = selection?.kind === "thread" ? selection.anchorEmailId : null;
  useEffect(() => {
    setActiveLoadedThreadId(null);
  }, [selection?.kind, selectionThreadAnchor]);
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [syncRunning, setSyncRunning] = useState<boolean>(false);
  const syncLockRef = useRef<boolean>(false);
  const requestSyncRef = useRef<(type: "fetch" | "fetchSent") => void>(() => {});
  const openSettingsRef = useRef<(section?: SettingsSection, options?: { rulesTab?: "priority" | "protected"; accountFocus?: "activity" }) => void>(() => {});
  const openHumanComposeRef = useRef<(launch: HumanComposeLaunch) => void>(() => {});
  const handleToggleSidebarRef = useRef<() => void>(() => {});
  const focusGlobalSearchRef = useRef<() => void>(() => {});
  const navigateSlotRef = useRef<(slot: 1 | 2 | 3 | 4 | 5 | 6 | 7) => Promise<boolean>>(() => Promise.resolve(false));
  const openUpdateFromMenuRef = useRef<() => void>(() => {});
  const openPlanTodayRef = useRef<() => void>(() => {});
  const openDailyReportRef = useRef<() => void>(() => {});
  const menuMailActionRef = useRef<(action: "mail_reply" | "mail_reply_all" | "mail_forward" | "mail_mark_handled" | "mail_snooze") => void>(() => {});
  const [settingsSection, setSettingsSection] = useState<SettingsSection>(
    () => (initialNav.view === "settings" ? (initialNav.settingsSection ?? "general") : "general"),
  );
  const [settingsRulesTab, setSettingsRulesTab] = useState<"priority" | "protected">(
    () => (initialNav.view === "settings" && initialNav.settingsRulesTab ? initialNav.settingsRulesTab : "priority"),
  );
  const [settingsAccountFocus, setSettingsAccountFocus] = useState<"activity" | null>(
    () => (initialNav.view === "settings" && initialNav.settingsAccountFocus === "activity" ? "activity" : null),
  );
  const [settingsAccountFocusNonce, setSettingsAccountFocusNonce] = useState(0);
  const settingsReturnRef = useRef<{
    view: Exclude<AppView, "settings">;
    folder: "inbound" | "outbound";
    triageFilter: "all" | "spam";
    label: string;
    composeId?: string | null;
  }>({
    view: "today",
    folder: "inbound",
    triageFilter: "all",
    label: "返回今日",
  });
  const [activeJobId, setActiveJobId] = useState<number | null>(null);
  const [activeJobType, setActiveJobType] = useState<"fetch" | "fetchSent" | null>(null);
  const [syncToast, setSyncToast] = useState<SyncToastInfo | null>(null);
  const toastSeqRef = useRef(0);
  const toastDismissTimerRef = useRef<number | null>(null);
  const toastAutoDismissRef = useRef<{ id: string; remainingMs: number; startedAt: number | null } | null>(null);
  const clearToastAutoDismiss = useCallback(() => {
    if (toastDismissTimerRef.current !== null) {
      window.clearTimeout(toastDismissTimerRef.current);
      toastDismissTimerRef.current = null;
    }
    toastAutoDismissRef.current = null;
  }, []);
  const startToastDismissTimer = useCallback((id: string, durationMs: number) => {
    if (toastDismissTimerRef.current !== null) {
      window.clearTimeout(toastDismissTimerRef.current);
    }
    toastAutoDismissRef.current = { id, remainingMs: durationMs, startedAt: Date.now() };
    toastDismissTimerRef.current = window.setTimeout(() => {
      toastDismissTimerRef.current = null;
      toastAutoDismissRef.current = null;
      setSyncToast((current) => (current?.id === id ? null : current));
    }, durationMs);
  }, []);
  const scheduleToastAutoDismiss = useCallback((id: string, durationMs: number) => {
    clearToastAutoDismiss();
    startToastDismissTimer(id, durationMs);
  }, [clearToastAutoDismiss, startToastDismissTimer]);
  const pauseToastAutoDismiss = useCallback(() => {
    const state = toastAutoDismissRef.current;
    if (!state || state.startedAt === null) return;
    if (toastDismissTimerRef.current !== null) {
      window.clearTimeout(toastDismissTimerRef.current);
      toastDismissTimerRef.current = null;
    }
    const elapsed = Math.max(0, Date.now() - state.startedAt);
    state.remainingMs = Math.max(0, state.remainingMs - elapsed);
    state.startedAt = null;
  }, []);
  const resumeToastAutoDismiss = useCallback(() => {
    const state = toastAutoDismissRef.current;
    if (!state || state.startedAt !== null) return;
    startToastDismissTimer(state.id, Math.max(250, state.remainingMs));
  }, [startToastDismissTimer]);
  useEffect(() => () => clearToastAutoDismiss(), [clearToastAutoDismiss]);
  const [workAlerts, setWorkAlerts] = useState<{
    unverifiedDeliveriesCount: number;
    unverifiedTarget: "personal" | "done" | "draft" | null;
    failedJobsCount: number;
  }>({
    unverifiedDeliveriesCount: 0,
    unverifiedTarget: null,
    failedJobsCount: 0,
  });
  const applyWorkAlerts = useCallback((summary: TodayWorkSummary | null | undefined) => {
    const nextUnverified = Math.max(0, Number(summary?.unverified_deliveries_count ?? 0));
    const nextTarget = summary?.unverified_target ?? null;
    const nextFailed = Math.max(0, Number(summary?.failed_jobs_count ?? 0));
    setWorkAlerts((prev) =>
      prev.unverifiedDeliveriesCount === nextUnverified &&
      prev.unverifiedTarget === nextTarget &&
      prev.failedJobsCount === nextFailed
        ? prev
        : {
            unverifiedDeliveriesCount: nextUnverified,
            unverifiedTarget: nextTarget,
            failedJobsCount: nextFailed,
          },
    );
  }, []);
  const setSyncMsg = useCallback((message: string | null) => {
    if (!message) return;
    const isError = /失败|无法|未找到|不可用|错误/.test(message);
    clearToastAutoDismiss();
    setSyncToast({
      id: `notice-${++toastSeqRef.current}-${Date.now()}`,
      message,
      detail: isError ? "请检查状态或稍后重试" : "操作反馈",
      type: isError ? "error" : "success",
    });
  }, [clearToastAutoDismiss]);
  const pendingComposeSentToastRef = useRef(false);
  const [updateOpener, setUpdateOpener] = useState<HTMLButtonElement | null>(null);
  const [updateStatus, setUpdateStatus] = useState<WorkbenchUpdateStatus | null>();
  const [isCheckingUpdate, setIsCheckingUpdate] = useState<boolean>(false);
  const [isApplyingUpdate, setIsApplyingUpdate] = useState<boolean>(false);
  const [updateActionError, setUpdateActionError] = useState<{ message: string; lastVerifiedAt?: string | null } | null>(null);
  const [verifiedUpdate, setVerifiedUpdate] = useState<{ receipt: string; version: string } | null>(null);
  const [updateReconnectDelayed, setUpdateReconnectDelayed] = useState<boolean>(false);
  const [updateReconnecting, setUpdateReconnecting] = useState(false);
  const [dismissedUpdate, setDismissedUpdate] = useState(() => {
    try { return localStorage.getItem(DISMISSED_UPDATE_KEY); } catch { return null; }
  });
  const updateStatusRequest = useRef<AbortController | null>(null);
  const checkingUpdateRef = useRef(false);
  const applyingUpdateRef = useRef(false);
  const applyingRestartExpectedRef = useRef(false);
  const handledUpdateReceipt = useRef<string | null>(null);
  const disconnectSinceRef = useRef<number | null>(null);
  const updateLastVerifiedAt = updateStatus?.last_success_at ?? null;
  const refreshForExternalDataChangeRef = useRef<() => void>(() => {});
  const refreshDashboardRef = useRef<() => void>(() => {});
  const mailboxStaleRef = useRef(false);
  const sessionReadPinnedMailIdsRef = useRef<Set<number>>(new Set());
  const sessionReadPinnedThreadIdsRef = useRef<Set<number>>(new Set());
  const [onboardingState, setOnboardingState] = useState<"closed" | "auto" | "manual">(() => {
    try {
      return typeof localStorage !== "undefined" && !localStorage.getItem(ONBOARDING_STORAGE_KEY) ? "auto" : "closed";
    } catch {
      return "closed";
    }
  });
  const isOnboardingOpen = onboardingState !== "closed";
  const [suggestions, setSuggestions] = useState<ClassificationSuggestion[]>([]);
  const setSuggestionMsg = useCallback((message: string | null) => {
    if (!message) return;
    const isError = /失败|错误/.test(message);
    setSyncToast({
      id: `suggestion-${Date.now()}`,
      message,
      detail: isError ? "优先级规则更新未完成" : "优先级规则已更新",
      type: isError ? "error" : "success",
    });
  }, []);
  const [levelFilter, setLevelFilter] = useState<string>("all");
  const [readStatusFilter, setReadStatusFilter] = useState<string>("all");
  const [triageFilter, setTriageFilter] = useState<string>(
    () => (initialNav.view === "mail" && initialNav.folder !== "outbound" && initialNav.triageFilter === "spam" ? "spam" : "all"),
  );
  const [sortFilter, setSortFilter] = useState<string>("latest");
  const [detailVersion, setDetailVersion] = useState(0);
  const [todayVersion, setTodayVersion] = useState(0);
  const [latestReportDate, setLatestReportDate] = useState<string | null>();
  const [todayReportRequested, setTodayReportRequested] = useState(false);
  const consumeTodayReportRequest = useCallback(() => setTodayReportRequested(false), []);
  const [todayPlanRequested, setTodayPlanRequested] = useState(false);
  const consumeTodayPlanRequest = useCallback(() => setTodayPlanRequested(false), []);
  const [appearanceMode, setAppearanceMode] = useState<AppearanceMode>(() => readStoredAppearanceMode());
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
  const [composeLaunch, setComposeLaunch] = useState<HumanComposeLaunch>({ mode: "new" });
  const [composeId, setComposeId] = useState<string | null>(null);
  const [composeInstance, setComposeInstance] = useState(0);
  const activeComposeSessionRef = useRef<HumanComposeSession | null>(null);
  const composeControllerRef = useRef<ComposeMailLiveController | null>(null);
  const [pendingReplyBackfill, setPendingReplyBackfill] = useState<{
    pending: ReplyDraftBackfillPendingConfirm;
    closeDrawer: () => void;
    error: string | null;
  } | null>(null);
  const [replyBackfillBusy, setReplyBackfillBusy] = useState(false);
  const [replyBackfillAwaitingGuard, setReplyBackfillAwaitingGuard] = useState(false);
  const replyBackfillPreparingRef = useRef(false);
  const openDraftInFlightRef = useRef(false);
  const switchThreadAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => {
    switchThreadAbortRef.current?.abort();
    switchThreadAbortRef.current = null;
  }, []);
  useEffect(() => {
    if (view === "compose") return;
    const activeSession = activeComposeSessionRef.current;
    if (activeSession && activeSession.status !== "discarded" && activeSession.compose_id) {
      setComposeId((prev) => (prev === activeSession.compose_id ? prev : activeSession.compose_id));
    } else if (activeSession?.status === "discarded") {
      setComposeId((prev) => (prev === null ? prev : null));
    }
    setComposeLaunch((prev) => {
      if (!("initialBodyText" in prev) || prev.initialBodyText === undefined) return prev;
      const { initialBodyText: _ignored, ...rest } = prev;
      return rest;
    });
  }, [view]);
  const composeCountKeyRef = useRef<string | null>(null);
  const draftsNavigationRef = useRef<MailDraftsNavigationState | null>(null);
  const [draftsInstance, setDraftsInstance] = useState(0);
  const todayNavigationRef = useRef<TodayViewState | null>(null);
  const [todayInstance, setTodayInstance] = useState(0);
  const mailboxScrollRef = useRef({ key: "", top: 0 });
  const [sentLookup, setSentLookup] = useState<{ session: HumanComposeSession; loading: boolean } | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const readMutations = useRef<Set<number>>(new Set());
  const [isHotkeysOpen, setIsHotkeysOpen] = useState(false);
  const [selectedMailIds, setSelectedMailIds] = useState<Set<number>>(() => new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const lastSelectedAnchorRef = useRef<number | null>(null);

  const [page, setPage] = useState<number>(1);
  const [pageCount, setPageCount] = useState<number>(1);
  const [totalMails, setTotalMails] = useState<number>(0);
  const [limit, setLimit] = useState<number>(100);

  const [searchDraft, setSearchDraft] = useState("");
  const [searchDraftKeywordMode, setSearchDraftKeywordMode] = useState<MailSearchContext["keywordMode"]>("phrase");
  const [searchDraftScope, setSearchDraftScope] = useState<MailSearchContext["filters"]["direction"]>("all");
  const [searchDraftFilters, setSearchDraftFilters] = useState<MailSearchFilters>(DEFAULT_MAIL_SEARCH_FILTERS);
  const [recentSearches, setRecentSearches] = useState<MailSearchRecord[]>([]);
  const [searchContext, setSearchContext] = useState<MailSearchContext>(() => createEmptyMailSearchContext());
  const searchTriageStateRef = useRef(searchContext.filters.triageState);
  searchTriageStateRef.current = searchContext.filters.triageState;
  const [searchOrigin, setSearchOrigin] = useState<SearchOriginSnapshot | null>(null);
  const [searchResults, setSearchResults] = useState<Mail[]>([]);
  const searchResultsRef = useRef(searchResults);
  searchResultsRef.current = searchResults;
  const mailsRef = useRef(mails);
  mailsRef.current = mails;
  const [searchTotal, setSearchTotal] = useState(0);
  const [searchPageCount, setSearchPageCount] = useState(1);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchMeta, setSearchMeta] = useState<MailSearchResponse["search"]>(null);
  const [searchRequestId, setSearchRequestId] = useState<string | null>(null);
  const [searchRetryVersion, setSearchRetryVersion] = useState(0);
  const [searchSelectedEmailId, setSearchSelectedEmailId] = useState<number | null>(null);
  const searchSelectedEmailIdRef = useRef(searchSelectedEmailId);
  searchSelectedEmailIdRef.current = searchSelectedEmailId;
  const [searchSelectedTab, setSearchSelectedTab] = useState<MailDetailTab>("body");
  const [searchDetailStack, setSearchDetailStack] = useState<Array<{ id: number; tab: MailDetailTab }>>([]);
  const [composeReturn, setComposeReturn] = useState<ComposeReturnSnapshot | null>(null);

  const embedMode: EmbedMode = useMemo(() => getEmbedMode(), []);
  const [manualCollapsed, setManualCollapsed] = useState<boolean | null>(() => readSidebarPreference(embedMode));
  const [mailBulkSelectOpen, setMailBulkSelectOpen] = useState(false);
  const compactViewport = useMediaQuery("(max-width: 1119px)");
  const narrowMailboxViewport = useMediaQuery("(max-width: 760px)");
  const effectiveSidebarCollapsed = compactViewport || (manualCollapsed ?? false);
  const [headerLeadingEl, setHeaderLeadingEl] = useState<HTMLDivElement | null>(null);
  const [headerTrailingEl, setHeaderTrailingEl] = useState<HTMLDivElement | null>(null);
  const headerSlotsValue = useMemo(
    () => ({ leadingEl: headerLeadingEl, trailingEl: headerTrailingEl }),
    [headerLeadingEl, headerTrailingEl],
  );
  const handleToggleSidebar = useCallback(() => {
    if (compactViewport) return;
    const next = !effectiveSidebarCollapsed;
    setManualCollapsed(next);
    writeSidebarPreference(embedMode, next);
  }, [compactViewport, effectiveSidebarCollapsed, embedMode]);

  const viewRef = useRef<ViewSnapshot>({
    folder,
    page,
    limit,
    levelFilter,
    readStatusFilter,
    triageFilter,
    sortFilter,
    listMode,
  });
  viewRef.current = {
    folder,
    page,
    limit,
    levelFilter,
    readStatusFilter,
    triageFilter,
    sortFilter,
    listMode,
  };

  const selectionRef = useRef(selection);
  selectionRef.current = selection;

  const listRequestGeneration = useRef(0);
  const listController = useRef<AbortController | null>(null);
  const dashboardRequestGeneration = useRef(0);
  const dashboardController = useRef<AbortController | null>(null);
  const selectionRequestGeneration = useRef(0);
  const selectionController = useRef<AbortController | null>(null);
  const searchRequestGeneration = useRef(0);
  const searchController = useRef<AbortController | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const preserveSearchScopeOnFocus = useRef(false);
  const healthVersion = useRef<number | null>(null);
  const workspaceApi = useMemo(() => createWorkspaceApi(), []);

  const loadSuggestions = () => {
    fetch("/api/classification-suggestions")
      .then((res) => res.json())
      .then((data) => {
        if (data && Array.isArray(data.suggestions)) {
          setSuggestions(data.suggestions.filter((s: ClassificationSuggestion) => s.status === "pending"));
        }
      })
      .catch(() => {});
  };

  useEffect(() => {
    loadSuggestions();
  }, []);

  useEffect(() => {
    const navState: PersistedNavigation = {
      view: view as any,
    };
    if (view === "mail") {
      navState.folder = folder;
      if (folder !== "outbound" && triageFilter === "spam") {
        navState.triageFilter = "spam";
      }
      if (selection?.kind === "mail") {
        navState.mailId = selection.emailId;
        navState.mailTab = selection.initialTab;
        navState.historySample = selection.historySample;
      } else if (selection?.kind === "thread") {
        navState.threadAnchorId = selection.anchorEmailId;
      }
    } else if (view === "knowledge-workbench") {
      navState.knowledgeEntryId = knowledgeSelectedEntryId;
    } else if (view === "actions") {
      navState.actionSourceEmailId = actionSourceEmailId;
    } else if (view === "settings") {
      navState.settingsSection = settingsSection;
      if (settingsSection === "rules") {
        navState.settingsRulesTab = settingsRulesTab;
      } else if (settingsSection === "account" && settingsAccountFocus === "activity") {
        navState.settingsAccountFocus = "activity";
      }
    }
    const prevNav = lastNavViewRef.current;
    const isSpamNav = folder !== "outbound" && triageFilter === "spam" ? "spam" : "all";
    const shouldPush = prevNav !== null
      && !isRestoringPopStateRef.current
      && (prevNav.view !== view || (view === "mail" && (prevNav.folder !== folder || prevNav.triageFilter !== isSpamNav)));
    lastNavViewRef.current = { view, folder, triageFilter: isSpamNav };
    isRestoringPopStateRef.current = false;
    saveNavigationState(navState, { mode: shouldPush ? "push" : "replace" });
    navigationUrlRef.current = window.location.href;
  }, [view, folder, triageFilter, selection, knowledgeSelectedEntryId, actionSourceEmailId, settingsSection, settingsRulesTab, settingsAccountFocus]);

  useEffect(() => {
    const handlePopState = () => {
      const nav = parseNavigationFromUrl();
      const previousUrl = navigationUrlRef.current;
      void requestNavigation(() => {
        isRestoringPopStateRef.current = true;
        queueMicrotask(() => {
          isRestoringPopStateRef.current = false;
        });
        if (nav) {
          setView(nav.view);
          if (nav.folder) setFolder(nav.folder);
          if (nav.view === "mail") {
            setTriageFilter(nav.folder !== "outbound" && nav.triageFilter === "spam" ? "spam" : "all");
            if (nav.mailId) {
              setSelection({ kind: "mail", emailId: nav.mailId, initialTab: nav.mailTab || "body", historySample: nav.historySample });
            } else if (nav.threadAnchorId) {
              setSelection({ kind: "thread", anchorEmailId: nav.threadAnchorId });
            } else {
              setSelection(null);
            }
          } else if (nav.view === "knowledge-workbench") {
            setKnowledgeSelectedEntryId(nav.knowledgeEntryId ?? null);
          } else if (nav.view === "actions") {
            setActionSourceEmailId(nav.actionSourceEmailId ?? null);
          } else if (nav.view === "settings") {
            const nextSection = nav.settingsSection ?? "general";
            setSettingsSection(nextSection);
            setSettingsRulesTab(nextSection === "rules" ? (nav.settingsRulesTab ?? "priority") : "priority");
            setSettingsAccountFocus(nav.settingsAccountFocus ?? null);
            if (nav.settingsAccountFocus === "activity") {
              setSettingsAccountFocusNonce((n) => n + 1);
            }
          } else if (nav.view === "mail-drafts" && nav.mailDraftId) {
            // A newly opened approval link explicitly chooses another proposal;
            // it must not inherit the last in-app list snapshot.
            draftsNavigationRef.current = null;
            setDraftsInstance((current) => current + 1);
          }
        } else {
          setView("today");
          setSelection(null);
        }
      }).then((navigated) => {
        // popstate changes the address before the editor can reject leaving.
        if (!navigated) window.history.replaceState(null, "", previousUrl);
      });
    };

    if (typeof window !== "undefined") {
      window.addEventListener("popstate", handlePopState);
      return () => {
        window.removeEventListener("popstate", handlePopState);
      };
    }
  }, [requestNavigation]);

  useEffect(() => {
    setSelectedMailIds(new Set());
    lastSelectedAnchorRef.current = null;
  }, [
    view,
    folder,
    listMode,
    page,
    limit,
    levelFilter,
    readStatusFilter,
    triageFilter,
    sortFilter,
    searchContext.query,
    searchContext.keywordMode,
    searchContext.sort,
    searchContext.page,
    searchContext.filters,
  ]);

  const handleAcceptSuggestion = async (s: ClassificationSuggestion) => {
    try {
      const res = await fetch(`/api/classification-suggestions/${s.id}/accept`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
      });
      const result = await res.json();
      if (!res.ok) throw new Error(result.message || "采纳规则失败");
      setSuggestionMsg(`已将规则 ${s.pattern} -> ${formatPriorityLabel(s.proposed_level)} 写入优先级规则`);
      setTimeout(() => setSuggestionMsg(null), 4000);
      loadSuggestions();
      fetchMailbox();
    } catch (err) {
      setSuggestionMsg(err instanceof Error ? err.message : "采纳失败");
    }
  };

  const handleRejectSuggestion = async (s: ClassificationSuggestion) => {
    try {
      const res = await fetch(`/api/classification-suggestions/${s.id}/reject`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
      });
      const result = await res.json();
      if (!res.ok) throw new Error(result.message || "忽略规则失败");
      loadSuggestions();
    } catch (err) {
      setSuggestionMsg(err instanceof Error ? err.message : "忽略失败");
    }
  };

  const invalidateMailbox = () => {
    listRequestGeneration.current += 1;
    listController.current?.abort();
    listController.current = null;
  };

  const invalidateSelection = () => {
    selectionRequestGeneration.current += 1;
    selectionController.current?.abort();
    selectionController.current = null;
    setSentLookup(null);
  };

  const fetchMailbox = (snapshot: ViewSnapshot = viewRef.current, options: { preserveRows?: boolean; isBackgroundRefresh?: boolean } = {}) => {
    const preserveRows = options.preserveRows ?? true;
    const isBackgroundRefresh = options.isBackgroundRefresh ?? false;
    const requestGeneration = ++listRequestGeneration.current;
    listController.current?.abort();
    const controller = new AbortController();
    listController.current = controller;
    const endpoint = snapshot.listMode === "thread" ? "/api/threads" : "/api/emails";
    let url = `${endpoint}?direction=${snapshot.folder}&page=${snapshot.page}&limit=${snapshot.limit}`;
    if (snapshot.levelFilter !== "all") url += `&level=${encodeURIComponent(snapshot.levelFilter)}`;
    if (snapshot.folder !== "outbound" && snapshot.readStatusFilter !== "all") url += `&read_status=${encodeURIComponent(snapshot.readStatusFilter)}`;
    if (snapshot.folder !== "outbound" && snapshot.triageFilter !== "all") url += `&triage_state=${encodeURIComponent(snapshot.triageFilter)}`;
    if (snapshot.sortFilter !== "latest") url += `&sort=${encodeURIComponent(snapshot.sortFilter)}`;

    if (!isBackgroundRefresh) {
      setListLoading(true);
    }
    setListError(null);
    if (!preserveRows) {
      if (snapshot.listMode === "thread") setThreads([]);
      else setMails([]);
    }

    fetch(url, { signal: controller.signal })
      .then(readListResponse)
      .then((result) => {
        if (controller.signal.aborted || requestGeneration !== listRequestGeneration.current) return;
        const nextPageCount = Math.max(Number(result.pageCount) || 1, 1);
        if (nextPageCount < snapshot.page) {
          setPageCount(nextPageCount);
          setTotalMails(Number(result.total ?? result.count) || 0);
          setListLoading(false);
          setPage(Math.max(1, nextPageCount));
          return;
        }
        const rows = Array.isArray(result.results) ? result.results : [];
        const currentSelection = selectionRef.current;
        if (!isBackgroundRefresh) {
          sessionReadPinnedMailIdsRef.current.clear();
          sessionReadPinnedThreadIdsRef.current.clear();
        }
        if (snapshot.listMode === "thread") {
          setThreads((prev) => {
            if (!isBackgroundRefresh || snapshot.readStatusFilter !== "unread") {
              return rows as ThreadSummary[];
            }
            return mergeRetainedUnreadRows(
              prev,
              rows as ThreadSummary[],
              (t) => t.anchor_email_id,
              (item) => (
                sessionReadPinnedThreadIdsRef.current.has(item.anchor_email_id)
                || (currentSelection?.kind === "thread" && item.anchor_email_id === currentSelection.anchorEmailId)
              ),
            );
          });
        } else {
          setMails((prev) => {
            if (!isBackgroundRefresh || snapshot.readStatusFilter !== "unread") {
              return rows as Mail[];
            }
            return mergeRetainedUnreadRows(
              prev,
              rows as Mail[],
              (m) => m.id,
              (item) => (
                mailMatchesTriageFilter(item, snapshot.triageFilter)
                && (
                  sessionReadPinnedMailIdsRef.current.has(item.id)
                  || (currentSelection?.kind === "mail" && item.id === currentSelection.emailId)
                )
              ),
            );
          });
        }
        setTotalMails(Number(result.total ?? result.count) || 0);
        setPageCount(nextPageCount);
        setListLoading(false);
        setListError(null);
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted || requestGeneration !== listRequestGeneration.current) return;
        setListLoading(false);
        setListError(reason instanceof Error ? reason.message : "无法加载邮件列表");
      })
      .finally(() => {
        if (listController.current === controller) listController.current = null;
      });
  };

  const refreshDashboard = () => {
    const generation = ++dashboardRequestGeneration.current;
    dashboardController.current?.abort();
    const controller = new AbortController();
    dashboardController.current = controller;
    fetch("/api/dashboard", { signal: controller.signal, cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((next) => {
        if (!next || controller.signal.aborted || generation !== dashboardRequestGeneration.current) return;
        updateIfChanged(setDashboard, projectDashboard(next), isSameDisplayState);
      })
      .catch(() => {})
      .finally(() => {
        if (dashboardController.current === controller) dashboardController.current = null;
      });
    fetch("/api/today/work-summary", { signal: controller.signal, cache: "no-store", credentials: "same-origin" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!data || typeof data !== "object" || controller.signal.aborted || generation !== dashboardRequestGeneration.current) return;
        if ("pending_actions_total" in data || "unverified_deliveries_count" in data || "failed_jobs_count" in data) {
          applyWorkAlerts(data as TodayWorkSummary);
        }
      })
      .catch(() => {});
  };
  refreshDashboardRef.current = refreshDashboard;

  const refreshDashboardAndMailbox = () => {
    refreshDashboard();
    if (activeViewRef.current === "mail") {
      mailboxStaleRef.current = false;
      fetchMailbox(viewRef.current, { preserveRows: true, isBackgroundRefresh: true });
    } else {
      mailboxStaleRef.current = true;
    }
  };

  const refreshForExternalDataChange = () => {
    refreshDashboardAndMailbox();
    if (
      (activeViewRef.current === "mail" && selectionRef.current !== null)
      || activeViewRef.current === "search"
    ) {
      setDetailVersion((v) => v + 1);
    }
    if (activeViewRef.current === "today") {
      setTodayVersion((v) => v + 1);
    }
  };
  refreshForExternalDataChangeRef.current = refreshForExternalDataChange;

  const rememberComposeSession = (session: HumanComposeSession) => {
    activeComposeSessionRef.current = session;
    const countKey = session.compose_id ? `${session.compose_id}:${session.status}` : null;
    if (countKey && countKey !== composeCountKeyRef.current) {
      composeCountKeyRef.current = countKey;
      refreshDashboard();
    }
  };

  const refreshAfterDelivery = (result: HumanComposeSendResult) => {
    if (result.status !== "sent_verified" && result.status !== "sent_unverified") return;
    if (result.status === "sent_verified") {
      pendingComposeSentToastRef.current = true;
    }
    // Re-read authoritative state; a server-accepted but unverified delivery must
    // not optimistically complete an action item or be treated as permission to resend.
    refreshDashboardAndMailbox();
    setDetailVersion((value) => value + 1);
    setTodayVersion((value) => value + 1);
    setSearchRetryVersion((value) => value + 1);
  };

  const requestSync = (type: "fetch" | "fetchSent") => {
    if (syncRunning || activeJobId !== null || syncLockRef.current) {
      return;
    }
    syncLockRef.current = true;
    executeSync(type).finally(() => {
      setTimeout(() => {
        syncLockRef.current = false;
      }, 1500);
    });
  };
  requestSyncRef.current = requestSync;

  const parseSyncJobSummary = (log?: string): { inserted: number; enriched: number; failed: number } | null => {
    if (!log) return null;
    const start = log.lastIndexOf("{");
    const end = log.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      const parsed = JSON.parse(log.slice(start, end + 1)) as Record<string, unknown>;
      if (typeof parsed.inserted !== "number") return null;
      return {
        inserted: parsed.inserted,
        enriched: typeof parsed.enriched === "number" ? parsed.enriched : 0,
        failed: typeof parsed.failed === "number" ? parsed.failed : 0,
      };
    } catch {
      return null;
    }
  };

  const formatSyncOutcomeMessage = (
    job: { status: string; log?: string; error?: string },
    jobType: "fetch" | "fetchSent" | null,
  ): string => {
    const label = jobType === "fetchSent" ? "发件" : "收件";
    if (job.status === "succeeded") {
      const summary = parseSyncJobSummary(job.log);
      if (!summary) return `${label}同步成功`;
      if (summary.inserted > 0 && summary.failed > 0) {
        return `${label}同步完成：新增 ${summary.inserted} 封，${summary.failed} 封待重试`;
      }
      if (summary.inserted > 0) {
        return `${label}同步成功：新增 ${summary.inserted} 封邮件`;
      }
      if (summary.failed > 0) {
        return `${label}同步完成：暂无新邮件，${summary.failed} 封待重试`;
      }
      return `${label}同步完成：暂无新邮件`;
    }
    const detail = job.error?.trim();
    return detail ? `${label}同步失败：${detail}` : `${label}同步失败`;
  };

  const executeSync = async (type: "fetch" | "fetchSent") => {
    setSyncMsg(null);
    setSyncRunning(true);
    setActiveJobType(type);
    clearToastAutoDismiss();
    setSyncToast({
      id: `sync-start-${++toastSeqRef.current}-${Date.now()}`,
      message: `已启动${type === "fetch" ? "收件" : "发件"}增量同步`,
      type: "running",
      syncKind: type,
    });
    try {
      const response = await fetch("/api/jobs", {
        method: "POST",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
        body: JSON.stringify({ type }),
      });
      const result = await response.json();
      if (result.job) {
        setActiveJobId(Number(result.job.id));
      } else {
        const errorMsg = result.message || "同步未能启动";
        setSyncMsg(errorMsg);
        setSyncRunning(false);
        setActiveJobType(null);
        setSyncToast({
          id: String(Date.now()),
          message: errorMsg,
          type: "error",
          syncKind: type,
        });
      }
    } catch {
      const errorMsg = "无法连接同步服务";
      setSyncMsg(errorMsg);
      setSyncRunning(false);
      setActiveJobType(null);
      setSyncToast({
        id: String(Date.now()),
        message: errorMsg,
        type: "error",
        syncKind: type,
      });
    }
  };

  const activeJobTypeRef = useRef(activeJobType);
  activeJobTypeRef.current = activeJobType;
  const [realtimeOnline, setRealtimeOnline] = useState(false);
  const pollActiveJobRef = useRef<((options?: { replacePending?: boolean; mailboxRefreshed?: boolean }) => void) | null>(null);

  useEffect(() => {
    if (activeJobId === null) return;
    let settled = false;
    let pending: { controller: AbortController; mailboxRefreshed: boolean } | null = null;
    const pollJob = ({ replacePending = false, mailboxRefreshed = false } = {}) => {
      if (settled || (pending && !replacePending)) return;
      const request = {
        controller: new AbortController(),
        mailboxRefreshed: mailboxRefreshed || pending?.mailboxRefreshed === true,
      };
      pending?.controller.abort();
      pending = request;
      fetch("/api/jobs", { signal: request.controller.signal })
        .then((res) => res.json() as Promise<JobResponse>)
        .then((data) => {
          if (settled || request.controller.signal.aborted) return;
          const current = data.current && data.current.id === activeJobId ? data.current : null;
          const history = data.history?.find((item) => item.id === activeJobId) || null;
          const job = current || history;
          if (job && ["succeeded", "failed", "interrupted"].includes(job.status)) {
            settled = true;
            pollActiveJobRef.current = null;
            setActiveJobId(null);
            setSyncRunning(false);
            const isSuccess = job.status === "succeeded";
            const jobType = activeJobTypeRef.current;
            const outcomeMessage = formatSyncOutcomeMessage(job, jobType);
            if (!isSuccess) {
              setSyncMsg(outcomeMessage);
            }
            const syncToastId = `sync-${++toastSeqRef.current}-${Date.now()}`;
            setSyncToast({
              id: syncToastId,
              message: outcomeMessage,
              type: isSuccess ? "success" : "error",
              syncKind: jobType || "fetch",
            });
            setActiveJobType(null);
            if (!request.mailboxRefreshed) refreshForExternalDataChangeRef.current();

            if (isSuccess) {
              scheduleToastAutoDismiss(syncToastId, 4000);
            } else {
              clearToastAutoDismiss();
            }
          }
        })
        .catch(() => {})
        .finally(() => {
          if (pending === request) pending = null;
        });
    };
    pollActiveJobRef.current = pollJob;
    return () => {
      settled = true;
      pending?.controller.abort();
      if (pollActiveJobRef.current === pollJob) pollActiveJobRef.current = null;
    };
  }, [activeJobId]);

  useEffect(() => {
    if (activeJobId === null) return;
    pollActiveJobRef.current?.({ replacePending: true });
    const interval = setInterval(() => pollActiveJobRef.current?.(), realtimeOnline ? 6000 : 2000);
    return () => clearInterval(interval);
  }, [activeJobId, realtimeOnline]);

  useEffect(() => {
    let disposed = false;
    let realtimeConnected = false;
    let hasReceivedReady = false;
    let refreshAfterReconnect = false;
    const observeExternalVersion = (version: number | null): boolean => {
      if (version === null || !Number.isSafeInteger(version)) return false;
      if (healthVersion.current === null) {
        healthVersion.current = version;
        return false;
      }
      if (version > healthVersion.current) {
        healthVersion.current = version;
        return true;
      }
      return false;
    };

    const pollHealth = () => fetch("/api/health", { headers: { "x-zymail-ui": "1" } })
      .then(async (response) => {
        if (!response.ok) throw new Error("本地服务暂不可用");
        return response.json() as Promise<HealthResponse>;
      })
      .then((next) => {
        if (disposed) return;
        const version = Number(next.dataVersion ?? 0);
        if (observeExternalVersion(version)) {
          refreshForExternalDataChangeRef.current();
        }
        updateIfChanged(setHealth, projectHealth(next), isSameDisplayState);
        if (next.systemOverall) setSystemOverall(next.systemOverall);
        setError(null);
      })
      .catch((reason: unknown) => {
        if (!disposed && !applyingRestartExpectedRef.current) {
          setError(reason instanceof Error ? reason.message : "本地服务暂不可用");
        }
      });

    let interval: ReturnType<typeof setInterval> | null = null;
    const schedulePoll = (intervalMs: number) => {
      if (interval !== null) clearInterval(interval);
      interval = setInterval(pollHealth, intervalMs);
    };

    pollHealth();
    schedulePoll(15000);
    refreshDashboard();

    const unsubscribeMutationVersion = subscribeMutationDataVersion((version, beforeVersion) => {
      healthVersion.current = nextHealthVersionOnMutation(healthVersion.current, version, beforeVersion);
      if (activeViewRef.current !== "mail") {
        mailboxStaleRef.current = true;
        refreshDashboardRef.current();
      }
    });

    let unsubscribeRealtime: (() => void) | null = null;
    void ensureLocalSession()
      .catch(() => false)
      .then(() => {
        if (disposed) return;
        unsubscribeRealtime = subscribeRealtimeEvents({
          onReady: (evt) => {
            if (disposed) return;
            const version = typeof evt.dataVersion === "number" ? evt.dataVersion : null;
            const shouldRefresh = observeExternalVersion(version) || evt.refreshMailbox === true || refreshAfterReconnect;
            hasReceivedReady = true;
            refreshAfterReconnect = false;
            if (shouldRefresh) {
              refreshForExternalDataChangeRef.current();
              void pollHealth();
            }
          },
          onChange: (evt) => {
            if (disposed) return;
            const version = typeof evt.dataVersion === "number" ? evt.dataVersion : null;
            const useVersion = ["sync_status", "draft_changed", "data_version"].includes(evt.type ?? "");
            const mailboxRefreshed = observeExternalVersion(version) || evt.refreshMailbox === true || !useVersion;
            if (mailboxRefreshed) {
              refreshForExternalDataChangeRef.current();
            } else if (evt.type === "draft_changed") {
              refreshDashboardRef.current();
            }
            // The debounced stream can merge a job settlement with another change type.
            pollActiveJobRef.current?.({ replacePending: true, mailboxRefreshed });
            if (mailboxRefreshed || evt.type === "sync_status") void pollHealth();
          },
          onConnectionChange: (connected) => {
            if (disposed || realtimeConnected === connected) return;
            realtimeConnected = connected;
            if (!connected && hasReceivedReady) refreshAfterReconnect = true;
            setRealtimeOnline(connected);
            schedulePoll(connected ? 60000 : 15000);
          },
        });
      });

    return () => {
      disposed = true;
      realtimeConnected = false;
      if (interval !== null) clearInterval(interval);
      unsubscribeMutationVersion();
      unsubscribeRealtime?.();
    };
  }, []);

  useEffect(() => subscribeAppearanceChanges(({ mode }) => {
    setAppearanceMode(mode);
  }), []);

  const [desktopUpdateState, setDesktopUpdateState] = useState<DesktopUpdateSnapshot | null>(null);
  const desktopUpdateStateRef = useRef<DesktopUpdateSnapshot | null>(null);
  desktopUpdateStateRef.current = desktopUpdateState;
  const [desktopUpdateRestarting, setDesktopUpdateRestarting] = useState(false);
  const desktopUpdateRestartingRef = useRef(false);
  const desktopUpdateCheckingRef = useRef(false);
  const handleRestartToUpdateRef = useRef<() => void>(() => {});

  const confirmUnsavedGuard = useCallback(async (): Promise<boolean> => {
    if (navigationPendingRef.current) {
      setNavigationError("上一步导航尚未完成，请稍候再试。");
      return false;
    }
    const guard = navigationGuardRef.current;
    if (!guard) {
      setNavigationError(null);
      return true;
    }
    navigationPendingRef.current = true;
    const originView = activeViewRef.current;
    try {
      if (!await guard() || activeViewRef.current !== originView) return false;
      setNavigationError(null);
      return true;
    } catch {
      setNavigationError("暂时无法确认草稿是否已保存，请留在当前页面重试。");
      return false;
    } finally {
      navigationPendingRef.current = false;
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    let stopUpdateEvents: (() => void) | null = null;
    void loadRuntimeSurface()
      .then(async (surface) => {
        if (cancelled || surface.surface !== "standalone-desktop") return;

        // Keep preference hydration isolated so a failure never blocks updater subscription.
        try {
          const prefs = await fetchDesktopPreferences(surface);
          if (!cancelled && prefs?.appearance_mode) {
            applyAppearanceMode(prefs.appearance_mode);
            setAppearanceMode(prefs.appearance_mode);
          }
        } catch {
          // Ignore preference read failures on boot.
        }

        if (cancelled) return;
        try {
          let receivedLiveEvent = false;
          await new Promise<void>((resolve) => {
            stopUpdateEvents = subscribeDesktopUpdateState(
              (next) => {
                receivedLiveEvent = true;
                if (!cancelled) setDesktopUpdateState(next);
              },
              surface,
              { onReady: resolve },
            );
          });
          if (cancelled) {
            stopUpdateEvents?.();
            return;
          }
          const initialUpdate = await fetchDesktopUpdateStatus(surface);
          if (!cancelled && !receivedLiveEvent && initialUpdate) {
            setDesktopUpdateState(initialUpdate);
          }
        } catch {
          // Ignore updater init failures on boot.
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      stopUpdateEvents?.();
    };
  }, []);

  const extractInvokeError = (err: unknown, fallback: string): string => {
    if (typeof err === "string" && err.trim()) return err.trim();
    if (err instanceof Error && err.message.trim()) return err.message.trim();
    return fallback;
  };

  const handleCheckDesktopUpdate = useCallback((downloadNow = false) => {
    if (desktopUpdateCheckingRef.current) return;
    desktopUpdateCheckingRef.current = true;
    void (async () => {
      try {
        const surface = getCachedRuntimeSurface() ?? await loadRuntimeSurface();
        if (surface.surface !== "standalone-desktop" || !hasTauriBridge()) {
          throw new Error("当前运行环境未连接桌面更新通道，请在桌面应用内重试");
        }
        const next = await checkDesktopUpdate({ downloadNow }, surface);
        if (next === null) {
          throw new Error("桌面更新通道暂不可用，请稍后重试");
        }
        setDesktopUpdateState(next);
      } catch (err) {
        setSyncToast({
          id: `update-check-error-${Date.now()}`,
          message: extractInvokeError(err, "检查更新失败，请稍后重试"),
          detail: "请检查网络或打开更新设置重试",
          type: "error",
          actionLabel: "查看更新",
          onAction: () => {
            setSyncToast(null);
            openSettingsRef.current("shortcuts");
          },
        });
      } finally {
        desktopUpdateCheckingRef.current = false;
      }
    })();
  }, []);

  const handleRestartToUpdate = useCallback(() => {
    if (desktopUpdateRestartingRef.current) return;
    desktopUpdateRestartingRef.current = true;
    void (async () => {
      try {
        const surface = getCachedRuntimeSurface() ?? await loadRuntimeSurface();
        if (surface.surface !== "standalone-desktop" || !hasTauriBridge()) {
          throw new Error("当前运行环境未连接桌面更新通道，请在桌面应用内重试");
        }
        const allowed = await confirmUnsavedGuard();
        if (!allowed) {
          desktopUpdateRestartingRef.current = false;
          return;
        }
        setDesktopUpdateRestarting(true);
        const result = await restartToApplyDesktopUpdate(surface);
        if (result === null) {
          throw new Error("桌面更新通道暂不可用，请稍后重试");
        }
      } catch (err) {
        desktopUpdateRestartingRef.current = false;
        setDesktopUpdateRestarting(false);
        setSyncToast({
          id: `update-restart-error-${Date.now()}`,
          message: extractInvokeError(err, "重启升级失败，请稍后重试"),
          detail: "请查看更新状态或稍后重试",
          type: "error",
          actionLabel: "查看更新",
          onAction: () => {
            setSyncToast(null);
            openSettingsRef.current("shortcuts");
          },
        });
      }
    })();
  }, [confirmUnsavedGuard]);
  handleRestartToUpdateRef.current = handleRestartToUpdate;

  const handleAppearanceModeChange = useCallback((mode: AppearanceMode) => {
    applyAppearanceMode(mode);
    setAppearanceMode(mode);
    const cached = getCachedRuntimeSurface();
    if (cached?.surface === "standalone-desktop") {
      void setDesktopAppearanceMode(mode, cached).catch(() => {});
    }
  }, []);

  useEffect(() => subscribeTrayCommand((event) => {
    switch (event.action) {
      case "sync_inbox":
        requestSyncRef.current("fetch");
        break;
      case "sync_outbound":
        requestSyncRef.current("fetchSent");
        break;
      case "print_current":
        if (typeof window !== "undefined" && typeof window.print === "function") {
          window.print();
        }
        break;
      case "new_compose":
        openHumanComposeRef.current({ mode: "new" });
        break;
      case "open_settings":
        openSettingsRef.current();
        break;
      case "open_update":
        openUpdateFromMenuRef.current();
        break;
      case "restart_to_update":
        handleRestartToUpdateRef.current();
        break;
      case "open_plan_today":
        openPlanTodayRef.current();
        break;
      case "open_daily_report":
        openDailyReportRef.current();
        break;
      case "open_onboarding":
        setOnboardingState("manual");
        break;
      case "open_hotkeys":
        setIsHotkeysOpen(true);
        break;
      case "toggle_sidebar":
        handleToggleSidebarRef.current();
        break;
      case "toggle_split":
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("zymail:menu-action", { detail: { action: "toggle_split" } }));
        }
        break;
      case "mail_reply":
      case "mail_reply_all":
      case "mail_forward":
      case "mail_mark_handled":
      case "mail_snooze":
        menuMailActionRef.current(event.action);
        break;
      case "focus_search":
        setIsCommandPaletteOpen(true);
        break;
      case "navigate:today":
        void navigateSlotRef.current(1);
        break;
      case "navigate:inbox":
        void navigateSlotRef.current(2);
        break;
      case "navigate:outbound":
        void navigateSlotRef.current(3);
        break;
      case "navigate:drafts":
        void navigateSlotRef.current(4);
        break;
      case "navigate:actions":
        void navigateSlotRef.current(5);
        break;
      case "navigate:knowledge":
        void navigateSlotRef.current(6);
        break;
      case "navigate:spam":
        void navigateSlotRef.current(7);
        break;
      default:
        break;
    }
  }), []);

  useEffect(() => {
    const preventFileNavigationDragOver = (event: DragEvent) => {
      if (event.defaultPrevented) return;
      if (event.dataTransfer?.types?.includes("Files")) {
        event.preventDefault();
        event.dataTransfer.dropEffect = "none";
      }
    };
    const preventFileNavigationDrop = (event: DragEvent) => {
      if (event.defaultPrevented) return;
      if (event.dataTransfer?.types?.includes("Files")) {
        event.preventDefault();
      }
    };
    window.addEventListener("dragover", preventFileNavigationDragOver);
    window.addEventListener("drop", preventFileNavigationDrop);
    return () => {
      window.removeEventListener("dragover", preventFileNavigationDragOver);
      window.removeEventListener("drop", preventFileNavigationDrop);
    };
  }, []);

  useEffect(() => subscribeDownloadFinished((event) => {
    presentDownloadFinished(event, {
      setToast: setSyncToast,
      reveal: revealDownloadedFile,
    });
  }), []);

  const refreshHealthNow = useCallback(async () => {
    try {
      const response = await fetch("/api/health", { headers: { "x-zymail-ui": "1" } });
      if (!response.ok) throw new Error("本地服务暂不可用");
      const next = await response.json() as HealthResponse;
      const version = Number(next.dataVersion ?? 0);
      if (healthVersion.current === null) {
        healthVersion.current = version;
      } else if (version > healthVersion.current) {
        healthVersion.current = version;
        refreshForExternalDataChangeRef.current();
      }
      updateIfChanged(setHealth, projectHealth(next), isSameDisplayState);
      if (next.systemOverall) setSystemOverall(next.systemOverall);
      setError(null);
    } catch (reason) {
      if (!applyingRestartExpectedRef.current) {
        setError(reason instanceof Error ? reason.message : "本地服务暂不可用");
      }
    }
  }, []);

  const acceptUpdateStatus = useCallback((result: WorkbenchUpdateStatus) => {
    disconnectSinceRef.current = null;
    setUpdateReconnectDelayed(false);
    setUpdateReconnecting(false);
    updateIfChanged(setUpdateStatus, result);

    const apply = result.apply;
    if (apply?.state === "running") {
      applyingRestartExpectedRef.current = true;
      setIsApplyingUpdate(true);
      setVerifiedUpdate(null);
      setUpdateActionError(null);
      return;
    }

    const wasApplying = applyingRestartExpectedRef.current;
    applyingRestartExpectedRef.current = false;
    setIsApplyingUpdate(false);
    const currentVersion = normalizeAppVersion(result.current_version);
    if (currentVersion && apply?.state === "ready" && normalizeAppVersion(apply.target_version) === currentVersion) {
      const receipt = `${apply.candidate_id}:${apply.updated_at}`;
      const versionDiffers = currentVersion !== normalizeAppVersion(APP_VERSION);
      setVerifiedUpdate((existing) => versionDiffers
        ? existing?.receipt === receipt ? existing : { receipt, version: currentVersion }
        : null);
      if (handledUpdateReceipt.current === receipt) return;
      handledUpdateReceipt.current = receipt;
      setUpdateActionError(null);
      if (wasApplying || versionDiffers) {
        setError(null);
        refreshForExternalDataChangeRef.current();
        void refreshHealthNow();
      }
    } else {
      setVerifiedUpdate((existing) => currentVersion && existing?.version !== currentVersion ? null : existing);
      if (wasApplying && !apply) {
        setUpdateActionError({ message: "暂时没有收到安装结果。请重新检查更新状态。", lastVerifiedAt: result.last_success_at });
      }
    }
  }, [refreshHealthNow]);

  const checkUpdateStatus = useCallback(async () => {
    if (checkingUpdateRef.current || applyingRestartExpectedRef.current) return;
    checkingUpdateRef.current = true;
    updateStatusRequest.current?.abort();
    setIsCheckingUpdate(true);
    try {
      const response = await fetch("/api/update/check", {
        method: "POST",
        headers: {
          "x-zymail-ui": "1",
          "sec-fetch-site": "same-origin",
        },
        credentials: "same-origin",
        cache: "no-store",
      });
      if (!response.ok) {
        const err = await response.json().catch(() => null);
        setUpdateActionError({
          message: updateErrorHint(err?.code) ?? "暂时无法检查更新，请稍后重试。",
          lastVerifiedAt: updateLastVerifiedAt,
        });
        return;
      }
      const result = await response.json() as WorkbenchUpdateStatus;
      if (!result?.status) throw new Error("Missing update status");
      acceptUpdateStatus(result);
      if (result.status === "check_failed" && result.apply?.state !== "running") {
        setUpdateActionError({
          message: updateErrorHint(result.error?.code) ?? "暂时无法检查更新，请稍后重试。",
          lastVerifiedAt: result.last_success_at ?? updateLastVerifiedAt,
        });
      } else {
        setUpdateActionError(null);
      }
    } catch {
      setUpdateActionError({ message: "暂时无法检查更新，请稍后重试。", lastVerifiedAt: updateLastVerifiedAt });
    } finally {
      checkingUpdateRef.current = false;
      setIsCheckingUpdate(false);
    }
  }, [acceptUpdateStatus, updateLastVerifiedAt]);

  const applySoftwareUpdate = useCallback(async (candidateId: string, targetVersion: string) => {
    if (applyingUpdateRef.current || applyingRestartExpectedRef.current || checkingUpdateRef.current) return;
    applyingUpdateRef.current = true;
    applyingRestartExpectedRef.current = true;
    updateStatusRequest.current?.abort();
    disconnectSinceRef.current = null;
    setUpdateReconnectDelayed(false);
    setUpdateReconnecting(false);
    setVerifiedUpdate(null);
    setIsApplyingUpdate(true);
    setUpdateActionError(null);
    try {
      const response = await fetch("/api/update/apply", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-zymail-ui": "1",
          "sec-fetch-site": "same-origin",
        },
        credentials: "same-origin",
        cache: "no-store",
        body: JSON.stringify({ candidate_id: candidateId }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        applyingRestartExpectedRef.current = false;
        setIsApplyingUpdate(false);
        setUpdateActionError({
          message: updateErrorHint(payload?.code) ?? "无法启动更新，请稍后重试。",
          ...(needsFreshUpdateCheck(payload?.code) ? { lastVerifiedAt: updateLastVerifiedAt } : {}),
        });
        return;
      }
      if (payload?.status) {
        acceptUpdateStatus(payload as WorkbenchUpdateStatus);
      } else {
        setUpdateStatus((current) => current ? {
          ...current,
          apply: {
            candidate_id: candidateId,
            target_version: targetVersion,
            state: "running",
            phase: "preparing",
            message: "正在下载并校验更新包…",
            started_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            error_code: null,
            job_id: null,
            resume_available: false,
          },
        } : current);
      }
    } catch {
      applyingRestartExpectedRef.current = false;
      setIsApplyingUpdate(false);
      setUpdateActionError({ message: "更新请求未收到回执。请重新检查更新状态。", lastVerifiedAt: updateLastVerifiedAt });
    } finally {
      applyingUpdateRef.current = false;
    }
  }, [acceptUpdateStatus, updateLastVerifiedAt]);

  const refreshUpdateStatus = useCallback(async () => {
    if (embedMode === "desktop") return;
    if ((updateStatusRequest.current && !updateStatusRequest.current.signal.aborted) ||
        checkingUpdateRef.current || applyingUpdateRef.current) return;
    const request = new AbortController();
    updateStatusRequest.current = request;
    try {
      const response = await fetch("/api/update/status", {
        credentials: "same-origin", cache: "no-store",
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(UPDATE_STATUS_TIMEOUT_MS)]),
      });
      if (!response.ok) throw new Error("Local update status is unavailable");
      const result = await response.json() as WorkbenchUpdateStatus;
      if (request.signal.aborted) return;
      if (!result?.status) throw new Error("Missing update status");
      acceptUpdateStatus(result);
    } catch {
      if (request.signal.aborted) return;
      if (applyingRestartExpectedRef.current) {
        const nowMs = Date.now();
        if (disconnectSinceRef.current === null) {
          disconnectSinceRef.current = nowMs;
        } else if (nowMs - disconnectSinceRef.current >= UPDATE_RECONNECT_DELAY_MS) {
          setUpdateReconnectDelayed(true);
        }
        setUpdateReconnecting(true);
      } else {
        setUpdateStatus(null);
      }
    } finally {
      if (updateStatusRequest.current === request) updateStatusRequest.current = null;
    }
  }, [acceptUpdateStatus, embedMode]);

  const reloadWorkbenchPage = useCallback(() => {
    if (view === "compose") return;
    void requestNavigation(() => {
      window.location.reload();
    }).then((navigated) => {
      if (!navigated) setUpdateOpener(null);
    });
  }, [requestNavigation, view]);

  const applyRunning = isApplyingUpdate || updateStatus?.apply?.state === "running";
  const watchingFirstCheck = Boolean(updateOpener) && (
    updateStatus?.error?.code === "UPDATE_CHECK_NOT_RUN" || isUpdateCheckRunning(updateStatus)
  );
  const updateStatusPollMs = applyRunning
    ? updateReconnectDelayed ? UPDATE_RECONNECT_POLL_MS : UPDATE_APPLY_POLL_MS
    : watchingFirstCheck ? UPDATE_CHECK_POLL_MS : UPDATE_STATUS_POLL_MS;

  useEffect(() => {
    if (embedMode === "desktop") return;
    const refreshWhenVisible = () => { if (!document.hidden) void refreshUpdateStatus(); };
    refreshWhenVisible();
    window.addEventListener("focus", refreshWhenVisible);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      window.removeEventListener("focus", refreshWhenVisible);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
      updateStatusRequest.current?.abort();
    };
  }, [embedMode, refreshUpdateStatus]);

  useEffect(() => {
    const selectors = ".settings-content-pane, .archetype-canvas";
    document.querySelectorAll<HTMLElement>(selectors).forEach((el) => {
      el.scrollTop = 0;
    });
  }, [view]);

  useEffect(() => {
    if (embedMode === "desktop") return;
    const refreshWhenVisible = () => { if (!document.hidden) void refreshUpdateStatus(); };
    const interval = setInterval(refreshWhenVisible, updateStatusPollMs);
    return () => clearInterval(interval);
  }, [embedMode, refreshUpdateStatus, updateStatusPollMs]);

  const previousFolder = useRef(folder);
  const previousListMode = useRef(listMode);

  useEffect(() => {
    const folderOrModeChanged = previousFolder.current !== folder || previousListMode.current !== listMode;
    previousFolder.current = folder;
    previousListMode.current = listMode;
    mailboxStaleRef.current = false;
    fetchMailbox(viewRef.current, { preserveRows: !folderOrModeChanged });
  }, [folder, listMode, levelFilter, readStatusFilter, triageFilter, sortFilter, page, limit]);

  useEffect(() => {
    if (view === "mail" && mailboxStaleRef.current) {
      mailboxStaleRef.current = false;
      fetchMailbox(viewRef.current, { preserveRows: true, isBackgroundRefresh: true });
    }
  }, [view]);

  const searchQuery = searchContext.query;
  const searchKeywordMode = searchContext.keywordMode;
  const searchFilters = searchContext.filters;
  const searchPage = searchContext.page;
  const searchPageSize = searchContext.pageSize;
  const searchSort = searchContext.sort;

  useEffect(() => {
    searchController.current?.abort();
    searchController.current = null;
    if (view !== "search" || !isMailSearchContextEffective(searchContext)) {
      searchRequestGeneration.current += 1;
      setSearchResults([]);
      setSearchTotal(0);
      setSearchPageCount(1);
      setSearchMeta(null);
      setSearchRequestId(null);
      setSearchLoading(false);
      return undefined;
    }

    const requestGeneration = ++searchRequestGeneration.current;
    const controller = new AbortController();
    searchController.current = controller;
    setSearchLoading(true);
    setSearchError(null);

    workspaceApi.mailSearch(toMailSearchQuery(searchContext), controller.signal)
      .then((result) => {
        if (controller.signal.aborted || requestGeneration !== searchRequestGeneration.current) return;
        const nextPageCount = Math.max(Number(result.pageCount) || 1, 1);
        if (nextPageCount < searchPage) {
          setSearchContext((current) => ({ ...current, page: nextPageCount }));
          return;
        }
        setSearchResults(Array.isArray(result.results) ? result.results : []);
        setSearchTotal(Number(result.total ?? result.count) || 0);
        setSearchPageCount(nextPageCount);
        setSearchMeta(result.search ?? null);
        setSearchRequestId(result.request_id ?? null);
        setSearchContext((current) => ({
          ...current,
          degraded: Boolean(result.search?.degraded),
          requestId: result.request_id ?? null,
        }));
        setRecentSearches((current) => recordRecentMailSearch(current, {
          query: searchContext.query,
          keywordMode: searchContext.keywordMode,
          filters: searchContext.filters,
          sort: searchContext.sort,
        }));
        setSearchLoading(false);
        setSearchError(null);
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted || requestGeneration !== searchRequestGeneration.current) return;
        setSearchLoading(false);
        setSearchRequestId(reason instanceof Error && "requestId" in reason ? String((reason as { requestId?: unknown }).requestId || "") || null : null);
        setSearchError(reason instanceof Error ? reason.message : "无法加载搜索结果");
      })
      .finally(() => {
        if (searchController.current === controller) searchController.current = null;
      });

    return () => controller.abort();
  }, [view, searchQuery, searchKeywordMode, searchFilters.direction, searchFilters.level, searchFilters.readStatus, searchFilters.triageState, searchFilters.includeSpam, searchFilters.hasAttachment, searchFilters.since, searchFilters.until, searchFilters.sender, searchFilters.recipient, searchFilters.cc, searchPage, searchPageSize, searchSort, searchRetryVersion, workspaceApi]);

  useEffect(() => () => {
    listController.current?.abort();
    dashboardController.current?.abort();
    selectionController.current?.abort();
    searchController.current?.abort();
  }, []);

  const persistListMode = (nextMode: ListMode) => {
    try {
      if (typeof localStorage !== "undefined") localStorage.setItem("zymail_list_mode", nextMode);
    } catch {
      // Storage is optional (for example, in a privacy-restricted browser).
    }
  };

  const clearWorkspaceSelection = () => {
    invalidateSelection();
    setSelection(null);
  };

  const handleModeChange = (nextMode: ListMode) => {
    persistListMode(nextMode);
    if (nextMode === listMode) return;
    invalidateMailbox();
    clearWorkspaceSelection();
    setListMode(nextMode);
    setPage(1);
  };

  const handleFolderChange = (nextFolder: "inbound" | "outbound") => {
    setView("mail");
    const wasSpam = triageFilter === "spam";
    if (wasSpam) {
      setTriageFilter("all");
    }
    if (nextFolder === "outbound") {
      if (readStatusFilter !== "all") setReadStatusFilter("all");
      if (triageFilter !== "all") setTriageFilter("all");
      setSelectedMailIds(new Set());
    }
    if (nextFolder === folder && !wasSpam) return;
    invalidateMailbox();
    clearWorkspaceSelection();
    setFolder(nextFolder);
    setPage(1);
  };

  const handleNavigateSpam = () => {
    if (
      view === "mail"
      && folder === "inbound"
      && triageFilter === "spam"
      && levelFilter === "all"
      && readStatusFilter === "all"
      && sortFilter === "latest"
      && page === 1
    ) {
      setSelectedMailIds(new Set());
      clearWorkspaceSelection();
      return;
    }
    setView("mail");
    setFolder("inbound");
    setTriageFilter("spam");
    setLevelFilter("all");
    setReadStatusFilter("all");
    setSortFilter("latest");
    setSelectedMailIds(new Set());
    setPage(1);
    clearWorkspaceSelection();
    invalidateMailbox();
  };

  const handleLevelChange = (nextLevel: string) => {
    invalidateMailbox();
    clearWorkspaceSelection();
    setLevelFilter(nextLevel);
    setPage(1);
  };

  const handleLimitChange = (nextLimit: number) => {
    invalidateMailbox();
    clearWorkspaceSelection();
    setLimit(nextLimit);
    setPage(1);
  };

  const handleEmailReadChanges = (changes: Array<{ emailId: number; isRead: boolean }>) => {
    if (changes.length === 0) return;
    const changeById = new Map(changes.map((change) => [change.emailId, change.isRead]));
    const isMailView = activeViewRef.current === "mail";
    if (isMailView) {
      for (const { emailId, isRead } of changes) {
        if (isRead) sessionReadPinnedMailIdsRef.current.add(emailId);
        else sessionReadPinnedMailIdsRef.current.delete(emailId);
      }
      if (selectionRef.current?.kind === "thread") {
        const anyRead = changes.some((c) => c.isRead);
        if (anyRead) sessionReadPinnedThreadIdsRef.current.add(selectionRef.current.anchorEmailId);
      }
    } else {
      mailboxStaleRef.current = true;
    }
    setMails((prev) =>
      prev.map((mail) => {
        const isRead = changeById.get(mail.id);
        return isRead === undefined ? mail : { ...mail, is_read: isRead ? 1 : 0 };
      })
    );
    const currentSelection = selectionRef.current;
    setThreads((prev) =>
      prev.map((thread) => {
        if (isMailView && currentSelection?.kind === "thread" && thread.anchor_email_id === currentSelection.anchorEmailId) {
          const delta = changes.reduce((acc, c) => acc + (c.isRead ? 1 : -1), 0);
          return {
            ...thread,
            unread_count: Math.max(0, thread.unread_count - delta),
          };
        }
        if (changeById.has(thread.anchor_email_id)) {
          const isRead = changeById.get(thread.anchor_email_id);
          return {
            ...thread,
            unread_count: isRead ? Math.max(0, thread.unread_count - 1) : thread.unread_count + 1,
          };
        }
        return thread;
      })
    );
    refreshDashboard();
  };

  const handleEmailReadChange = (emailId: number, isRead: boolean) => {
    handleEmailReadChanges([{ emailId, isRead }]);
  };

  const showSpamUndoToast = useCallback((ids: number[], nextState: "spam" | "open") => {
    const uniqueIds = [...new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (uniqueIds.length === 0) return;
    const revertState: "open" | "spam" = nextState === "spam" ? "open" : "spam";
    const toastId = `spam-${nextState}-${++toastSeqRef.current}-${Date.now()}`;
    setSyncToast({
      id: toastId,
      type: "success",
      message: nextState === "spam"
        ? `已将 ${uniqueIds.length} 封邮件标为垃圾邮件`
        : `已将 ${uniqueIds.length} 封邮件移出垃圾邮件`,
      detail: nextState === "spam" ? "已更新本地识别模型" : "已恢复至收件箱并更新本地识别模型",
      actionLabel: "撤销",
      onAction: () => {
        clearToastAutoDismiss();
        setSyncToast(null);
        void fetch("/api/emails/triage", {
          method: "PATCH",
          headers: { "content-type": "application/json", "x-zymail-ui": "1" },
          body: JSON.stringify({ email_ids: uniqueIds, state: revertState }),
        })
          .then(async (res) => {
            const payload = await res.json().catch(() => null);
            if (!res.ok || !payload?.success) {
              throw new Error(payload?.message || "撤销失败，请重试");
            }
            const revertSet = new Set(uniqueIds);
            setMails((prev) => prev.map((m) => (revertSet.has(m.id) ? { ...m, triage_state: revertState } : m)));
            setSearchResults((prev) => prev.map((m) => (revertSet.has(m.id) ? { ...m, triage_state: revertState } : m)));
            refreshDashboardAndMailbox();
            setDetailVersion((v) => v + 1);
            if (activeViewRef.current === "search") setSearchRetryVersion((v) => v + 1);
            if (activeViewRef.current === "today") setTodayVersion((v) => v + 1);
          })
          .catch((err) => {
            setSyncMsg(err instanceof Error ? err.message : "撤销失败，请重试");
          });
      },
      ...(nextState === "spam"
        ? {
            secondaryActionLabel: "查看垃圾邮件",
            onSecondaryAction: () => {
              void navigateSlotRef.current(7).then((navigated) => {
                if (navigated) {
                  setSyncToast((current) => {
                    if (current?.id !== toastId) return current;
                    clearToastAutoDismiss();
                    return null;
                  });
                }
              });
            },
          }
        : {}),
    });
    scheduleToastAutoDismiss(toastId, 6000);
  }, [clearToastAutoDismiss, scheduleToastAutoDismiss]);

  const handleEmailTriageChanges = (
    emailIds: number[],
    state: "open" | "handled" | "snoozed" | "spam",
    options?: { fromDetail?: boolean; wasSpam?: boolean },
  ) => {
    const uniqueIds = [...new Set(emailIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (uniqueIds.length === 0) return;
    const idSet = new Set(uniqueIds);
    const activeTriage = viewRef.current.triageFilter;
    const leavingCurrentList = activeViewRef.current === "mail" && (
      (activeTriage !== "spam" && state === "spam")
      || (activeTriage === "spam" && state !== "spam")
    );
    const knownWasSpam = Boolean(options?.wasSpam)
      || (activeViewRef.current === "search"
        && searchResultsRef.current.some((m) => idSet.has(m.id) && m.triage_state === "spam"))
      || (activeViewRef.current === "mail"
        && mailsRef.current.some((m) => idSet.has(m.id) && m.triage_state === "spam"));
    if (state === "spam" || (activeTriage === "open" && state !== "open")) {
      for (const id of uniqueIds) sessionReadPinnedMailIdsRef.current.delete(id);
    }
    setMails((prev) =>
      prev.map((m) =>
        idSet.has(m.id)
          ? { ...m, triage_state: state, ...(state === "handled" || state === "spam" ? { is_read: 1 } : {}) }
          : m,
      ),
    );
    if (leavingCurrentList) {
      const current = selectionRef.current;
      if (
        (current?.kind === "mail" && idSet.has(current.emailId))
        || current?.kind === "thread"
      ) {
        clearWorkspaceSelection();
      }
    } else if (!options?.fromDetail) {
      const current = selectionRef.current;
      const matchesMailSelection = (current?.kind === "mail" && idSet.has(current.emailId))
        || current?.kind === "thread";
      const matchesSearchSelection = activeViewRef.current === "search"
        && searchSelectedEmailIdRef.current !== null
        && idSet.has(searchSelectedEmailIdRef.current);
      if (matchesMailSelection || matchesSearchSelection) {
        setDetailVersion((v) => v + 1);
      }
    }
    const inSpamView = activeViewRef.current === "search"
      ? searchTriageStateRef.current === "spam"
      : activeViewRef.current === "mail" && activeTriage === "spam";
    if (state === "spam" || ((inSpamView || knownWasSpam) && state === "open")) {
      showSpamUndoToast(uniqueIds, state);
    }
    if (activeViewRef.current === "today") {
      setTodayVersion((v) => v + 1);
    }
    refreshDashboardAndMailbox();
  };

  const handleEmailTriageChange = (
    emailId: number,
    state: "open" | "handled" | "snoozed" | "spam",
    options?: { fromDetail?: boolean; wasSpam?: boolean },
  ) => {
    handleEmailTriageChanges([emailId], state, options);
  };

  const handleEmailClassificationChange = (emailId: number, level: "P0" | "P1" | "P2" | null) => {
    setMails((prev) => prev.map((m) => (m.id === emailId ? { ...m, level: level ?? undefined } : m)));
    setSearchResults((prev) => prev.map((m) => (m.id === emailId ? { ...m, level: level ?? undefined } : m)));
    if (activeViewRef.current === "today") {
      setTodayVersion((v) => v + 1);
    }
    refreshDashboardAndMailbox();
  };

  const handleToggleMailRead = (mail: Mail, isRead: boolean) => {
    if (readMutations.current.has(mail.id)) return;
    const previousState = mail.is_read === 1;
    readMutations.current.add(mail.id);
    setMails((prev) => prev.map((item) => (
      item.id === mail.id ? { ...item, is_read: isRead ? 1 : 0 } : item
    )));
    persistLocalReadState(mail.id, isRead)
      .then(() => handleEmailReadChange(mail.id, isRead))
      .catch(() => {
        setMails((prev) => prev.map((item) => (
          item.id === mail.id ? { ...item, is_read: previousState ? 1 : 0 } : item
        )));
        setSyncMsg("本地已读状态保存失败，请重试");
      })
      .finally(() => readMutations.current.delete(mail.id));
  };

  const handleToggleMailTriage = async (mail: Mail, state: "open" | "handled") => {
    try {
      const res = await fetch(`/api/emails/${mail.id}/triage`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
        body: JSON.stringify({
          state,
          version: mail.triage_version ?? 0,
        }),
      });
      const result = await res.json();
      if (!res.ok) {
        if (res.status === 409) {
          fetchMailbox(viewRef.current, { preserveRows: true });
        }
        setSyncMsg(result.message || "更新处置状态失败");
        return;
      }
      handleEmailTriageChange(mail.id, state);
    } catch (err) {
      setSyncMsg(err instanceof Error ? err.message : "更新处置状态失败");
    }
  };

  const handleSetMailSpamState = async (mail: Mail, state: "spam" | "open") => {
    try {
      const res = await fetch(`/api/emails/${mail.id}/triage`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
        body: JSON.stringify({
          state,
          version: mail.triage_version ?? 0,
        }),
      });
      const result = await res.json().catch(() => null);
      if (!res.ok) {
        if (res.status === 409) {
          fetchMailbox(viewRef.current, { preserveRows: true });
        }
        setSyncMsg(result?.message || (state === "spam" ? "移至垃圾邮件失败" : "移出垃圾邮件失败"));
        return;
      }
      handleEmailTriageChange(mail.id, state);
    } catch (err) {
      setSyncMsg(err instanceof Error ? err.message : (state === "spam" ? "移至垃圾邮件失败" : "移出垃圾邮件失败"));
    }
  };

  const handleClearFilters = () => {
    invalidateMailbox();
    clearWorkspaceSelection();
    setLevelFilter("all");
    setReadStatusFilter("all");
    if (triageFilter !== "spam") {
      setTriageFilter("all");
    }
    setSortFilter("latest");
    setPage(1);
  };

  const handleReadStatusChange = (nextStatus: string) => {
    invalidateMailbox();
    clearWorkspaceSelection();
    setReadStatusFilter(nextStatus);
    setPage(1);
  };

  const handleTriageFilterChange = (nextTriage: string) => {
    invalidateMailbox();
    clearWorkspaceSelection();
    setTriageFilter(nextTriage);
    setPage(1);
  };

  const handleSortChange = (nextSort: string) => {
    invalidateMailbox();
    clearWorkspaceSelection();
    setSortFilter(nextSort);
    setPage(1);
  };

  const focusGlobalSearch = (direction?: "inbound" | "outbound", inheritFilters = false) => {
    preserveSearchScopeOnFocus.current = Boolean(direction);
    if (direction) {
      // 垃圾邮件视图发起的搜索必须显式带上垃圾状态，否则主入口会把用户从
      // “正在看垃圾邮件”悄悄切到不含垃圾邮件的普通范围。
      const spamView = triageFilter === "spam";
      const inherited = normalizeMailSearchFilters({
        direction,
        level: levelFilter as MailSearchFilters["level"],
        readStatus: readStatusFilter as MailSearchFilters["readStatus"],
        triageState: triageFilter === "spam" ? "spam" : triageFilter as MailSearchFilters["triageState"],
      });
      setSearchDraftFilters(
        inheritFilters
          ? inherited
          : normalizeMailSearchFilters(spamView ? { direction, triageState: "spam" } : { direction }),
      );
      setSearchDraftScope(direction);
    } else if (view !== "search") {
      setSearchDraftFilters(DEFAULT_MAIL_SEARCH_FILTERS);
      setSearchDraftScope("all");
    }
    if (view !== "search") {
      setSearchDraft("");
    }
    // Focusing search does not leave the current journey. Capture its origin
    // only after submit has passed the editor's save guard.
    searchInputRef.current?.focus();
  };

  const resetSearch = () => {
    setSearchDraft("");
    setSearchDraftKeywordMode("phrase");
    setSearchDraftScope("all");
    setSearchDraftFilters(DEFAULT_MAIL_SEARCH_FILTERS);
    setSearchContext(createEmptyMailSearchContext({ pageSize: searchContext.pageSize }));
    setSearchError(null);
    setSearchSelectedEmailId(null);
    setSearchSelectedTab("body");
    setSearchDetailStack([]);
    clearWorkspaceSelection();
  };

  const sanitizeSearchFiltersForScope = (
    filters: MailSearchFilters,
    nextScope: MailSearchFilters["direction"],
  ): MailSearchFilters => sanitizeEffectiveMailSearchFilters({
    ...filters,
    direction: nextScope,
    ...(nextScope === "outbound"
      ? { triageState: filters.triageState === "spam" ? "all" : filters.triageState, includeSpam: false }
      : filters.triageState === "spam" && nextScope !== "inbound"
        ? { triageState: "all", includeSpam: false }
        : {}),
  });

  const submitGlobalSearch = (
    nextQuery: string,
    nextScope: MailSearchContext["filters"]["direction"] = searchDraftScope,
    recentRecord?: MailSearchRecord,
  ) => {
    if (view !== "search") {
      const currentCompose = activeComposeSessionRef.current;
      const labels: Partial<Record<AppView, string>> = {
        compose: "返回写邮件", "mail-drafts": "返回草稿箱", today: "返回今日", actions: "返回行动项",
        "knowledge-workbench": "返回知识工作台", settings: "返回偏好设置",
      };
      setSearchOrigin({
        ...viewRef.current,
        view,
        label: labels[view] || (folder === "outbound" ? "返回发件箱" : (triageFilter === "spam" ? "返回垃圾邮件" : "返回收件箱")),
        selection: selectionRef.current,
        scrollTop: mailboxScrollRef.current.key === mailboxViewKey(viewRef.current) ? mailboxScrollRef.current.top : 0,
        ...(view === "compose" ? { compose: {
          id: currentCompose ? currentCompose.compose_id || null : composeId,
          launch: currentCompose?.intent.mode === "new"
            ? { mode: "new", fresh: true }
            : composeLaunch,
          returnTo: composeReturn,
        } } : {}),
      });
    }
    const baseFilters = recentRecord
      ? recentRecord.filters
      : view === "search" ? searchContext.filters : searchDraftFilters;
    const nextContext = createEmptyMailSearchContext({
      query: nextQuery,
      keywordMode: recentRecord?.keywordMode || searchDraftKeywordMode,
      filters: recentRecord
        ? sanitizeEffectiveMailSearchFilters({ ...baseFilters, direction: nextScope })
        : sanitizeSearchFiltersForScope(baseFilters, nextScope),
      pageSize: searchContext.pageSize,
      sort: recentRecord?.sort || (nextQuery.trim() ? "relevance" : "latest"),
    });
    setSearchDraft(nextContext.query);
    setSearchDraftKeywordMode(nextContext.keywordMode);
    setSearchDraftScope(nextContext.filters.direction);
    setSearchDraftFilters(nextContext.filters);
    setSearchContext(nextContext);
    setSearchSelectedEmailId(null);
    setSearchSelectedTab("body");
    setSearchDetailStack([]);
    setSearchError(null);
    setSearchMeta(null);
    setSearchRequestId(null);
    setView("search");
    clearWorkspaceSelection();
  };

  const handleSearchScopeChange = (nextScope: MailSearchContext["filters"]["direction"]) => {
    setSearchDraftScope(nextScope);
    setSearchDraftFilters((current) => sanitizeSearchFiltersForScope(current, nextScope));
    if (view === "search" && searchDraft.trim() === searchContext.query) {
      submitGlobalSearch(searchContext.query, nextScope);
    }
  };

  const cancelSearchDraft = () => {
    setSearchDraft(searchContext.query);
    setSearchDraftKeywordMode(searchContext.keywordMode);
    setSearchDraftScope(searchContext.filters.direction);
    setSearchDraftFilters(searchContext.filters);
  };

  const applySearchFilters = (nextFilters: MailSearchFilters) => {
    const normalized = sanitizeEffectiveMailSearchFilters(nextFilters);
    setSearchDraftScope(normalized.direction);
    setSearchDraftFilters(normalized);
    setSearchContext((current) => createEmptyMailSearchContext({
      ...current,
      filters: normalized,
      page: 1,
      selectedEmailId: null,
      scrollTop: 0,
      degraded: false,
      requestId: null,
    }));
    setSearchSelectedEmailId(null);
    setSearchSelectedTab("body");
    setSearchDetailStack([]);
  };

  const useRecentSearch = (record: MailSearchRecord) => {
    const sanitizedFilters = sanitizeEffectiveMailSearchFilters(record.filters);
    setSearchDraft(record.query);
    setSearchDraftKeywordMode(record.keywordMode);
    setSearchDraftScope(sanitizedFilters.direction);
    setSearchDraftFilters(sanitizedFilters);
    setSearchContext(createEmptyMailSearchContext({
      query: record.query,
      keywordMode: record.keywordMode,
      filters: sanitizedFilters,
      pageSize: searchContext.pageSize,
      sort: record.sort,
    }));
    setSearchSelectedEmailId(null);
    setSearchSelectedTab("body");
    setSearchDetailStack([]);
    setView("search");
  };

  const handleSearchSortChange = (sort: MailSearchContext["sort"]) => {
    setSearchContext((current) => ({ ...current, sort, page: 1 }));
    setSearchSelectedEmailId(null);
    setSearchDetailStack([]);
  };

  const exitSearch = () => {
    const origin = searchOrigin;
    invalidateSelection();
    setView(origin?.view || "mail");
    if (origin) {
      setFolder(origin.folder);
      setListMode(origin.listMode);
      setLevelFilter(origin.levelFilter);
      setReadStatusFilter(origin.readStatusFilter);
      setTriageFilter(origin.triageFilter);
      setSortFilter(origin.sortFilter);
      setPage(origin.page);
      setLimit(origin.limit);
      setSelection(origin.selection);
      mailboxScrollRef.current = { key: mailboxViewKey(origin), top: origin.scrollTop };
      if (origin.compose) {
        activeComposeSessionRef.current = null;
        setComposeId(origin.compose.id);
        setComposeLaunch(origin.compose.launch);
        setComposeReturn(origin.compose.returnTo);
        setComposeInstance((current) => current + 1);
      }
    } else {
      setSelection(null);
    }
    setSearchSelectedEmailId(null);
    setSearchDetailStack([]);
    window.setTimeout(() => {
      if (!origin || origin.view === "mail") document.querySelector<HTMLElement>("#main-content")?.focus();
    }, 0);
  };

  const handleSearchPageChange = (nextPage: number) => {
    setSearchContext((current) => ({ ...current, page: Math.max(1, Math.min(searchPageCount, nextPage)), selectedEmailId: null }));
    setSearchSelectedEmailId(null);
    setSearchSelectedTab("body");
    setSearchDetailStack([]);
  };

  const selectSearchMail = (mail: Mail) => {
    setSearchSelectedEmailId(mail.id);
    setSearchSelectedTab("body");
    setSearchDetailStack([]);
    setSearchContext((current) => ({ ...current, selectedEmailId: mail.id }));
  };

  const backToSearchResults = () => {
    const previous = searchDetailStack.at(-1) ?? null;
    setSearchDetailStack((current) => current.slice(0, -1));
    setSearchSelectedEmailId(previous?.id ?? null);
    setSearchSelectedTab(previous?.tab || "body");
    setSearchContext((current) => ({ ...current, selectedEmailId: previous?.id ?? null }));
  };

  const handleSearchReadChange = (emailId: number, isRead: boolean) => {
    setSearchResults((current) => current.map((mail) => mail.id === emailId ? { ...mail, is_read: isRead ? 1 : 0 } : mail));
    handleEmailReadChange(emailId, isRead);
  };

  const handleSearchReadRequest = (mail: Mail, isRead: boolean) => {
    if (readMutations.current.has(mail.id)) return;
    const previousState = mail.is_read === 1;
    readMutations.current.add(mail.id);
    setSearchResults((current) => current.map((item) => (
      item.id === mail.id ? { ...item, is_read: isRead ? 1 : 0 } : item
    )));
    persistLocalReadState(mail.id, isRead)
      .then(() => handleSearchReadChange(mail.id, isRead))
      .catch(() => {
        setSearchResults((current) => current.map((item) => (
          item.id === mail.id ? { ...item, is_read: previousState ? 1 : 0 } : item
        )));
        setSyncMsg("本地已读状态保存失败，请重试");
      })
      .finally(() => readMutations.current.delete(mail.id));
  };

  const handleSearchTriageChange = (
    emailId: number,
    state: "open" | "handled" | "snoozed" | "spam",
    options?: { fromDetail?: boolean },
  ) => {
    const wasSpam = searchResultsRef.current.some((m) => m.id === emailId && m.triage_state === "spam");
    setSearchResults((current) => current.map((mail) => mail.id === emailId ? { ...mail, triage_state: state, ...(state === "handled" || state === "spam" ? { is_read: 1 } : {}) } : mail));
    handleEmailTriageChange(emailId, state, { ...options, wasSpam });
    if (state === "spam" || wasSpam || searchTriageStateRef.current !== "all") {
      setSearchRetryVersion((value) => value + 1);
    }
  };

  const handleSearchTriageRequest = async (mail: Mail, state: "open" | "handled") => {
    const previousState = mail.triage_state;
    const previousRead = mail.is_read;
    setSearchResults((current) => current.map((item) => (
      item.id === mail.id
        ? { ...item, triage_state: state, ...(state === "handled" ? { is_read: 1 } : {}) }
        : item
    )));
    try {
      const res = await fetch(`/api/emails/${mail.id}/triage`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
        body: JSON.stringify({ state, version: mail.triage_version ?? 0 }),
      });
      const result = await res.json();
      if (!res.ok) {
        if (res.status === 409) {
          setSearchRetryVersion((value) => value + 1);
        }
        throw new Error(result.message || "更新处置状态失败");
      }
      handleSearchTriageChange(mail.id, state);
    } catch (error) {
      setSearchResults((current) => current.map((item) => (
        item.id === mail.id
          ? { ...item, triage_state: previousState, is_read: previousRead }
          : item
      )));
      setSyncMsg(error instanceof Error ? error.message : "更新处置状态失败");
    }
  };

  const handleLoginInstruction = () => {
    const cached = getCachedRuntimeSurface();
    if (cached?.surface === "standalone-desktop" || hasTauriBridge()) {
      const surface: RuntimeSurfaceInfo = cached?.surface === "standalone-desktop"
        ? cached
        : {
            surface: "standalone-desktop",
            holder: "coremail-standalone",
            desktopCapabilities: {
              tray: true,
              autostart: true,
              nativeNotifications: true,
              diagnosticExport: true,
            },
            playwrightDisabled: true,
          };
      setSyncMsg("正在打开原生 Coremail 登录窗口…");
      void (async () => {
        try {
          const snap = await fetchDesktopRuntimeStatus(surface);
          const url = snap?.savedCoremailUrl?.trim() || "";
          const email = snap?.canonicalAccountEmail?.trim() || null;
          if (!url) {
            setSyncMsg("未找到 Coremail 登录地址，请返回启动页重新填写后重试。");
            return;
          }
          await openCoremailLoginWebview(url, surface, email);
          setSyncMsg("已打开原生 Coremail 登录窗口，完成登录后将自动同步会话。");
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err ?? "");
          setSyncMsg(detail ? `打开登录窗口失败：${detail}` : "打开登录窗口失败");
        }
      })();
      return;
    }
    const command = "zy-mail login";
    setSyncMsg(`请在终端运行：${command}`);
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(command)
        .then(() => setSyncMsg(`登录命令已复制：${command}`))
        .catch(() => {});
    }
  };

  const selectThread = (thread: ThreadSummary) => {
    invalidateSelection();
    setSelection({ kind: "thread", anchorEmailId: thread.anchor_email_id });
  };

  const selectMail = (mail: Mail) => {
    invalidateSelection();
    setSelection({ kind: "mail", emailId: mail.id, initialTab: "body" });
  };

  const handleSelectMailById = (mailId: number, tab?: MailDetailTab) => {
    invalidateSelection();
    setSelection({ kind: "mail", emailId: mailId, initialTab: tab || "body" });
  };

  const handleActionSourceSelect = (mailId: number) => {
    setView("mail");
    invalidateSelection();
    const requestGeneration = selectionRequestGeneration.current;
    const controller = new AbortController();
    selectionController.current = controller;
    fetch(`/api/emails/${mailId}`, { signal: controller.signal })
      .then(async (response) => {
        const result = await response.json();
        if (!response.ok) throw new Error(result.message || "无法加载邮件详情");
        return result;
      })
      .then((data) => {
        if (controller.signal.aborted || requestGeneration !== selectionRequestGeneration.current || !data?.email) return;
        setSelection({ kind: "mail", emailId: Number(data.email.id || mailId), initialTab: "body" });
      })
      .catch(() => {})
      .finally(() => {
        if (selectionController.current === controller) selectionController.current = null;
      });
  };

  const activeRows = listMode === "thread" ? threads : mails;
  const activeTotal = readStatusFilter === "unread" ? Math.max(totalMails, activeRows.length) : totalMails;
  const navigateWorkspace = (section: WorkspaceSection = "overview") => {
    setWorkspaceEntry({ app_view: "knowledge-workbench", section });
    setView("knowledge-workbench");
  };

  const openHumanCompose = (launch: HumanComposeLaunch, resumeComposeId?: string) => {
    invalidateSelection();
    if (view !== "compose") {
      setComposeReturn({
        ...viewRef.current,
        view,
        scrollTop: mailboxScrollRef.current.key === mailboxViewKey(viewRef.current) ? mailboxScrollRef.current.top : 0,
        selection,
        searchSelectedEmailId,
        searchSelectedTab,
        searchDetailStack,
        ...(view === "search" ? { search: {
          context: searchContext,
          draft: searchDraft,
          keywordMode: searchDraftKeywordMode,
          filters: searchDraftFilters,
          origin: searchOrigin,
        } } : {}),
      });
    }
    activeComposeSessionRef.current = null;
    setComposeId(resumeComposeId || null);
    setComposeLaunch(!resumeComposeId && launch.mode === "new" ? { ...launch, fresh: true } : launch);
    setComposeInstance((current) => current + 1);
    setView("compose");
  };

  const activeMailList = view === "search" ? searchResults : listMode === "mail" ? mails : [];

  const selectableMailList = useMemo(() => {
    if (view === "mail" && (listMode !== "mail" || folder === "outbound")) return [];
    if (view === "search" && searchContext.filters.direction === "outbound") return [];
    return activeMailList.filter((item) => item.direction !== "outbound");
  }, [view, listMode, folder, searchContext.filters.direction, activeMailList]);

  const activeHotkeyMail: Mail | null = view === "search"
    ? (searchResults.find((item) => item.id === searchSelectedEmailId) ?? null)
    : view === "mail" && listMode === "mail" && selection?.kind === "mail"
      ? (mails.find((item) => item.id === selection.emailId) ?? null)
      : null;

  const handleToggleMailSelect = useCallback((mail: Mail, shiftKey = false) => {
    if (mail.direction === "outbound" || selectableMailList.length === 0) return;
    const anchorId = lastSelectedAnchorRef.current ?? activeHotkeyMail?.id ?? null;
    setSelectedMailIds((prev) => {
      const next = new Set(prev);
      if (shiftKey && anchorId !== null) {
        const currentIndex = activeMailList.findIndex((item) => item.id === mail.id);
        const anchorIndex = activeMailList.findIndex((item) => item.id === anchorId);
        if (currentIndex !== -1 && anchorIndex !== -1) {
          const start = Math.min(currentIndex, anchorIndex);
          const end = Math.max(currentIndex, anchorIndex);
          const shouldSelect = !prev.has(mail.id);
          for (let idx = start; idx <= end; idx += 1) {
            const candidate = activeMailList[idx];
            if (!candidate || candidate.direction === "outbound") continue;
            if (typeof candidate.id === "number") {
              if (shouldSelect) next.add(candidate.id);
              else next.delete(candidate.id);
            }
          }
          return next;
        }
      }
      if (next.has(mail.id)) next.delete(mail.id);
      else next.add(mail.id);
      return next;
    });
    lastSelectedAnchorRef.current = mail.id;
  }, [activeMailList, selectableMailList.length, activeHotkeyMail]);

  const allPageSelected = selectableMailList.length > 0 && selectableMailList.every((item) => selectedMailIds.has(item.id));
  const somePageSelected = selectableMailList.some((item) => selectedMailIds.has(item.id));

  const handleToggleSelectAllPage = () => {
    if (selectableMailList.length === 0) return;
    setSelectedMailIds((prev) => {
      const next = new Set(prev);
      if (allPageSelected) {
        for (const item of selectableMailList) next.delete(item.id);
      } else {
        for (const item of selectableMailList) next.add(item.id);
      }
      return next;
    });
  };

  const handleClearBatchSelection = () => {
    setSelectedMailIds(new Set());
    lastSelectedAnchorRef.current = null;
  };

  const handleSelectMailPreset = useCallback((preset: MailSelectionPreset) => {
    if (preset === "none") {
      setSelectedMailIds(new Set());
      lastSelectedAnchorRef.current = null;
      return;
    }
    if (selectableMailList.length === 0) return;
    setSelectedMailIds((prev) => {
      const next = new Set(prev);
      if (preset === "all") {
        for (const item of selectableMailList) next.add(item.id);
      } else if (preset === "invert") {
        for (const item of selectableMailList) {
          if (next.has(item.id)) next.delete(item.id);
          else next.add(item.id);
        }
      } else {
        for (const item of selectableMailList) next.delete(item.id);
        for (const item of selectableMailList) {
          const matches = preset === "unread"
            ? item.is_read === 0
            : preset === "read"
              ? item.is_read !== 0
              : item.triage_state !== "handled" && item.triage_state !== "spam";
          if (matches) next.add(item.id);
        }
      }
      return next;
    });
  }, [selectableMailList]);

  const handleBatchAction = async (action: MailBatchAction, options?: MailBatchActionOptions) => {
    const ids = [...selectedMailIds].filter((id) => Number.isSafeInteger(id) && id > 0);
    if (ids.length === 0 || batchBusy) return;
    if (action === "snoozed" && !options?.snoozedUntil) return;
    const idSet = new Set(ids);
    setBatchBusy(true);
    try {
      if (action === "read" || action === "unread") {
        const isRead = action === "read";
        await persistLocalReadState(ids, isRead);
        const readVal = isRead ? 1 : 0;
        setMails((prev) => prev.map((item) => (idSet.has(item.id) ? { ...item, is_read: readVal } : item)));
        setSearchResults((prev) => prev.map((item) => (idSet.has(item.id) ? { ...item, is_read: readVal } : item)));
        handleEmailReadChanges(ids.map((emailId) => ({ emailId, isRead })));
        if (selectionRef.current?.kind === "thread") {
          setDetailVersion((v) => v + 1);
        }
        handleClearBatchSelection();
        return;
      }

      const res = await fetch("/api/emails/triage", {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
        body: JSON.stringify({
          email_ids: ids,
          state: action,
          ...(action === "snoozed" ? { snoozed_until: options?.snoozedUntil } : {}),
        }),
      });
      const result = await res.json().catch(() => null);
      if (!res.ok || !result?.success) {
        throw new Error(result?.message || "批量操作失败，请重试");
      }

      const markRead = action === "handled" || action === "spam";
      const activeTriage = viewRef.current.triageFilter;
      const leavingCurrentList = activeViewRef.current === "mail" && (
        (activeTriage !== "spam" && action === "spam")
        || (activeTriage === "spam" && action !== "spam")
      );
      if (action === "spam" || action === "snoozed" || (activeTriage === "open" && action !== "open")) {
        for (const id of ids) sessionReadPinnedMailIdsRef.current.delete(id);
      }
      setMails((prev) => prev.map((item) => (
        idSet.has(item.id)
          ? {
            ...item,
            triage_state: action,
            ...(action === "snoozed" ? { snoozed_until: options?.snoozedUntil ?? null } : { snoozed_until: null }),
            ...(markRead ? { is_read: 1 } : {}),
          }
          : item
      )));
      setSearchResults((prev) => prev.map((item) => (
        idSet.has(item.id)
          ? {
            ...item,
            triage_state: action,
            ...(action === "snoozed" ? { snoozed_until: options?.snoozedUntil ?? null } : { snoozed_until: null }),
            ...(markRead ? { is_read: 1 } : {}),
          }
          : item
      )));
      handleClearBatchSelection();
      if (
        leavingCurrentList
        && ((selectionRef.current?.kind === "mail" && idSet.has(selectionRef.current.emailId))
          || selectionRef.current?.kind === "thread")
      ) {
        clearWorkspaceSelection();
      } else if (
        (selectionRef.current?.kind === "mail" && idSet.has(selectionRef.current.emailId))
        || selectionRef.current?.kind === "thread"
        || (view === "search" && searchSelectedEmailId !== null && idSet.has(searchSelectedEmailId))
      ) {
        setDetailVersion((v) => v + 1);
      }
      const inSpamView = activeViewRef.current === "search"
        ? searchTriageStateRef.current === "spam"
        : activeTriage === "spam";
      const anyWasSpam = action === "open"
        && activeMailList.some((item) => idSet.has(item.id) && item.triage_state === "spam");
      if (action === "spam" || ((inSpamView || anyWasSpam) && action === "open")) {
        showSpamUndoToast(ids, action);
      } else if (action === "snoozed") {
        setSyncMsg(`已批量推迟 ${ids.length} 封邮件（${options?.snoozeLabel || "稍后提醒"}）`);
      }
      if (activeViewRef.current === "today") {
        setTodayVersion((v) => v + 1);
      }
      refreshDashboardAndMailbox();
      if (view === "search") {
        setSearchRetryVersion((v) => v + 1);
      }
    } catch (err) {
      setSyncMsg(err instanceof Error ? err.message : "批量操作失败，请重试");
    } finally {
      setBatchBusy(false);
    }
  };

  const selectionPresetCounts = useMemo(() => {
    let unread = 0;
    let read = 0;
    let open = 0;
    for (const item of selectableMailList) {
      if (item.is_read === 0) unread += 1;
      else read += 1;
      if (item.triage_state !== "handled" && item.triage_state !== "spam") open += 1;
    }
    return { unread, read, open };
  }, [selectableMailList]);

  const selectionBusy = batchBusy || (view === "search" ? searchLoading : listLoading);

  const isActiveSpamView = view === "search" ? searchContext.filters.triageState === "spam" : triageFilter === "spam";

  useEffect(() => {
    setMailBulkSelectOpen(false);
    if (view === "search" && searchContext.filters.direction === "outbound" && selectedMailIds.size > 0) {
      handleClearBatchSelection();
    }
  }, [folder, listMode, triageFilter, view, searchContext.filters.direction]);

  const effectiveBulkSelectOpen = mailBulkSelectOpen || selectedMailIds.size > 0;
  const handleToggleBulkSelect = () => {
    if (effectiveBulkSelectOpen) {
      if (selectedMailIds.size > 0) handleClearBatchSelection();
      setMailBulkSelectOpen(false);
    } else {
      setMailBulkSelectOpen(true);
    }
  };
  const searchAllowsBulkSelect = searchContext.filters.direction !== "outbound" && selectableMailList.length > 0;

  const activeSelectionBar = selectableMailList.length > 0 && (selectedMailIds.size > 0 || mailBulkSelectOpen) ? (
    <MailSelectionBar
      totalOnPage={selectableMailList.length}
      selectedCount={selectedMailIds.size}
      allPageSelected={allPageSelected}
      somePageSelected={somePageSelected}
      busy={selectionBusy}
      isSpamView={isActiveSpamView}
      presetCounts={selectionPresetCounts}
      onToggleSelectAllPage={handleToggleSelectAllPage}
      onSelectPreset={handleSelectMailPreset}
    />
  ) : null;

  const inSearchJourneyRef = useRef<boolean>(view === "search");
  useEffect(() => {
    if (view === "search") {
      inSearchJourneyRef.current = true;
    } else if (view !== "compose" && inSearchJourneyRef.current) {
      inSearchJourneyRef.current = false;
      setSearchDraft("");
      setSearchDraftScope("all");
      setSearchDraftKeywordMode("phrase");
      setSearchDraftFilters(DEFAULT_MAIL_SEARCH_FILTERS);
    }
  }, [view]);

  const activeBatchBar = selectedMailIds.size > 0 ? (
    <MailBatchBar
      selectedCount={selectedMailIds.size}
      pageCount={selectableMailList.length}
      allPageSelected={allPageSelected}
      busy={batchBusy}
      isSpamView={isActiveSpamView}
      showSelectionControls={false}
      onToggleSelectAllPage={handleToggleSelectAllPage}
      onClearSelection={handleClearBatchSelection}
      onBatchAction={(action, options) => void handleBatchAction(action, options)}
    />
  ) : null;

  useMailboxHotkeys({
    disabled: Boolean(updateOpener || isOnboardingOpen),
    helpOpen: isHotkeysOpen,
    commandPaletteOpen: isCommandPaletteOpen,
    mailboxActive: view === "mail" || view === "search",
    onMoveSelection: (delta) => {
      if (view === "search") {
        if (searchResults.length === 0) return;
        const currentIndex = searchResults.findIndex((item) => item.id === searchSelectedEmailId);
        const nextIndex = currentIndex === -1
          ? (delta > 0 ? 0 : searchResults.length - 1)
          : Math.max(0, Math.min(searchResults.length - 1, currentIndex + delta));
        const nextMail = searchResults[nextIndex];
        if (!nextMail) return;
        selectSearchMail(nextMail);
        document.querySelector(`[data-mail-id="${nextMail.id}"]`)?.scrollIntoView?.({ block: "nearest" });
        return;
      }
      if (listMode === "thread") {
        if (threads.length === 0) return;
        const currentAnchor = selection?.kind === "thread" ? selection.anchorEmailId : null;
        const currentIndex = threads.findIndex((item) => item.anchor_email_id === currentAnchor);
        const nextIndex = currentIndex === -1
          ? (delta > 0 ? 0 : threads.length - 1)
          : Math.max(0, Math.min(threads.length - 1, currentIndex + delta));
        const nextThread = threads[nextIndex];
        if (!nextThread) return;
        selectThread(nextThread);
        return;
      }
      if (mails.length === 0) return;
      const currentId = selection?.kind === "mail" ? selection.emailId : null;
      const currentIndex = mails.findIndex((item) => item.id === currentId);
      const nextIndex = currentIndex === -1
        ? (delta > 0 ? 0 : mails.length - 1)
        : Math.max(0, Math.min(mails.length - 1, currentIndex + delta));
      const nextMail = mails[nextIndex];
      if (!nextMail) return;
      selectMail(nextMail);
      document.querySelector(`[data-mail-id="${nextMail.id}"]`)?.scrollIntoView?.({ block: "nearest" });
    },
    onExtendSelection: (delta) => {
      if (view !== "search" && !(view === "mail" && listMode === "mail")) return;
      if (selectableMailList.length === 0 || activeMailList.length === 0) return;
      const currentId = view === "search"
        ? searchSelectedEmailId
        : (selection?.kind === "mail" ? selection.emailId : null);
      const currentIndex = activeMailList.findIndex((item) => item.id === currentId);
      const nextIndex = currentIndex === -1
        ? (delta > 0 ? 0 : activeMailList.length - 1)
        : Math.max(0, Math.min(activeMailList.length - 1, currentIndex + delta));
      const currentMail = currentIndex !== -1 ? activeMailList[currentIndex] : null;
      const nextMail = activeMailList[nextIndex];
      if (!nextMail) return;
      if ((currentMail && currentMail.direction !== "outbound") || nextMail.direction !== "outbound") {
        setSelectedMailIds((prev) => {
          const next = new Set(prev);
          if (currentMail && currentMail.direction !== "outbound") next.add(currentMail.id);
          if (nextMail.direction !== "outbound") next.add(nextMail.id);
          return next;
        });
        if (nextMail.direction !== "outbound") lastSelectedAnchorRef.current = nextMail.id;
      }
      if (view === "search") selectSearchMail(nextMail);
      else selectMail(nextMail);
      document.querySelector(`[data-mail-id="${nextMail.id}"]`)?.scrollIntoView?.({ block: "nearest" });
    },
    onToggleSelect: () => {
      if (!activeHotkeyMail || activeHotkeyMail.direction === "outbound" || selectableMailList.length === 0) return;
      handleToggleMailSelect(activeHotkeyMail, false);
    },
    onSelectAllPage: selectableMailList.length > 0 ? handleToggleSelectAllPage : undefined,
    onClearSelection: selectedMailIds.size > 0 ? handleClearBatchSelection : undefined,
    onToggleRead: () => {
      if (!activeHotkeyMail) return;
      const nextRead = activeHotkeyMail.is_read === 0;
      if (view === "search") handleSearchReadRequest(activeHotkeyMail, nextRead);
      else handleToggleMailRead(activeHotkeyMail, nextRead);
    },
    onToggleHandled: () => {
      if (!activeHotkeyMail || isSpamEmail(activeHotkeyMail) || (view === "mail" && triageFilter === "spam")) return;
      const nextState = activeHotkeyMail.triage_state === "handled" ? "open" : "handled";
      if (view === "search") void handleSearchTriageRequest(activeHotkeyMail, nextState);
      else void handleToggleMailTriage(activeHotkeyMail, nextState);
    },
    onCompose: (composeMode) => {
      if (!activeHotkeyMail || isSpamEmail(activeHotkeyMail) || (view === "mail" && triageFilter === "spam")) return;
      if (composeMode === "forward") {
        openHumanCompose({ mode: "forward", sourceEmailId: activeHotkeyMail.id });
      } else {
        openHumanCompose({
          mode: "reply",
          sourceEmailId: activeHotkeyMail.id,
          replyScope: composeMode === "reply_all" ? "all" : "sender",
        });
      }
    },
    onFocusSearch: () => {
      focusGlobalSearch(view === "mail" ? viewRef.current.folder : undefined);
    },
    onOpenCommandPalette: () => {
      setIsCommandPaletteOpen((open) => !open);
    },
    onToggleHelp: () => {
      setIsHotkeysOpen((open) => !open);
    },
    onNewCompose: () => {
      openHumanComposeRef.current({ mode: "new" });
    },
    onOpenSettings: () => {
      openSettingsRef.current();
    },
    onToggleSidebar: () => {
      handleToggleSidebarRef.current();
    },
    onSyncInbox: embedMode === "desktop" ? () => requestSyncRef.current("fetch") : undefined,
    onNavigateSlot: (slot) => {
      void navigateSlotRef.current(slot);
    },
    onEscapeTopLevel: () => {
      if (view === "settings") {
        returnFromSettings();
        return true;
      }
      return false;
    },
  });

  const maybeShowComposeSentToast = () => {
    if (!pendingComposeSentToastRef.current) return;
    pendingComposeSentToastRef.current = false;
    const toastId = `compose-sent-${++toastSeqRef.current}-${Date.now()}`;
    setSyncToast({
      id: toastId,
      type: "success",
      message: "邮件已发送成功",
      detail: "已存入发件箱，可点击右侧按钮查看",
      actionLabel: "查看发件箱",
      onAction: () => {
        clearToastAutoDismiss();
        setSyncToast(null);
        void requestNavigation(() => {
          invalidateMailbox();
          clearWorkspaceSelection();
          setView("mail");
          setFolder("outbound");
          setReadStatusFilter("all");
          setTriageFilter("all");
        });
      },
    });
    scheduleToastAutoDismiss(toastId, 6000);
  };

  const closeHumanCompose = () => {
    const snapshot = composeReturn;
    setComposeReturn(null);
    maybeShowComposeSentToast();
    if (!snapshot) {
      setView("mail");
      return;
    }
    setView(snapshot.view);
    setFolder(snapshot.folder);
    setListMode(snapshot.listMode);
    setLevelFilter(snapshot.levelFilter);
    setReadStatusFilter(snapshot.readStatusFilter);
    setTriageFilter(snapshot.triageFilter);
    setSortFilter(snapshot.sortFilter);
    setPage(snapshot.page);
    setLimit(snapshot.limit);
    mailboxScrollRef.current = { key: mailboxViewKey(snapshot), top: snapshot.scrollTop };
    invalidateSelection();
    setSelection(snapshot.selection);
    setSearchSelectedEmailId(snapshot.searchSelectedEmailId);
    setSearchSelectedTab(snapshot.searchSelectedTab);
    setSearchDetailStack(snapshot.searchDetailStack);
    if (snapshot.search) {
      setSearchContext(snapshot.search.context);
      setSearchDraft(snapshot.search.draft);
      setSearchDraftKeywordMode(snapshot.search.keywordMode);
      setSearchDraftFilters(snapshot.search.filters);
      setSearchDraftScope(snapshot.search.filters.direction);
      setSearchOrigin(snapshot.search.origin);
    } else {
      setSearchContext((current) => ({ ...current, selectedEmailId: snapshot.searchSelectedEmailId }));
    }
  };

  const openSentMessage = (session: HumanComposeSession) => {
    if (!session.sent_api_mid) return;
    invalidateMailbox();
    clearWorkspaceSelection();
    setView("mail");
    setFolder("outbound");
    setListMode("mail");
    setLevelFilter("all");
    setReadStatusFilter("all");
    setTriageFilter("all");
    setSortFilter("latest");
    setPage(1);
    mailboxScrollRef.current = { key: "", top: 0 };
    setSentLookup({ session, loading: true });
    // Keep async lookup checks aligned with the navigation already requested in
    // this event, including APIs that resolve before React's next commit.
    activeViewRef.current = "mail";
    viewRef.current = { ...viewRef.current, folder: "outbound", listMode: "mail", page: 1,
      levelFilter: "all", readStatusFilter: "all", triageFilter: "all", sortFilter: "latest" };
    const requestGeneration = selectionRequestGeneration.current;
    const controller = new AbortController();
    selectionController.current = controller;
    workspaceApi.emailByMid(session.sent_api_mid, controller.signal)
      .then((mail) => {
        if (controller.signal.aborted || requestGeneration !== selectionRequestGeneration.current
          || activeViewRef.current !== "mail" || viewRef.current.folder !== "outbound") return;
        if (!Number.isSafeInteger(mail.id) || mail.id <= 0) throw new Error("本地尚未同步这封邮件");
        setSelection({ kind: "mail", emailId: mail.id, initialTab: "body" });
        setSentLookup(null);
      })
      .catch(() => {
        if (controller.signal.aborted || requestGeneration !== selectionRequestGeneration.current
          || activeViewRef.current !== "mail" || viewRef.current.folder !== "outbound") return;
        setSentLookup({ session, loading: false });
      })
      .finally(() => {
        if (selectionController.current === controller) selectionController.current = null;
      });
  };

  const openSettings = (
    section?: SettingsSection,
    options?: { rulesTab?: "priority" | "protected"; accountFocus?: "activity" },
  ) => {
    const nextSection = section ?? (view === "settings" ? settingsSection : "general");
    const nextRulesTab = nextSection === "rules" ? (options?.rulesTab ?? settingsRulesTab) : settingsRulesTab;

    // Avoid prompting to discard edits when re-invoking the already active settings view/tab.
    if (
      view === "settings"
      && nextSection === settingsSection
      && (nextSection !== "rules" || nextRulesTab === settingsRulesTab)
    ) {
      if (nextSection === "account" && options?.accountFocus === "activity") {
        setSettingsAccountFocus("activity");
        setSettingsAccountFocusNonce((n) => n + 1);
      } else if (nextSection === "account") {
        setSettingsAccountFocus(null);
      }
      return;
    }

    void requestNavigation(() => {
      if (view !== "settings") {
        const returnLabels: Partial<Record<AppView, string>> = {
          today: "返回今日",
          compose: "返回写邮件",
          "mail-drafts": "返回草稿箱",
          actions: "返回行动项",
          search: "返回搜索",
          "knowledge-workbench": "返回知识工作台",
        };
        const returnTriage: "all" | "spam" = triageFilter === "spam" ? "spam" : "all";
        settingsReturnRef.current = {
          view,
          folder,
          triageFilter: returnTriage,
          label: returnLabels[view] || (folder === "outbound" ? "返回发件箱" : (returnTriage === "spam" ? "返回垃圾邮件" : "返回收件箱")),
          ...(view === "compose"
            ? {
                composeId:
                  activeComposeSessionRef.current && activeComposeSessionRef.current.status !== "discarded"
                    ? activeComposeSessionRef.current.compose_id || null
                    : null,
              }
            : {}),
        };
        if (view === "compose") {
          setComposeLaunch((prev) => {
            if (!("initialBodyText" in prev) || prev.initialBodyText === undefined) return prev;
            const { initialBodyText: _ignored, ...rest } = prev;
            return rest;
          });
        }
      }
      setSettingsSection(nextSection);
      if (nextSection === "rules" && options?.rulesTab) {
        setSettingsRulesTab(options.rulesTab);
      }
      if (nextSection === "account" && options?.accountFocus === "activity") {
        setSettingsAccountFocus("activity");
        setSettingsAccountFocusNonce((n) => n + 1);
      } else {
        setSettingsAccountFocus(null);
      }
      setView("settings");
    });
  };
  const openSystemStatus = () => openSettings("account");
  const openSyncActivity = () => openSettings("account", { accountFocus: "activity" });
  const handleSettingsSectionChange = useCallback(
    (nextSection: SettingsSection, nextRulesTab?: "priority" | "protected") => {
      setSettingsSection(nextSection);
      if (nextRulesTab) setSettingsRulesTab(nextRulesTab);
      setSettingsAccountFocus(null);
    },
    [],
  );
  const returnFromSettings = () => void requestNavigation(() => {
    const target = settingsReturnRef.current;
    setSettingsAccountFocus(null);
    if (target.view === "mail") {
      setFolder(target.folder);
      setTriageFilter(target.folder === "outbound" ? "all" : target.triageFilter);
    }
    if (target.view === "compose") {
      setComposeId(target.composeId ?? null);
      setComposeLaunch((prev) => {
        if (!("initialBodyText" in prev) || prev.initialBodyText === undefined) return prev;
        const { initialBodyText: _ignored, ...rest } = prev;
        return rest;
      });
    }
    setView(target.view);
  });
  const navigateSlot = (slot: 1 | 2 | 3 | 4 | 5 | 6 | 7): Promise<boolean> => requestNavigation(() => {
    switch (slot) {
      case 1:
        setView("today");
        break;
      case 2:
        handleFolderChange("inbound");
        break;
      case 3:
        handleFolderChange("outbound");
        break;
      case 4:
        void refreshDashboard();
        setView("mail-drafts");
        break;
      case 5:
        openActions();
        break;
      case 6:
        navigateWorkspace();
        break;
      case 7:
        handleNavigateSpam();
        break;
    }
  });
  openSettingsRef.current = openSettings;
  openHumanComposeRef.current = (launch) => void requestNavigation(() => openHumanCompose(launch));
  handleToggleSidebarRef.current = handleToggleSidebar;
  focusGlobalSearchRef.current = () => focusGlobalSearch(view === "mail" ? viewRef.current.folder : undefined);
  navigateSlotRef.current = navigateSlot;
  openUpdateFromMenuRef.current = () => {
    openSettings("shortcuts");
    if (embedMode === "desktop") {
      const phase = desktopUpdateStateRef.current?.phase;
      if (phase !== "ready_to_restart" && phase !== "applying") {
        handleCheckDesktopUpdate(false);
      }
      return;
    }
    void refreshUpdateStatus();
  };
  openPlanTodayRef.current = () => {
    void requestNavigation(() => {
      setView("today");
      setTodayPlanRequested(true);
    });
  };
  openDailyReportRef.current = () => {
    void requestNavigation(() => {
      setView("today");
      setTodayReportRequested(true);
    });
  };
  menuMailActionRef.current = (action) => {
    const currentView = activeViewRef.current;
    if (currentView === "today") {
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("zymail:menu-action", { detail: { action } }));
      }
      return;
    }
    if (currentView !== "mail" && currentView !== "search") return;
    if (!activeHotkeyMail || isSpamEmail(activeHotkeyMail) || (currentView === "mail" && triageFilter === "spam")) {
      return;
    }
    if (action === "mail_reply") {
      openHumanCompose({ mode: "reply", sourceEmailId: activeHotkeyMail.id, replyScope: "sender" });
    } else if (action === "mail_reply_all") {
      openHumanCompose({ mode: "reply", sourceEmailId: activeHotkeyMail.id, replyScope: "all" });
    } else if (action === "mail_forward") {
      openHumanCompose({ mode: "forward", sourceEmailId: activeHotkeyMail.id });
    } else if (action === "mail_mark_handled") {
      const nextState = activeHotkeyMail.triage_state === "handled" ? "open" : "handled";
      if (currentView === "search") void handleSearchTriageRequest(activeHotkeyMail, nextState);
      else void handleToggleMailTriage(activeHotkeyMail, nextState);
    }
  };
  const openSoftwareUpdate: React.MouseEventHandler<HTMLButtonElement> = (event) => {
    setUpdateOpener(event.currentTarget);
    void refreshUpdateStatus();
  };
  const dismissUpdateAttention = (candidateId?: string) => {
    if (!candidateId) return;
    setDismissedUpdate(candidateId);
    try { localStorage.setItem(DISMISSED_UPDATE_KEY, candidateId); } catch { /* keep this tab dismissed */ }
  };
  const activeApply = updateStatus?.apply ?? null;
  const lastInvalidatedCheck = updateActionError?.lastVerifiedAt;
  const needsFreshCheck = lastInvalidatedCheck !== undefined && (
    !updateLastVerifiedAt || (lastInvalidatedCheck !== null && Date.parse(updateLastVerifiedAt) <= Date.parse(lastInvalidatedCheck))
  );
  const actionError = lastInvalidatedCheck === undefined || needsFreshCheck ? updateActionError?.message : null;
  const migrationPending = updateStatus?.apply?.migration_handoff?.status === "pending";
  const publishedCandidate = !needsFreshCheck && updateStatus?.status === "available" && !migrationPending
    ? updateStatus.candidate : null;
  // The header entry and the detail panel are the same derivation, so they cannot
  // disagree about whether an update exists, can continue, or needs help.
  const updatePresentation = deriveUpdatePresentation({
    status: updateStatus ?? null,
    checking: isCheckingUpdate || isUpdateCheckRunning(updateStatus),
    running: applyRunning,
    reconnecting: updateReconnecting,
    reconnectDelayed: updateReconnectDelayed,
    needsFreshCheck,
    verifiedVersion: verifiedUpdate?.version ?? null,
    composing: view === "compose",
    knownHandoffCodes: KNOWN_UPDATE_HANDOFF_CODES,
  });
  const updateBadgeKind = updateBadgeKindFor(updatePresentation);
  const updateBadge: HeaderUpdateBadge | null = updateBadgeKind
    ? {
      kind: updateBadgeKind,
      version: updateBadgeVersionFor(updatePresentation, {
        applyTarget: activeApply?.target_version ?? null,
        candidate: updateStatus?.candidate?.version ?? null,
        verified: verifiedUpdate?.version ?? null,
      }),
      statusLabel: updateBadgeStatusLabelFor(updatePresentation) ?? undefined,
      progressPercent: updateBadgeProgressPercentFor(updatePresentation),
      attentionId: updateBadgeKind === "available" && publishedCandidate
        && publishedCandidate.candidate_id !== dismissedUpdate ? publishedCandidate.candidate_id : undefined,
    }
    : null;

  const activeAgentEmailId = view === "mail" && selection?.kind === "mail"
    ? selection.emailId
    : view === "search"
      ? searchSelectedEmailId
      : null;
  const activeAgentThreadId = view === "mail" && selection?.kind === "thread"
    ? (activeLoadedThreadId ?? threads.find((item) => item.anchor_email_id === selection.anchorEmailId)?.thread_id ?? null)
    : null;

  return (
    <AgentHandoffProvider onOpenAgentHub={() => openSettingsRef.current("integration")}>
    <div className="app-shell-root" style={{ background: "var(--gradient-workspace-app)" }}>
      <a href="#main-content" className="skip-to-content">
        跳转到主内容
      </a>
      <HeaderSlotContext.Provider value={headerSlotsValue}>
      <div className={`workspace-shell${effectiveSidebarCollapsed ? " workspace-shell--sidebar-collapsed" : ""}`}>
        <div className="workspace-sidebar">
          <Sidebar
            embedMode={embedMode}
            view={view}
            folder={folder}
            triageFilter={triageFilter}
            dashboard={dashboard}
            unverifiedDeliveriesCount={workAlerts.unverifiedDeliveriesCount}
            health={health}
            systemOverall={systemOverall}
            error={error}
            syncRunning={syncRunning}
            activeJobType={activeJobType}
            isCollapsed={effectiveSidebarCollapsed}
            disableCollapse={compactViewport}
            onSync={requestSync}
            onOpenStatus={openSystemStatus}
            onOpenSettings={() => openSettings("general")}
            onNavigateHome={() => void requestNavigation(() => setView("today"))}
            onOpenUpdate={embedMode === "desktop" ? undefined : openSoftwareUpdate}
            updateBadge={embedMode === "desktop" ? null : updateBadge}
            updateOpen={embedMode !== "desktop" && Boolean(updateOpener)}
            desktopUpdateManaged={embedMode === "desktop"}
            desktopUpdateReadyVersion={
              embedMode === "desktop"
                && (desktopUpdateState?.readyToRestart
                  || (desktopUpdateRestarting && desktopUpdateState?.phase === "applying"))
                ? (desktopUpdateState.targetVersion ?? null)
                : null
            }
            desktopUpdateRestarting={desktopUpdateRestarting}
            onRestartToUpdate={embedMode === "desktop" ? handleRestartToUpdate : undefined}
            onToggleCollapse={handleToggleSidebar}
            onNavigateToday={() => void requestNavigation(() => setView("today"))}
            onNavigateMail={(nextFolder) => void requestNavigation(() => handleFolderChange(nextFolder))}
            onNavigateSpam={() => void requestNavigation(handleNavigateSpam)}
            onNavigateCompose={() => void requestNavigation(() => openHumanCompose({ mode: "new" }))}
            onNavigateMailDrafts={() => void requestNavigation(() => {
              void refreshDashboard();
              setView("mail-drafts");
            })}
            onNavigateActions={() => void requestNavigation(() => openActions())}
            onNavigateWorkspace={() => void requestNavigation(() => navigateWorkspace())}
          />
        </div>

        <div className="workspace-main-column">
          <div className="workspace-topbar-slot">
            <Header
              health={health}
              error={error}
              dashboard={dashboard}
              embedMode={embedMode}
              onSync={requestSync}
              onNavigateHome={() => void requestNavigation(() => setView("today"))}
              onOpenJobs={openSyncActivity}
              onOpenStatus={openSystemStatus}
              onOpenUpdate={embedMode === "desktop" ? undefined : openSoftwareUpdate}
              onOpenOnboarding={embedMode === "desktop" ? undefined : () => setOnboardingState("manual")}
              onOpenCommandPalette={() => setIsCommandPaletteOpen(true)}
              syncRunning={syncRunning}
              activeJobType={activeJobType}
              updateBadge={embedMode === "desktop" ? null : updateBadge}
              updateOpen={embedMode !== "desktop" && Boolean(updateOpener)}
              sidebarCollapsed={effectiveSidebarCollapsed}
              disableSidebarCollapse={compactViewport}
              onToggleSidebar={handleToggleSidebar}
              leadingSlotRef={setHeaderLeadingEl}
              trailingSlotRef={setHeaderTrailingEl}
              search={{
                value: searchDraft,
                scope: searchDraftScope,
                keywordMode: searchDraftKeywordMode,
                committedValue: view === "search" ? searchContext.query : "",
                committedScope: view === "search" ? searchContext.filters.direction : "all",
                committedKeywordMode: view === "search" ? searchContext.keywordMode : searchDraftKeywordMode,
                recentQueries: recentSearches,
                inputRef: searchInputRef,
                compact: true,
                onChange: setSearchDraft,
                onKeywordModeChange: setSearchDraftKeywordMode,
                onScopeChange: handleSearchScopeChange,
                onSubmit: (query, scope, recent) => { void requestNavigation(() => submitGlobalSearch(query, scope, recent)); },
                onCancelEdit: cancelSearchDraft,
                scopeHint: searchDraftScope === "outbound" ? "按收件人查找可使用筛选中的“收件人”条件。" : undefined,
                onFocus: () => {
                  if (preserveSearchScopeOnFocus.current) {
                    preserveSearchScopeOnFocus.current = false;
                    return;
                  }
                  if (view !== "search") focusGlobalSearch();
                },
              }}
            />
          </div>

      <UnifiedBannerSlot
        sessionExpired={health?.sessionState === "needs_action"}
        onSessionRelogin={handleLoginInstruction}
        navigationError={navigationError}
        onDismissNavigationError={() => setNavigationError(null)}
        unverifiedDeliveriesCount={workAlerts.unverifiedDeliveriesCount}
        unverifiedTarget={workAlerts.unverifiedTarget}
        onNavigateUnverifiedDeliveries={() => void requestNavigation(() => {
          draftsNavigationRef.current = {
            filter: "exceptions",
            page: 1,
            limit: 30,
            selectedId: null,
            selectedPersonalId: null,
            activeTab: "review",
            approvalRequestId: null,
            selectedRecallRequestId: null,
          };
          setDraftsInstance((current) => current + 1);
          void refreshDashboard();
          setView("mail-drafts");
        })}
        failedJobsCount={workAlerts.failedJobsCount}
        onOpenFailedJobs={openSyncActivity}
        sentLookup={sentLookup}
        showSentLookup={view === "mail" && folder === "outbound"}
        syncRunning={syncRunning}
        onSyncSent={() => requestSync("fetchSent")}
        onRetrySentLookup={openSentMessage}
        onDismissSentLookup={() => { invalidateSelection(); setSentLookup(null); }}
        suggestions={suggestions}
        onAcceptSuggestion={handleAcceptSuggestion}
        onRejectSuggestion={handleRejectSuggestion}
      />

          <main
            id="main-content"
            aria-label="工作区"
            tabIndex={-1}
            className={`workspace-grid ${effectiveSidebarCollapsed ? "workspace-grid--sidebar-collapsed" : ""} ${view !== "mail" ? "workspace-grid--single-content" : ""}`}
          >
            {view === "today" ? (
          <div className="workspace-single-pane">
            <TodayPanel
              key={todayInstance}
              version={todayVersion}
              todayReportRequested={todayReportRequested}
              onLatestReportDate={setLatestReportDate}
              onWorkSummaryChange={applyWorkAlerts}
              onTodayReportOpened={consumeTodayReportRequest}
              todayPlanRequested={todayPlanRequested}
              onTodayPlanOpened={consumeTodayPlanRequest}
              initialViewState={todayNavigationRef.current ?? undefined}
              onViewStateChange={(state) => { todayNavigationRef.current = state; }}
              onOpenActions={openActions}
              onOpenHumanCompose={openHumanCompose}
              onNavigateMailDrafts={(target) => void requestNavigation(() => {
                if (target) {
                  draftsNavigationRef.current = {
                    filter: target,
                    page: 1,
                    limit: 30,
                    selectedId: null,
                    selectedPersonalId: null,
                    activeTab: "review",
                    approvalRequestId: null,
                  };
                  setDraftsInstance((current) => current + 1);
                }
                void refreshDashboard();
                setView("mail-drafts");
              })}
              onSelectMailById={(mailId) => {
                setView("mail");
                handleSelectMailById(mailId);
              }}
              onSelectThread={(anchorId) => {
                invalidateSelection();
                setView("mail");
                setListMode("thread");
                setSelection({ kind: "thread", anchorEmailId: anchorId });
              }}
              onOpenStatus={openSystemStatus}
              onSync={requestSync}
              onEmailReadChange={handleEmailReadChange}
              onEmailReadChanges={handleEmailReadChanges}
              onEmailTriageChange={(emailId, state) => handleEmailTriageChange(emailId, state, { fromDetail: true })}
              onEmailTriageChanges={(ids, state) => handleEmailTriageChanges(ids, state, { fromDetail: true })}
              syncRunning={syncRunning}
            />
          </div>
        ) : view === "mail-drafts" ? (
          <div className="workspace-single-pane">
            <Suspense fallback={<div className="workspace-single-pane" aria-busy="true" />}>
            <MailDraftsPanel
              key={draftsInstance}
              onNavigationGuardChange={registerNavigationGuard}
              initialState={draftsNavigationRef.current}
              onStateChange={(state) => { draftsNavigationRef.current = state; }}
              onDashboardUpdate={() => {
                // The drafts view never renders a mailbox list; mark it stale so returning
                // to the mailbox refreshes without fetching /api/emails in the background.
                mailboxStaleRef.current = true;
                refreshDashboard();
                setDetailVersion((value) => value + 1);
                setTodayVersion((value) => value + 1);
                setSearchRetryVersion((value) => value + 1);
              }}
              onOpenCompose={(launch, resumeComposeId) => void requestNavigation(() => openHumanCompose(launch || { mode: "new" }, resumeComposeId))}
            />
            </Suspense>
          </div>
        ) : view === "compose" ? (
          <div className="workspace-single-pane"><Suspense fallback={<div className="workspace-single-pane" aria-busy="true" />}><ComposeMailView
            key={composeInstance}
            composeId={composeId}
            launch={composeLaunch}
            onNavigationGuardChange={registerNavigationGuard}
            onControllerReady={(controller) => { composeControllerRef.current = controller; }}
            onSessionChange={rememberComposeSession}
            onDeliverySettled={refreshAfterDelivery}
            onViewSent={openSentMessage}
            onOpenActions={(sourceEmailId) => void requestNavigation(() => openActions(sourceEmailId))}
            onTrackCreated={() => setTodayVersion((value) => value + 1)}
            onOpenWaiting={() => void requestNavigation(() => {
              todayNavigationRef.current = {
                ...(todayNavigationRef.current || {
                  tracking: false,
                  selectedKey: null,
                  reading: null,
                  filterCategory: "all",
                  listScrollTop: 0,
                  detailScrollTop: 0,
                  loadedCounts: { today: 20, review: 20, tracking: 20 },
                }),
                tracking: false,
                activeTab: "waiting",
                selectedKey: null,
                reading: null,
              };
              setTodayVersion((value) => value + 1);
              setTodayInstance((value) => value + 1);
              setView("today");
            })}
            onExit={closeHumanCompose}
          /></Suspense></div>
        ) : view === "search" ? (
          <div className="workspace-single-pane">
            <Suspense fallback={<div className="workspace-single-pane" aria-busy="true" />}>
            <SearchView
              context={searchContext}
              results={searchResults}
              total={searchTotal}
              pageCount={searchPageCount}
              loading={searchLoading}
              error={searchError}
              search={searchMeta}
              requestId={searchRequestId}
              recentQueries={recentSearches}
              selectedEmailId={searchSelectedEmailId}
              selectedTab={searchSelectedTab}
              detailBackLabel={searchDetailStack.length > 0 ? "返回上一封" : "返回搜索结果"}
              onUseRecentSearch={useRecentSearch}
              onClearRecentQueries={() => setRecentSearches([])}
              onFiltersApply={applySearchFilters}
              onSortChange={handleSearchSortChange}
              onExitSearch={exitSearch}
              originLabel={searchOrigin?.label || "返回邮件"}
              onClearFilters={() => applySearchFilters(normalizeMailSearchFilters({ direction: searchContext.filters.direction }))}
              onResetSearch={resetSearch}
              onPageChange={handleSearchPageChange}
              onRetry={() => {
                setSearchRetryVersion((value) => value + 1);
              }}
              onSelect={selectSearchMail}
              selectedIds={searchAllowsBulkSelect ? selectedMailIds : undefined}
              bulkSelectOpen={searchAllowsBulkSelect ? effectiveBulkSelectOpen : false}
              onToggleBulkSelect={searchAllowsBulkSelect ? handleToggleBulkSelect : undefined}
              onToggleSelect={searchAllowsBulkSelect ? handleToggleMailSelect : undefined}
              selectionBar={searchAllowsBulkSelect ? activeSelectionBar : null}
              batchBar={searchAllowsBulkSelect ? activeBatchBar : null}
              onBackToResults={backToSearchResults}
              onReadRequest={handleSearchReadRequest}
              onTriageRequest={handleSearchTriageRequest}
              onReadChange={handleSearchReadChange}
              onTriageChange={(emailId, state) => handleSearchTriageChange(emailId, state, { fromDetail: true })}
              onClassificationChange={handleEmailClassificationChange}
              onOpenHumanCompose={openHumanCompose}
              onOpenActions={openActions}
              onSelectMailById={(mailId, tab) => {
                if (searchSelectedEmailId !== null && searchSelectedEmailId !== mailId) {
                  setSearchDetailStack((current) => [...current, { id: searchSelectedEmailId, tab: searchSelectedTab }]);
                }
                setSearchSelectedEmailId(mailId);
                setSearchSelectedTab(tab || "body");
                setSearchContext((current) => ({ ...current, selectedEmailId: mailId }));
              }}
              onScrollTopChange={(scrollTop) => setSearchContext((current) => ({ ...current, scrollTop }))}
              detailVersion={detailVersion}
            />
            </Suspense>
          </div>
        ) : view === "knowledge-workbench" ? (
          <Suspense fallback={<div className="workspace-single-pane" aria-busy="true" />}>
            <KnowledgeWorkbench
              key={`${workspaceEntry.section}:${workspaceEntry.source_view || ""}`}
              initialSection={workspaceEntry.section}
              openEntryId={knowledgeSelectedEntryId}
              onSelectEntry={setKnowledgeSelectedEntryId}
              onNavigationGuardChange={registerNavigationGuard}
            />
          </Suspense>
        ) : view === "actions" ? (
          <div className="workspace-single-pane" data-pending-focus-todo-id={pendingFocusTodoId ?? undefined}>
            <Suspense fallback={<div className="workspace-single-pane" aria-busy="true" />}>
              <ActionItemsPanel
                sourceEmailId={actionSourceEmailId}
                focusTodoId={pendingFocusTodoId}
                onConsumeFocusTodo={() => setPendingFocusTodoId(null)}
                onClearSource={() => {
                  setActionSourceEmailId(null);
                  setPendingFocusTodoId(null);
                }}
                onSelectMailById={handleActionSourceSelect}
                onOpenHumanCompose={openHumanCompose}
                onCompleted={() => {
                  refreshDashboardAndMailbox();
                  if (selectionRef.current !== null) setDetailVersion((value) => value + 1);
                  if (activeViewRef.current === "today") setTodayVersion((value) => value + 1);
                }}
              />
            </Suspense>
          </div>
        ) : view === "settings" ? (
          <div className="workspace-single-pane">
            <Suspense fallback={<div className="workspace-single-pane" aria-busy="true" />}>
              <SettingsPanel
                initialSection={settingsSection}
                initialRulesTab={settingsRulesTab}
                accountFocus={settingsAccountFocus}
                accountFocusNonce={settingsAccountFocusNonce}
                returnLabel={settingsReturnRef.current.label}
                onBack={returnFromSettings}
                onSectionChange={handleSettingsSectionChange}
                onNavigateWorkspace={() => void requestNavigation(() => navigateWorkspace())}
                onLogin={handleLoginInstruction}
                onRetrySync={requestSync}
                onStatusChange={(next) => setSystemOverall(next.overall)}
                onHistoryApplied={refreshForExternalDataChange}
                onNavigationGuardChange={registerNavigationGuard}
                onOpenUpdate={embedMode === "desktop" ? undefined : openSoftwareUpdate}
                onOpenOnboarding={() => setOnboardingState("manual")}
                desktopUpdateManaged={embedMode === "desktop"}
                desktopUpdateState={desktopUpdateState}
                desktopUpdateRestarting={desktopUpdateRestarting}
                onCheckDesktopUpdate={handleCheckDesktopUpdate}
                onRestartToUpdate={handleRestartToUpdate}
                syncRunning={syncRunning}
                activeJobType={activeJobType}
                updateBadge={embedMode === "desktop" ? null : updateBadge}
                appearanceMode={appearanceMode}
                onAppearanceModeChange={handleAppearanceModeChange}
              />
            </Suspense>
          </div>
        ) : (
          <>
            <div className={`mailbox-pane ${selection ? "workspace-pane--hidden-narrow" : ""}`}>
              <MailboxListPanel
                folder={folder}
                sessionReadOnly={health?.sessionState === "needs_action"}
                mode={listMode}
                onModeChange={handleModeChange}
                levelFilter={levelFilter}
                onLevelChange={handleLevelChange}
                readStatusFilter={readStatusFilter}
                onReadStatusChange={handleReadStatusChange}
                triageFilter={triageFilter}
                onTriageChange={handleTriageFilterChange}
                sortFilter={sortFilter}
                onSortChange={handleSortChange}
                onOpenGlobalSearch={(inheritFilters) => focusGlobalSearch(folder, inheritFilters)}
                page={page}
                pageCount={pageCount}
                total={activeTotal}
                limit={limit}
                onPageChange={(nextPage) => { invalidateSelection(); setPage(Math.max(1, nextPage)); }}
                onLimitChange={handleLimitChange}
                loading={listLoading}
                error={listError}
                onRetry={() => fetchMailbox(viewRef.current, { preserveRows: true })}
                onClearFilters={handleClearFilters}
                hasRows={activeRows.length > 0}
                isVisible={!narrowMailboxViewport || !selection}
                initialScrollTop={mailboxScrollRef.current.key === mailboxViewKey(viewRef.current) ? mailboxScrollRef.current.top : 0}
                onScrollTopChange={(top) => { mailboxScrollRef.current = { key: mailboxViewKey(viewRef.current), top }; }}
                bulkSelectOpen={effectiveBulkSelectOpen}
                onToggleBulkSelect={handleToggleBulkSelect}
                selectionBar={listMode === "mail" && folder !== "outbound" ? activeSelectionBar : null}
                batchBar={listMode === "mail" && folder !== "outbound" ? activeBatchBar : null}
              >
                {listMode === "thread" ? (
                  <ThreadList
                    threads={threads}
                    isSpamView={folder === "inbound" && triageFilter === "spam"}
                    selectedAnchorId={selection?.kind === "thread" ? selection.anchorEmailId : undefined}
                    onSelect={selectThread}
                    onReplyLatest={(thread, scope) => openHumanCompose({ mode: "reply", sourceEmailId: thread.anchor_email_id, replyScope: scope })}
                    onForwardLatest={(thread) => openHumanCompose({ mode: "forward", sourceEmailId: thread.anchor_email_id })}
                  />
                ) : (
                  <MailList
                    folder={folder}
                    mails={mails}
                    isSpamView={folder === "inbound" && triageFilter === "spam"}
                    sessionReadOnly={health?.sessionState === "needs_action"}
                    batchModeActive={folder !== "outbound" && effectiveBulkSelectOpen}
                    selectedId={selection?.kind === "mail" ? selection.emailId : undefined}
                    selectedIds={folder === "outbound" ? undefined : selectedMailIds}
                    onSelect={selectMail}
                    onToggleSelect={folder === "outbound" ? undefined : handleToggleMailSelect}
                    onToggleRead={folder === "outbound" ? undefined : handleToggleMailRead}
                    onToggleTriage={folder === "outbound" ? undefined : handleToggleMailTriage}
                    onReply={(mail, scope) => openHumanCompose({ mode: "reply", sourceEmailId: mail.id, replyScope: scope })}
                    onForward={(mail) => openHumanCompose({ mode: "forward", sourceEmailId: mail.id })}
                    onMoveToSpam={folder === "outbound" ? undefined : (mail) => void handleSetMailSpamState(mail, "spam")}
                    onRestoreFromSpam={folder === "outbound" ? undefined : (mail) => void handleSetMailSpamState(mail, "open")}
                  />
                )}
              </MailboxListPanel>
            </div>

            <div className={`detail-pane ${selection ? "" : "workspace-pane--hidden-narrow"}`}>
              {selection?.kind === "thread" ? (
                <ThreadDetail
                  key={`thread-${selection.anchorEmailId}`}
                  anchorEmailId={selection.anchorEmailId}
                  version={detailVersion}
                  onBackToList={clearWorkspaceSelection}
                  onReadChange={handleEmailReadChange}
                  onReadChanges={handleEmailReadChanges}
                  onTriageChange={(emailId, state) => handleEmailTriageChange(emailId, state, { fromDetail: true })}
                  onTriageChanges={(ids, state) => handleEmailTriageChanges(ids, state, { fromDetail: true })}
                  onClassificationChange={handleEmailClassificationChange}
                  onOpenHumanCompose={openHumanCompose}
                  onOpenActions={openActions}
                  onThreadLoaded={setActiveLoadedThreadId}
                />
              ) : selection?.kind === "mail" ? (
                <>
                  <button type="button" className="btn btn-sm btn-secondary narrow-back" onClick={clearWorkspaceSelection}>返回邮件列表</button>
                  <MailDetail
                    key={`mail-${selection.emailId}-${selection.initialTab || "body"}${selection.historySample ? "-history-sample" : ""}`}
                    id={selection.emailId}
                    version={detailVersion}
                    initialTab={selection.initialTab || "body"}
                    autoMarkRead={!selection.historySample}
                  onSelectMailById={handleSelectMailById}
                  onTriageChange={(emailId, state) => handleEmailTriageChange(emailId, state, { fromDetail: true })}
                  onClassificationChange={handleEmailClassificationChange}
                  onReadChange={handleEmailReadChange}
                  onOpenHumanCompose={openHumanCompose}
                  onOpenActions={openActions}
                  onTrackCreated={() => {
                    setTodayVersion((value) => value + 1);
                    void refreshDashboard();
                  }}
                  readState={mails.find((mail) => mail.id === selection.emailId)?.is_read}
                  />
                </>
              ) : (
                <section className="detail-empty-state">
                  <div className="detail-empty-state__icon">
                    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                      <rect width="20" height="16" x="2" y="4" rx="2" />
                      <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
                    </svg>
                  </div>
                  <h2 className="detail-empty-state__title">
                    {listMode === "thread"
                      ? (folder === "inbound" && triageFilter === "spam" ? "请选择一个隔离会话" : "请选择一个会话")
                      : (folder === "inbound" && triageFilter === "spam" ? "请选择一封隔离邮件" : "请选择一封邮件")}
                  </h2>
                  <p className="detail-empty-state__description">
                    {listMode === "thread"
                      ? (folder === "inbound" && triageFilter === "spam"
                        ? "隔离会话默认禁用正文链接、附件下载与回复转发；核实误判后可一键移出垃圾并恢复至收件箱。"
                        : "选择会话查看完整往来时间线、参与人与附件。")
                      : folder === "outbound"
                        ? "选择已发送邮件查看正文、附件与会话线程，或继续跟进并跟踪进展。"
                        : folder === "inbound" && triageFilter === "spam"
                          ? "隔离邮件默认禁用正文链接、附件下载与回复转发；核实误判后可一键移出垃圾并恢复至收件箱。"
                          : "选择邮件查看富文本正文、提取的行动项、附件与会话线程。"}
                  </p>
                </section>
              )}
            </div>
          </>
        )}
          </main>
        </div>
      </div>
      </HeaderSlotContext.Provider>

      <SyncToast
        toast={syncToast}
        onClose={() => {
          clearToastAutoDismiss();
          setSyncToast(null);
        }}
        onOpenJobs={openSyncActivity}
        onPauseAutoDismiss={pauseToastAutoDismiss}
        onResumeAutoDismiss={resumeToastAutoDismiss}
      />


      {embedMode !== "desktop" && updateOpener && (
        <Suspense fallback={null}>
          <SoftwareUpdateModal
            status={updateStatus}
            opener={updateOpener}
            onClose={() => setUpdateOpener(null)}
            onLater={() => {
              if (!verifiedUpdate) dismissUpdateAttention(publishedCandidate?.candidate_id);
              setUpdateOpener(null);
            }}
            onCheckUpdate={checkUpdateStatus}
            onApplyUpdate={applySoftwareUpdate}
            onReloadPage={reloadWorkbenchPage}
            onReconnectUpdate={refreshUpdateStatus}
            checking={isCheckingUpdate}
            running={applyRunning}
            reconnecting={updateReconnecting}
            reconnectDelayed={updateReconnectDelayed}
            actionError={actionError}
            needsFreshCheck={needsFreshCheck}
            verifiedVersion={verifiedUpdate?.version}
            composing={view === "compose"}
          />
        </Suspense>
      )}

      {isOnboardingOpen && (
        <Suspense fallback={null}>
          <OnboardingModal
            isOpen={isOnboardingOpen}
            manualOpen={onboardingState === "manual"}
            onClose={() => setOnboardingState("closed")}
            onOpenSettings={() => openSettings("general")}
            todayReportAvailable={view === "today" && latestReportDate !== undefined ? latestReportDate === getCstTodayDateStr() : undefined}
            onViewTodayReport={() => void requestNavigation(() => {
              setView("today");
              setTodayReportRequested(true);
            })}
          />
        </Suspense>
      )}

      {isHotkeysOpen && (
        <Suspense fallback={null}>
          <HotkeysHelpModal
            isOpen={isHotkeysOpen}
            onClose={() => setIsHotkeysOpen(false)}
          />
        </Suspense>
      )}

      <CommandPalette
        open={isCommandPaletteOpen}
        onClose={() => setIsCommandPaletteOpen(false)}
        recentQueries={recentSearches}
        appearanceMode={appearanceMode}
        onSubmitSearch={(query, record) => {
          void requestNavigation(() => submitGlobalSearch(query, record ? record.filters.direction : "all", record));
        }}
        searchEmails={(q, signal) => workspaceApi.mailSearch({ keyword: q, page: 1, limit: 5, sort: "relevance" }, signal).then((res) => (Array.isArray(res.results) ? res.results.slice(0, 5) : []))}
        onSelectEmail={(emailId) => void requestNavigation(() => {
          setView("mail");
          setSelection({ kind: "mail", emailId, initialTab: "body" });
        })}
        onNewCompose={() => openHumanComposeRef.current({ mode: "new" })}
        onQuickReplyCurrent={
          activeHotkeyMail && !isSpamEmail(activeHotkeyMail) && !(view === "mail" && triageFilter === "spam")
            ? () => openHumanComposeRef.current({
                mode: "reply",
                sourceEmailId: activeHotkeyMail.id,
                replyScope: "sender",
              })
            : undefined
        }
        onOpenPlanToday={() => void requestNavigation(() => {
          setView("today");
          setTodayPlanRequested(true);
        })}
        onOpenDailyReport={() => void requestNavigation(() => {
          setView("today");
          setTodayReportRequested(true);
        })}
        onSyncInbox={() => requestSyncRef.current("fetch")}
        onSyncOutbound={() => requestSyncRef.current("fetchSent")}
        onOpenSettings={(section, options) => openSettingsRef.current(section, options)}
        onToggleSidebar={() => handleToggleSidebarRef.current()}
        onOpenHotkeys={() => setIsHotkeysOpen(true)}
        onOpenOnboarding={() => setOnboardingState("manual")}
        onNavigateView={(target) => void requestNavigation(() => {
          switch (target) {
            case "today":
              setView("today");
              break;
            case "inbox":
              handleFolderChange("inbound");
              break;
            case "outbound":
              handleFolderChange("outbound");
              break;
            case "drafts":
              void refreshDashboard();
              setView("mail-drafts");
              break;
            case "actions":
              openActions();
              break;
            case "knowledge":
              navigateWorkspace();
              break;
            case "spam":
              handleNavigateSpam();
              break;
          }
        })}
        onChangeAppearance={handleAppearanceModeChange}
      />

      <AppAgentRunDrawerHost
        activeEmailId={activeAgentEmailId}
        activeThreadId={activeAgentThreadId}
        onSwitchToEmail={(emailId) => {
          void requestNavigation(() => {
            setView("mail");
            handleSelectMailById(emailId);
          });
        }}
        onSwitchToThread={(threadId, anchorEmailId) => {
          switchThreadAbortRef.current?.abort();
          const controller = new AbortController();
          switchThreadAbortRef.current = controller;
          void (async () => {
            try {
              const matched = threads.find((item) => item.thread_id === threadId);
              let targetAnchor = matched?.anchor_email_id ?? anchorEmailId ?? null;
              if (targetAnchor === null) {
                for (const dir of ["inbound", "outbound"] as const) {
                  if (controller.signal.aborted) return;
                  try {
                    const res = await fetch(`/api/threads?direction=${dir}&limit=500`, { signal: controller.signal });
                    if (controller.signal.aborted) return;
                    if (!res.ok) continue;
                    const data = await res.json() as { results?: ThreadSummary[] };
                    if (controller.signal.aborted) return;
                    const found = (data.results ?? []).find((item) => item.thread_id === threadId);
                    if (found) {
                      targetAnchor = found.anchor_email_id;
                      break;
                    }
                  } catch {
                    if (controller.signal.aborted) return;
                    // Try next direction before showing missing-thread notice.
                  }
                }
              }
              if (controller.signal.aborted) return;
              if (targetAnchor === null) {
                setSyncMsg("原会话线程已不存在");
                return;
              }
              await requestNavigation(() => {
                setView("mail");
                setListMode("thread");
                setSelection({ kind: "thread", anchorEmailId: targetAnchor });
              });
            } finally {
              if (switchThreadAbortRef.current === controller) {
                switchThreadAbortRef.current = null;
              }
            }
          })();
        }}
        onOpenDraft={(draftId, closeDrawer) => {
          if (openDraftInFlightRef.current) return;
          openDraftInFlightRef.current = true;
          void (async () => {
            try {
              let filter: MailDraftsNavigationState["filter"] = "draft";
              try {
                const draft = await workspaceApi.mailDraft(draftId);
                if (draft.status === "cancelled") {
                  setSyncMsg("该草稿已取消或已删除");
                  return;
                }
                if (draft.status === "awaiting_confirmation") filter = "awaiting";
                else if (draft.status === "sending" || draft.status === "sent" || draft.status === "sent_unverified") filter = "done";
                else filter = "draft";
              } catch (err) {
                if (err instanceof WorkspaceApiError && err.status === 404) {
                  setSyncMsg("该草稿已取消或已删除");
                  return;
                }
                setSyncMsg(err instanceof Error ? err.message : "无法打开草稿，请稍后重试");
                return;
              }
              const navigated = await requestNavigation(() => {
                draftsNavigationRef.current = {
                  filter,
                  page: 1,
                  limit: 30,
                  selectedId: draftId,
                  selectedPersonalId: null,
                  activeTab: "review",
                  approvalRequestId: null,
                  selectedRecallRequestId: null,
                };
                setDraftsInstance((current) => current + 1);
                void refreshDashboard();
                setView("mail-drafts");
              });
              if (navigated) closeDrawer();
            } finally {
              openDraftInFlightRef.current = false;
            }
          })();
        }}
        onOpenTodo={(todoId, closeDrawer) => {
          void requestNavigation(() => openActions(undefined, todoId)).then((navigated) => {
            if (navigated) closeDrawer();
          });
        }}
        onInsertReplyDraft={({ emailId, extractedText, closeDrawer }) => {
          if (!extractedText.trim()) {
            setSyncMsg("当前回复内容为空，未替换现有草稿");
            return;
          }
          if (replyBackfillPreparingRef.current) return;
          replyBackfillPreparingRef.current = true;
          void (async () => {
            let confirmedGuardOriginView: AppView | null = null;
            const ensureCanOpenCompose = async (): Promise<boolean> => {
              if (navigationPendingRef.current) {
                setNavigationError("上一步导航尚未完成，请稍候再试。");
                return false;
              }
              if (activeViewRef.current === "compose") {
                const controller = composeControllerRef.current;
                if (controller?.canLeave) {
                  return await controller.canLeave();
                }
              }
              const originView = activeViewRef.current;
              const allowed = await confirmUnsavedGuard();
              if (allowed) confirmedGuardOriginView = originView;
              return allowed;
            };
            const openCompose = async (
              launch: HumanComposeLaunch,
              resumeComposeId?: string,
              options?: { guardConfirmed?: boolean },
            ) => {
              if (
                options?.guardConfirmed
                && confirmedGuardOriginView !== null
                && activeViewRef.current === confirmedGuardOriginView
                && activeViewRef.current !== "compose"
              ) {
                setNavigationError(null);
                invalidateSelection();
                openHumanCompose(launch, resumeComposeId);
                return;
              }
              const navigated = await requestNavigation(() => openHumanCompose(launch, resumeComposeId));
              if (!navigated) {
                throw new Error("当前页面有未完成的操作，已取消跳转至写信页");
              }
            };
            try {
              const [{ mergeReplyDraftHtml }, { prepareReplyDraftBackfill }] = await Promise.all([
                import("./components/ComposeMailView"),
                import("./components/AgentRunDrawer"),
              ]);
              const outcome = await prepareReplyDraftBackfill(
                { emailId, extractedText },
                {
                  api: workspaceApi,
                  getMountedController: () => (activeViewRef.current === "compose" ? composeControllerRef.current : null),
                  mergeHtml: mergeReplyDraftHtml,
                  ensureCanOpenCompose,
                  openCompose,
                },
              );
              if (outcome.status === "needs_confirmation") {
                setPendingReplyBackfill({ pending: outcome.pending, closeDrawer, error: null });
              } else {
                closeDrawer();
              }
            } catch (err) {
              setSyncMsg(err instanceof Error ? err.message : "填入回复草稿失败，请稍后重试");
            } finally {
              replyBackfillPreparingRef.current = false;
            }
          })();
        }}
        onOpenAgentHub={() => openSettingsRef.current("integration")}
      />

      {pendingReplyBackfill !== null && (
        <Suspense fallback={null}>
          <ReplyDraftBackfillDialog
            open={!replyBackfillAwaitingGuard}
            busy={replyBackfillBusy}
            error={pendingReplyBackfill.error}
            subject={
              pendingReplyBackfill.pending.target === "mounted"
                ? pendingReplyBackfill.pending.subject
                : pendingReplyBackfill.pending.session.subject
            }
            onCancel={() => {
              if (!replyBackfillBusy) setPendingReplyBackfill(null);
            }}
            onChoose={(choice: ReplyDraftBackfillChoice) => {
              const current = pendingReplyBackfill;
              if (!current || replyBackfillBusy) return;
              if (!current.pending.extractedText.trim()) {
                const message = "当前回复内容为空，未替换现有草稿";
                setSyncMsg(message);
                setPendingReplyBackfill((prev) => (prev ? { ...prev, error: message } : prev));
                return;
              }
              setReplyBackfillBusy(true);
              setPendingReplyBackfill((prev) => (prev ? { ...prev, error: null } : prev));
              void (async () => {
                let confirmedGuardOriginView: AppView | null = null;
                const ensureCanOpenCompose = async (): Promise<boolean> => {
                  if (navigationPendingRef.current) {
                    setNavigationError("上一步导航尚未完成，请稍候再试。");
                    return false;
                  }
                  if (activeViewRef.current === "compose") {
                    const controller = composeControllerRef.current;
                    if (controller?.canLeave) {
                      return await controller.canLeave();
                    }
                  }
                  const originView = activeViewRef.current;
                  let allowed = false;
                  try {
                    setReplyBackfillAwaitingGuard(true);
                    allowed = await confirmUnsavedGuard();
                  } finally {
                    setReplyBackfillAwaitingGuard(false);
                  }
                  if (allowed) confirmedGuardOriginView = originView;
                  return allowed;
                };
                const openCompose = async (
                  launch: HumanComposeLaunch,
                  resumeComposeId?: string,
                  options?: { guardConfirmed?: boolean },
                ) => {
                  if (
                    options?.guardConfirmed
                    && confirmedGuardOriginView !== null
                    && activeViewRef.current === confirmedGuardOriginView
                    && activeViewRef.current !== "compose"
                  ) {
                    setNavigationError(null);
                    invalidateSelection();
                    openHumanCompose(launch, resumeComposeId);
                    return;
                  }
                  const navigated = await requestNavigation(() => openHumanCompose(launch, resumeComposeId));
                  if (!navigated) {
                    throw new Error("当前页面有未完成的操作，已取消跳转至写信页");
                  }
                };
                try {
                  const [{ mergeReplyDraftHtml }, { commitReplyDraftBackfill }] = await Promise.all([
                    import("./components/ComposeMailView"),
                    import("./components/AgentRunDrawer"),
                  ]);
                  await commitReplyDraftBackfill(current.pending, choice, {
                    api: workspaceApi,
                    getMountedController: () => (activeViewRef.current === "compose" ? composeControllerRef.current : null),
                    mergeHtml: mergeReplyDraftHtml,
                    ensureCanOpenCompose,
                    openCompose,
                  });
                  setPendingReplyBackfill(null);
                  current.closeDrawer();
                } catch (err) {
                  const message = err instanceof Error ? err.message : "更新回复草稿失败，请稍后重试";
                  setSyncMsg(message);
                  setPendingReplyBackfill((prev) => (prev ? { ...prev, error: message } : prev));
                } finally {
                  setReplyBackfillBusy(false);
                }
              })();
            }}
          />
        </Suspense>
      )}

    </div>
    </AgentHandoffProvider>
  );
}
