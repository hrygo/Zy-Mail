import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { isSpamEmail, Mail, MailDetailData, MailDetailTab, ThreadData } from "../types";
import { formatThreadDate } from "../thread-view";
import { persistLocalReadState } from "../read-state";
import { ContactHeader } from "./ContactHeader";
import { UiIcon } from "./ui/SvgIcon";
import { AgentPromptAction } from "./AgentPromptAction";
import { ImageLightbox } from "./ImageLightbox";
import { fetchMailDetail, ThreadTimeline } from "./ThreadTimeline";
import { EMAIL_SIGNATURE_SPACING_CSS, RESPONSIVE_EMAIL_IMAGE_CSS, sanitizeEmailHtml } from "../email-html";
import {
  IMAGE_PREVIEW_RESTORE_FOCUS_MESSAGE_TYPE,
  parseImagePreviewMessage,
  type ImagePreviewRequest,
} from "../image-preview";
import {
  buildAllAttachmentsAgentPrompt,
  buildAttachmentAgentPrompt,
  buildEmailAgentPrompt,
  buildThreadAgentPrompt,
} from "../agent-prompts";
import { computeNextMorningIso } from "./today-presentation";
import { LinkedActionsDialog, pendingActionsForEmail } from "./LinkedActionsDialog";
import type { ActionItem, MatchedOpenSituation } from "../types";
import type { HumanComposeLaunch } from "./ComposeMailView";
import { MailComposeActions } from "./MailComposeActions";
import { createWorkspaceApi } from "../workspace/api";
import { upsertWaitingSituation } from "../workspace/track-progress";
import { TrackProgressForm, type TrackProgressPayload } from "./TrackProgressForm";
import { formatPriorityLabel, normalizePriorityCode } from "../utils/priority-labels";
import { getResolvedAppearanceTheme, subscribeAppearanceChanges } from "../utils/appearance";

export interface MailDetailTodaySlot {
  headerClose?: React.ReactNode;
  primaryActions?: React.ReactNode;
  overflowItems?: React.ReactNode;
  inlineDrawer?: React.ReactNode;
}

interface MailDetailProps {
  id: number;
  version?: number;
  initialTab?: MailDetailTab;
  onBack?: () => void;
  backLabel?: string;
  onSelectMailById?: (id: number, tab?: MailDetailTab) => void;
  onTriageChange?: (emailId: number, state: "open" | "handled" | "snoozed" | "spam") => void;
  onClassificationChange?: (emailId: number, level: "P0" | "P1" | "P2" | null) => void;
  onReadChange?: (emailId: number, isRead: boolean) => void;
  onOpenHumanCompose?: (launch: HumanComposeLaunch) => void;
  onOpenActions?: (sourceEmailId: number) => void;
  onTrackCreated?: () => void;
  onOpenDailyReport?: (runId: string) => void;
  readState?: number;
  autoMarkRead?: boolean;
  embeddedInToday?: boolean;
  todaySlot?: MailDetailTodaySlot;
  highlightQuery?: string;
}

const MAX_HIGHLIGHT_TOKENS = 8;
const MAX_HIGHLIGHT_MATCHES = 200;

export function extractHighlightTokens(query?: string): string[] {
  if (!query) return [];
  const unique = new Set<string>();
  for (const part of query.trim().split(/\s+/)) {
    const cleaned = part.trim();
    if (cleaned.length > 0) unique.add(cleaned);
  }
  return Array.from(unique)
    .sort((a, b) => b.length - a.length)
    .slice(0, MAX_HIGHLIGHT_TOKENS);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function renderHighlightedText(text: string, tokens: string[]): React.ReactNode {
  if (!text || tokens.length === 0) return text;
  const pattern = new RegExp(`(${tokens.map(escapeRegExp).join("|")})`, "gi");
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let matchCount = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match[0].length === 0) {
      pattern.lastIndex += 1;
      continue;
    }
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    nodes.push(
      <mark key={`${match.index}-${matchCount}`} className="mail-detail__search-highlight">
        {match[0]}
      </mark>,
    );
    lastIndex = match.index + match[0].length;
    matchCount += 1;
    if (matchCount >= MAX_HIGHLIGHT_MATCHES) break;
  }
  if (nodes.length === 0) return text;
  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes;
}

type PromptBuildResult =
  | { prompt: string; error: null }
  | { prompt: null; error: string };

function buildPromptSafely(builder: () => string): PromptBuildResult {
  try {
    return { prompt: builder(), error: null };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "定位信息无效";
    return { prompt: null, error: `无法生成提示词：${reason}` };
  }
}

function sameRecipientList(a: string | string[] | undefined, b: string | string[] | undefined): boolean {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Zero-allocation structural equality for MailDetail silent refreshes (avoids stringifying multi-MB HTML bodies). */
function isSameMailDetail(prev: MailDetailData, next: MailDetailData): boolean {
  if (prev === next) return true;
  const a = prev.email;
  const b = next.email;
  if (!a || !b) return a === b;
  if (
    a.id !== b.id
    || a.subject !== b.subject
    || a.from_name !== b.from_name
    || a.from_addr !== b.from_addr
    || a.to_addr !== b.to_addr
    || !sameRecipientList(a.to_list, b.to_list)
    || !sameRecipientList(a.cc_list, b.cc_list)
    || a.date !== b.date
    || a.direction !== b.direction
    || a.is_read !== b.is_read
    || a.triage_state !== b.triage_state
    || a.triage_version !== b.triage_version
    || a.snoozed_until !== b.snoozed_until
    || a.level !== b.level
    || a.classified_by !== b.classified_by
    || a.reason_code !== b.reason_code
    || a.reasoning !== b.reasoning
    || a.intent !== b.intent
    || a.thread_id !== b.thread_id
    || a.html_body !== b.html_body
    || a.text_body !== b.text_body
  ) {
    return false;
  }
  const prevActions = prev.actions ?? [];
  const nextActions = next.actions ?? [];
  if (prevActions.length !== nextActions.length) return false;
  for (let i = 0; i < prevActions.length; i += 1) {
    const pa = prevActions[i];
    const na = nextActions[i];
    if (
      pa.id !== na.id
      || pa.status !== na.status
      || pa.version !== na.version
      || pa.description !== na.description
      || pa.deadline !== na.deadline
      || pa.priority !== na.priority
      || pa.planned_for !== na.planned_for
      || pa.situation_id !== na.situation_id
    ) {
      return false;
    }
  }
  const prevAtts = prev.attachments ?? [];
  const nextAtts = next.attachments ?? [];
  if (prevAtts.length !== nextAtts.length) return false;
  for (let i = 0; i < prevAtts.length; i += 1) {
    const pa = prevAtts[i];
    const na = nextAtts[i];
    if (
      pa.id !== na.id
      || pa.filename !== na.filename
      || pa.size !== na.size
      || pa.availability !== na.availability
      || pa.preview_kind !== na.preview_kind
      || pa.content_summary !== na.content_summary
    ) {
      return false;
    }
  }
  const prevThread = prev.threadMails ?? [];
  const nextThread = next.threadMails ?? [];
  if (prevThread.length !== nextThread.length) return false;
  for (let i = 0; i < prevThread.length; i += 1) {
    if (prevThread[i].id !== nextThread[i].id || prevThread[i].date !== nextThread[i].date) return false;
  }
  const prevInsight = prev.latest_daily_insight ?? null;
  const nextInsight = next.latest_daily_insight ?? null;
  if (Boolean(prevInsight) !== Boolean(nextInsight)) return false;
  if (
    prevInsight && nextInsight && (
      prevInsight.run_id !== nextInsight.run_id
      || prevInsight.report_date !== nextInsight.report_date
      || prevInsight.level !== nextInsight.level
      || prevInsight.interpretation !== nextInsight.interpretation
      || prevInsight.risk !== nextInsight.risk
      || prevInsight.action_state !== nextInsight.action_state
    )
  ) {
    return false;
  }
  return true;
}

export function PromptUnavailable({ message }: { message?: string | null }) {
  return (
    <span
      role="status"
      style={{
        color: "var(--status-warning-fg)",
        fontSize: "var(--font-xs)",
        fontWeight: "var(--weight-semibold)",
        whiteSpace: "normal",
        wordBreak: "keep-all",
        overflowWrap: "break-word",
      }}
    >
      {message || "无法生成提示词"}
    </span>
  );
}

const MAIL_DETAIL_PANEL_STYLE: React.CSSProperties = {
  background: "var(--native-pane-bg)",
  borderRadius: "var(--radius-lg)",
  padding: 0,
  border: "var(--border-width) solid var(--native-pane-border)",
  boxShadow: "var(--shadow-mail-workspace)",
  fontFamily: "var(--font-sans)",
  fontSize: "var(--mail-workspace-body-size)",
  height: "100%",
  minHeight: 0,
  maxWidth: "100%",
  minWidth: 0,
  overflow: "hidden",
  display: "flex",
  flexDirection: "column",
  boxSizing: "border-box",
  position: "relative",
};

const MAIL_DETAIL_EMBEDDED_STYLE: React.CSSProperties = {
  background: "var(--color-transparent)",
  fontFamily: "var(--font-sans)",
  fontSize: "var(--mail-workspace-body-size)",
  minHeight: 0,
  maxWidth: "100%",
  minWidth: 0,
  display: "flex",
  flexDirection: "column",
  boxSizing: "border-box",
  position: "relative",
};

const MAIL_DETAIL_STATE_STYLE: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
};

function MailDetailShell({
  onBack,
  backLabel,
  embeddedInToday = false,
  children,
}: {
  onBack?: () => void;
  backLabel: string;
  embeddedInToday?: boolean;
  children: React.ReactNode;
}) {
  return (
    <section
      className={embeddedInToday ? "mail-detail mail-detail--embedded" : "mail-detail"}
      style={embeddedInToday ? MAIL_DETAIL_EMBEDDED_STYLE : MAIL_DETAIL_PANEL_STYLE}
    >
      {onBack && (
        <button className="btn btn-md btn-secondary mail-detail__back" type="button" onClick={onBack}>
          ← {backLabel}
        </button>
      )}
      {children}
    </section>
  );
}

export function MailDetail({
  id,
  version = 0,
  initialTab,
  onBack,
  backLabel = "返回",
  onSelectMailById,
  onTriageChange,
  onClassificationChange,
  onReadChange,
  onOpenHumanCompose,
  onOpenActions,
  onTrackCreated,
  onOpenDailyReport,
  readState,
  autoMarkRead = true,
  embeddedInToday = false,
  todaySlot,
  highlightQuery,
}: MailDetailProps) {
  const highlightTokens = useMemo(() => extractHighlightTokens(highlightQuery), [highlightQuery]);
  const priorityReasonId = useId();
  const [data, setData] = useState<MailDetailData | null>(null);
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState(false);
  const [previewAttId, setPreviewAttId] = useState<number | null>(null);
  const [activeTab, setActiveTab] = useState<MailDetailTab>(initialTab || "body");
  const [threadData, setThreadData] = useState<ThreadData | null>(null);
  const [threadLoading, setThreadLoading] = useState(false);
  const [threadError, setThreadError] = useState<string | null>(null);
  const [threadRetryVersion, setThreadRetryVersion] = useState(0);
  const [previewImage, setPreviewImage] = useState<ImagePreviewRequest | null>(null);
  const detailRequestGeneration = useRef(0);
  const bodyIframeRef = useRef<HTMLIFrameElement>(null);

  const [bodyTheme, setBodyTheme] = useState<"light" | "dark">(() => {
    const stored = typeof localStorage !== "undefined" ? localStorage.getItem("zymail_body_theme") : null;
    if (stored === "dark" || stored === "light") return stored;
    return getResolvedAppearanceTheme();
  });

  useEffect(() => subscribeAppearanceChanges(({ resolved }) => {
    const stored = typeof localStorage !== "undefined" ? localStorage.getItem("zymail_body_theme") : null;
    if (stored !== "dark" && stored !== "light") {
      setBodyTheme(resolved);
    }
  }), []);

  const [triageMessage, setTriageMessage] = useState<string | null>(null);
  const [triageLoading, setTriageLoading] = useState(false);
  const [pendingMailDecision, setPendingMailDecision] = useState<ActionItem[] | null>(null);
  const [linkedPendingCount, setLinkedPendingCount] = useState<number | null>(null);
  const [readLoading, setReadLoading] = useState(false);
  const [showOverrideMenu, setShowOverrideMenu] = useState(false);
  const overrideMenuRef = useRef<HTMLDivElement>(null);
  const priorityBtnRef = useRef<HTMLButtonElement>(null);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const [trackProgressOpen, setTrackProgressOpen] = useState(false);
  const [trackSubmitting, setTrackSubmitting] = useState(false);
  const [matchedSituation, setMatchedSituation] = useState<MatchedOpenSituation | null>(null);
  const [dailyInsightExpanded, setDailyInsightExpanded] = useState(false);
  const readRequestControllerRef = useRef<AbortController | null>(null);
  const readMutationGeneration = useRef(0);
  const autoReadIdRef = useRef<number | null>(null);
  const pendingReadMutationRef = useRef<{ emailId: number; isRead: 0 | 1 } | null>(null);
  const triageMessageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showTriageMessage = (message: string | null, durationMs = 3000) => {
    if (triageMessageTimerRef.current !== null) {
      clearTimeout(triageMessageTimerRef.current);
      triageMessageTimerRef.current = null;
    }
    setTriageMessage(message);
    if (message !== null) {
      triageMessageTimerRef.current = setTimeout(() => {
        triageMessageTimerRef.current = null;
        setTriageMessage(null);
      }, durationMs);
    }
  };

  useEffect(() => {
    if (!showOverrideMenu) return undefined;
    const handleOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && (overrideMenuRef.current?.contains(target) || priorityBtnRef.current?.contains(target))) {
        return;
      }
      setShowOverrideMenu(false);
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setShowOverrideMenu(false);
      priorityBtnRef.current?.focus();
    };
    const handleFocusOut = (event: FocusEvent) => {
      const nextTarget = event.relatedTarget as Node | null;
      if (nextTarget && (overrideMenuRef.current?.contains(nextTarget) || priorityBtnRef.current?.contains(nextTarget))) {
        return;
      }
      if (nextTarget && overrideMenuRef.current && !overrideMenuRef.current.contains(nextTarget)) {
        setShowOverrideMenu(false);
      }
    };
    document.addEventListener("mousedown", handleOutsideClick);
    window.addEventListener("keydown", handleEscape, true);
    const menuEl = overrideMenuRef.current;
    if (menuEl) {
      menuEl.addEventListener("focusout", handleFocusOut);
    }
    return () => {
      document.removeEventListener("mousedown", handleOutsideClick);
      window.removeEventListener("keydown", handleEscape, true);
      if (menuEl) {
        menuEl.removeEventListener("focusout", handleFocusOut);
      }
    };
  }, [showOverrideMenu]);

  useEffect(() => {
    setMoreMenuOpen(false);
    setTrackProgressOpen(false);
    setMatchedSituation(null);
    setDailyInsightExpanded(false);
  }, [id]);

  useEffect(() => {
    if (!moreMenuOpen) return undefined;
    const handleOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && moreMenuRef.current?.contains(target)) {
        return;
      }
      setMoreMenuOpen(false);
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setMoreMenuOpen(false);
      moreMenuRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    };
    document.addEventListener("mousedown", handleOutsideClick);
    window.addEventListener("keydown", handleEscape, true);
    return () => {
      document.removeEventListener("mousedown", handleOutsideClick);
      window.removeEventListener("keydown", handleEscape, true);
    };
  }, [moreMenuOpen]);

  const handleThemeChange = (theme: "light" | "dark") => {
    setBodyTheme(theme);
    if (typeof localStorage !== "undefined") localStorage.setItem("zymail_body_theme", theme);
  };

  useEffect(() => {
    const handlePreviewMessage = (event: MessageEvent) => {
      if (!bodyIframeRef.current || event.source !== bodyIframeRef.current.contentWindow) return;
      const request = parseImagePreviewMessage(event.data, window.location.origin);
      if (request) setPreviewImage(request);
    };
    window.addEventListener("message", handlePreviewMessage);
    return () => window.removeEventListener("message", handlePreviewMessage);
  }, []);

  useEffect(() => {
    setPreviewImage(null);
  }, [activeTab, id]);

  useEffect(() => {
    setActiveTab(initialTab || "body");
  }, [id, initialTab]);

  // Keep an already-open detail pane aligned with a read-dot action from the
  // sibling mail list without remounting the detail (which would destroy the
  // user's scroll/tab context).
  useEffect(() => {
    if (readState === undefined) return;
    if (pendingReadMutationRef.current?.emailId === id) return;
    setData((previous) => {
      if (previous && previous.email.id === id && previous.email.is_read !== readState) {
        autoReadIdRef.current = id;
        return { ...previous, email: { ...previous.email, is_read: readState } };
      }
      return previous;
    });
  }, [id, readState]);

  const closeImagePreview = () => {
    bodyIframeRef.current?.contentWindow?.postMessage({
      type: IMAGE_PREVIEW_RESTORE_FOCUS_MESSAGE_TYPE,
    }, "*");
    setPreviewImage(null);
  };

  const loadedIdRef = useRef<number | null>(null);
  const loadedThreadKeyRef = useRef<string | null>(null);
  const reloadControllerRef = useRef<AbortController | null>(null);
  const onReadChangeRef = useRef(onReadChange);
  onReadChangeRef.current = onReadChange;

  useEffect(() => () => {
    readRequestControllerRef.current?.abort();
    readRequestControllerRef.current = null;
    reloadControllerRef.current?.abort();
    reloadControllerRef.current = null;
    pendingReadMutationRef.current = null;
    if (triageMessageTimerRef.current !== null) {
      clearTimeout(triageMessageTimerRef.current);
      triageMessageTimerRef.current = null;
    }
    setTriageMessage(null);
  }, [id]);

  useEffect(() => {
    const controller = new AbortController();
    const generation = ++detailRequestGeneration.current;
    const isInitialForId = loadedIdRef.current !== id;
    if (isInitialForId) {
      loadedIdRef.current = id;
      loadedThreadKeyRef.current = null;
      // The triage pending count belongs to one mail; a freshly opened mail must not inherit it.
      setLinkedPendingCount(null);
      setThreadData(null);
      setThreadError(null);
      setThreadRetryVersion(0);
      setLoading(true);
    }
    fetch(`/api/emails/${id}`, { signal: controller.signal })
      .then(async (res) => {
        const result = await res.json();
        if (!res.ok || !result || !result.email) {
          throw new Error(result?.message || "无法加载邮件详情");
        }
        return result as MailDetailData;
      })
      .then((result) => {
        if (controller.signal.aborted || generation !== detailRequestGeneration.current) return;
        const email = result.email as Mail;
        const shouldAutoRead = Boolean(
          autoMarkRead
          && isInitialForId
          && email.direction !== "outbound"
          && email.is_read === 0
          && autoReadIdRef.current !== email.id,
        );
        if (isInitialForId) {
          autoReadIdRef.current = email.id;
        }
        if (shouldAutoRead) {
          const optimisticResult: MailDetailData = {
            ...result,
            email: { ...email, is_read: 1 },
          };
          setData(optimisticResult);
          setLoading(false);

          readRequestControllerRef.current?.abort();
          const readController = new AbortController();
          readRequestControllerRef.current = readController;
          pendingReadMutationRef.current = { emailId: email.id, isRead: 1 };
          const readGen = ++readMutationGeneration.current;
          persistLocalReadState(email.id, true, readController.signal)
            .then(() => {
              if (readController.signal.aborted || readGen !== readMutationGeneration.current) return;
              onReadChangeRef.current?.(email.id, true);
            })
            .catch((reason: unknown) => {
              if (readController.signal.aborted || readGen !== readMutationGeneration.current) return;
              autoReadIdRef.current = null;
              setData((prev) => (prev ? { ...prev, email: { ...prev.email, is_read: 0 } } : prev));
              showTriageMessage(reason instanceof Error ? reason.message : "本地已读状态保存失败，请重试", 5000);
            })
            .finally(() => {
              if (readRequestControllerRef.current === readController) {
                readRequestControllerRef.current = null;
                pendingReadMutationRef.current = null;
              }
            });
          return;
        }
        const pendingRead = pendingReadMutationRef.current;
        const normalizedResult = pendingRead?.emailId === email.id
          && email.is_read !== pendingRead.isRead
          ? { ...result, email: { ...email, is_read: pendingRead.isRead } }
          : result;
        setData((prev) => (!isInitialForId && prev && isSameMailDetail(prev, normalizedResult) ? prev : normalizedResult));
        setLoading(false);
      })
      .catch(() => {
        if (controller.signal.aborted || generation !== detailRequestGeneration.current) return;
        if (isInitialForId) {
          setData(null);
          setLoading(false);
        }
      });
    return () => {
      controller.abort();
    };
  }, [id, version, autoMarkRead]);

  useEffect(() => {
    if (activeTab !== "thread") return;
    let cancelled = false;
    const threadKey = `${id}:${threadRetryVersion}`;
    const isHardThreadLoad = loadedThreadKeyRef.current !== threadKey;
    if (isHardThreadLoad) {
      loadedThreadKeyRef.current = threadKey;
      setThreadLoading(true);
      setThreadError(null);
    }
    fetch(`/api/emails/${id}/thread`)
      .then(async (res) => {
        const result = await res.json();
        if (!res.ok) throw new Error(result.message || "无法加载会话线程");
        return result as ThreadData;
      })
      .then((result) => {
        if (cancelled) return;
        setThreadData(result);
        setThreadLoading(false);
        setThreadError(null);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (isHardThreadLoad) {
          setThreadError(error instanceof Error ? error.message : "无法加载会话线程");
          setThreadLoading(false);
        }
      });
    return () => { cancelled = true; };
  }, [activeTab, id, version, threadRetryVersion]);

  const memoHtmlBody = data?.email?.html_body;
  const memoIsSpam = data?.email ? isSpamEmail(data.email as any) : false;
  const safeHtmlBody = useMemo(
    () => (memoHtmlBody ? sanitizeEmailHtml(memoHtmlBody, { isSpam: memoIsSpam }) : ""),
    [memoHtmlBody, memoIsSpam],
  );

  if (loading) {
    return (
      <MailDetailShell onBack={onBack} backLabel={backLabel} embeddedInToday={embeddedInToday}>
        {embeddedInToday && todaySlot?.headerClose && (
          <div className="mail-detail__embedded-state-header">{todaySlot.headerClose}</div>
        )}
        <div style={{ ...MAIL_DETAIL_STATE_STYLE, color: "var(--text-muted)", textAlign: "center" }}>
          <span style={{ fontSize: "var(--font-base)", fontWeight: "var(--weight-medium)" }}>正在加载邮件详情…</span>
        </div>
      </MailDetailShell>
    );
  }

  if (!data || !data.email) {
    return (
      <MailDetailShell onBack={onBack} backLabel={backLabel} embeddedInToday={embeddedInToday}>
        {embeddedInToday && todaySlot?.headerClose && (
          <div className="mail-detail__embedded-state-header">{todaySlot.headerClose}</div>
        )}
        <div style={{ ...MAIL_DETAIL_STATE_STYLE, color: "var(--text-muted)", textAlign: "center" }}>
          <span style={{ fontSize: "var(--font-base)" }}>未找到邮件信息</span>
        </div>
      </MailDetailShell>
    );
  }

  const { email, actions = [], attachments = [], threadMails = [] } = data;
  const rawEmail = email as any;
  const isManualClassification = email.classified_by === "user";
  const classificationReason = email.reasoning?.trim();
  const hasClassificationReason = Boolean(classificationReason
    && classificationReason !== "user_manual_override"
    && classificationReason !== email.reason_code);
  const showsClassificationReason = isManualClassification || hasClassificationReason;
  const pendingActionsFromDetail = actions.filter((action) => action.status === "pending").length;
  const visiblePendingCount = linkedPendingCount ?? (rawEmail.triage_state === "handled"
    ? pendingActionsFromDetail : null);
  const showsPendingWorkNotice = visiblePendingCount !== null && visiblePendingCount > 0;
  // Once triage reports its own related-pending count, that answer is authoritative until the
  // refreshed detail lands: the stale action list must not resurrect the combined offer, and the
  // two pending-work notices stay mutually exclusive by construction.
  const hasTriagePendingAnswer = linkedPendingCount !== null;
  const isSpam = memoIsSpam;
  // Handling a mail never completes work implicitly, so the combined action is offered next to the
  // pending-work notice instead of sitting beside the plain one-click "mark as handled" button.
  const canCombineWithPendingWork = !isSpam
    && !hasTriagePendingAnswer
    && rawEmail.triage_state !== "handled"
    && pendingActionsFromDetail > 0;
  const showsSpamPendingNotice = !isSpam && showsPendingWorkNotice;
  const emailPrompt = !isSpam ? buildPromptSafely(() => buildEmailAgentPrompt(data)) : null;
  const threadPrompt = !isSpam ? buildPromptSafely(() => buildThreadAgentPrompt(email.id, {
    thread_id: threadData?.thread_id,
    subject: email.subject,
  })) : null;
  const allAttachmentsPrompt = (!isSpam && attachments.length > 1)
    ? buildPromptSafely(() => buildAllAttachmentsAgentPrompt(data))
    : null;

  const handleCopyBody = () => {
    const textToCopy = isSpam ? (email.text_body || "") : (email.html_body || email.text_body || "");
    if (textToCopy) {
      navigator.clipboard.writeText(textToCopy);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const isLight = bodyTheme === "light";
  const imagePreviewCss = `
    #zymail-image-preview-trigger {
      position: absolute;
      z-index: 2147483647;
      display: none;
      align-items: center;
      gap: 5px;
      min-height: 30px;
      padding: 5px 9px;
      border: 1px solid rgba(255, 255, 255, 0.88);
      border-radius: 8px;
      background: rgba(15, 23, 42, 0.88);
      color: #ffffff;
      box-shadow: 0 5px 16px rgba(15, 23, 42, 0.28);
      font: 700 12px/1 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif;
      cursor: pointer;
      -webkit-backdrop-filter: blur(6px);
      backdrop-filter: blur(6px);
    }
    #zymail-image-preview-trigger:hover { background: #1d4ed8; }
    #zymail-image-preview-trigger:focus-visible {
      outline: 3px solid rgba(96, 165, 250, 0.62);
      outline-offset: 2px;
    }
    img[data-preview-bound="true"] { cursor: zoom-in; }
  `;
  const spamIframeCss = isSpam
    ? `
    a, button, input, select, textarea, [role="button"], [role="link"], img {
      pointer-events: none !important;
      cursor: not-allowed !important;
    }
    a {
      color: ${isLight ? "#94a3b8" : "#64748b"} !important;
      text-decoration: line-through !important;
    }
    #zymail-image-preview-trigger {
      display: none !important;
    }
  `
    : "";
  const iframeCss = isLight
    ? `
    html { color-scheme: light; }
    * { scrollbar-width: thin; scrollbar-color: #cbd5e1 transparent; }
    @supports not (scrollbar-color: auto) {
      * { scrollbar-width: auto; }
      ::-webkit-scrollbar { width: 6px; height: 6px; }
      ::-webkit-scrollbar-track { background: transparent; }
      ::-webkit-scrollbar-thumb { background: #cbd5e1; border-radius: 9999px; }
      ::-webkit-scrollbar-thumb:hover { background: #94a3b8; }
    }
    html, body {
      box-sizing: border-box;
      max-width: 100%;
      overflow-x: auto;
    }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "WenQuanYi Micro Hei", "Segoe UI", Roboto, sans-serif;
      color: #0f172a;
      background: #ffffff;
      padding: 16px 20px 24px;
      margin: 0;
      line-height: 1.72;
      word-break: break-word;
      overflow-wrap: break-word;
      font-size: 14px;
    }
    a, pre, code { overflow-wrap: break-word; word-break: break-word; }
    a { color: #1d4ed8; text-decoration: underline; font-weight: 500; }
    ${RESPONSIVE_EMAIL_IMAGE_CSS}
    ${imagePreviewCss}
    ${spamIframeCss}
    
    /* Modern Image Placeholder Card - Light Mode */
    .img-placeholder-card {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 10px 14px;
      margin: 10px 0;
      background: #f8fafc;
      border: 1px dashed #cbd5e1;
      border-radius: 10px;
      color: #334155;
      font-size: 13px;
      line-height: 1.4;
      box-shadow: 0 1px 3px rgba(15, 23, 42, 0.04);
      max-width: 100%;
      box-sizing: border-box;
    }
    .img-placeholder-card .icon-box {
      width: 36px;
      height: 36px;
      border-radius: 8px;
      background: #e0f2fe;
      color: #0284c7;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .img-placeholder-card .info-box {
      flex: 1;
      min-width: 0;
    }
    .img-placeholder-card .info-title {
      font-weight: 700;
      color: #0f172a;
      font-size: 13px;
      margin-bottom: 2px;
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .img-placeholder-card .info-sub {
      color: #64748b;
      font-size: 11px;
      word-break: break-all;
    }
    .img-placeholder-card .action-btn {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 4px 10px;
      border-radius: 6px;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      color: #0284c7;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
      text-decoration: none;
      flex-shrink: 0;
      box-shadow: 0 1px 2px rgba(0,0,0,0.05);
    }
    .img-placeholder-card .action-btn:hover {
      background: #f1f5f9;
      border-color: #0284c7;
    }

    table[role="presentation"] { display: table; width: 100%; border: 0; border-collapse: collapse; margin: 0; }
    table[role="presentation"] > thead > tr > th,
    table[role="presentation"] > tbody > tr > th,
    table[role="presentation"] > tfoot > tr > th,
    table[role="presentation"] > tr > th,
    table[role="presentation"] > thead > tr > td,
    table[role="presentation"] > tbody > tr > td,
    table[role="presentation"] > tfoot > tr > td,
    table[role="presentation"] > tr > td { border: 0; padding: 0; }
    [data-mail-block="signature"] table,
    [data-mail-block="signature"] td,
    [data-mail-block="signature"] th { border: 0; }
    table:not([role="presentation"]) { border-collapse: collapse; display: table; max-width: 100%; margin: 10px 0; font-size: 13px; color: #0f172a; }
    table:not([role="presentation"]) > thead > tr > th,
    table:not([role="presentation"]) > tbody > tr > th,
    table:not([role="presentation"]) > tfoot > tr > th,
    table:not([role="presentation"]) > tr > th,
    table:not([role="presentation"]) > thead > tr > td,
    table:not([role="presentation"]) > tbody > tr > td,
    table:not([role="presentation"]) > tfoot > tr > td,
    table:not([role="presentation"]) > tr > td { border: 1px solid #cbd5e1; padding: 8px 12px; text-align: left; }
    table:not([role="presentation"]) > thead > tr > th,
    table:not([role="presentation"]) > tbody > tr > th,
    table:not([role="presentation"]) > tfoot > tr > th,
    table:not([role="presentation"]) > tr > th { background: #f1f5f9; color: #0f172a; font-weight: 700; word-break: keep-all; }
    blockquote { border-left: 3px solid #2563eb; margin: 8px 0; padding: 4px 0 4px 12px; color: #334155; background: #f8fafc; border-radius: 0 4px 4px 0; }
    mark.zymail-search-highlight { background: #fef3c7; color: #78350f; border-radius: 2px; padding: 0 1px; }
  `
    : `
    html { color-scheme: dark; }
    * { scrollbar-width: thin; scrollbar-color: rgba(148, 163, 184, 0.42) transparent; }
    @supports not (scrollbar-color: auto) {
      * { scrollbar-width: auto; }
      ::-webkit-scrollbar { width: 6px; height: 6px; }
      ::-webkit-scrollbar-track { background: transparent; }
      ::-webkit-scrollbar-thumb { background: rgba(148, 163, 184, 0.42); border-radius: 9999px; }
      ::-webkit-scrollbar-thumb:hover { background: rgba(148, 163, 184, 0.64); }
    }
    html, body {
      box-sizing: border-box;
      max-width: 100%;
      overflow-x: auto;
    }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "WenQuanYi Micro Hei", "Segoe UI", Roboto, sans-serif;
      color: #f5f5f7;
      background: #151517;
      padding: 14px 16px 20px;
      margin: 0;
      line-height: 1.72;
      word-break: break-word;
      overflow-wrap: break-word;
      font-size: 14px;
    }
    a, pre, code { overflow-wrap: break-word; word-break: break-word; }
    a { color: #6ca6ff; text-decoration: underline; font-weight: 500; }
    ${RESPONSIVE_EMAIL_IMAGE_CSS}
    ${imagePreviewCss}
    ${spamIframeCss}

    /* Modern Image Placeholder Card - Dark Mode */
    .img-placeholder-card {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 10px 14px;
      margin: 10px 0;
      background: #1e293b;
      border: 1px dashed #475569;
      border-radius: 10px;
      color: #cbd5e1;
      font-size: 13px;
      line-height: 1.4;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.2);
      max-width: 100%;
      box-sizing: border-box;
    }
    .img-placeholder-card .icon-box {
      width: 36px;
      height: 36px;
      border-radius: 8px;
      background: rgba(56, 189, 248, 0.15);
      color: #38bdf8;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .img-placeholder-card .info-box {
      flex: 1;
      min-width: 0;
    }
    .img-placeholder-card .info-title {
      font-weight: 700;
      color: #f8fafc;
      font-size: 13px;
      margin-bottom: 2px;
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .img-placeholder-card .info-sub {
      color: #94a3b8;
      font-size: 11px;
      word-break: break-all;
    }
    .img-placeholder-card .action-btn {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 4px 10px;
      border-radius: 6px;
      background: rgba(30, 41, 59, 0.8);
      border: 1px solid rgba(255, 255, 255, 0.15);
      color: #38bdf8;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
      text-decoration: none;
      flex-shrink: 0;
    }

    table[role="presentation"] { display: table; width: 100%; border: 0; border-collapse: collapse; margin: 0; }
    table[role="presentation"] > thead > tr > th,
    table[role="presentation"] > tbody > tr > th,
    table[role="presentation"] > tfoot > tr > th,
    table[role="presentation"] > tr > th,
    table[role="presentation"] > thead > tr > td,
    table[role="presentation"] > tbody > tr > td,
    table[role="presentation"] > tfoot > tr > td,
    table[role="presentation"] > tr > td { border: 0; padding: 0; }
    [data-mail-block="signature"] table,
    [data-mail-block="signature"] td,
    [data-mail-block="signature"] th { border: 0 !important; background-color: transparent !important; }
    table:not([role="presentation"]) { border-collapse: collapse; display: table; max-width: 100%; margin: 10px 0; font-size: 13px; color: #f8fafc; }
    table:not([role="presentation"]) > thead > tr > th,
    table:not([role="presentation"]) > tbody > tr > th,
    table:not([role="presentation"]) > tfoot > tr > th,
    table:not([role="presentation"]) > tr > th,
    table:not([role="presentation"]) > thead > tr > td,
    table:not([role="presentation"]) > tbody > tr > td,
    table:not([role="presentation"]) > tfoot > tr > td,
    table:not([role="presentation"]) > tr > td { border: 1px solid rgba(255,255,255,0.2); padding: 8px 12px; text-align: left; }
    table:not([role="presentation"]) > thead > tr > th,
    table:not([role="presentation"]) > tbody > tr > th,
    table:not([role="presentation"]) > tfoot > tr > th,
    table:not([role="presentation"]) > tr > th { background: rgba(255,255,255,0.12); color: #ffffff; font-weight: 700; word-break: keep-all; }
    blockquote { border-left: 3px solid #38bdf8; margin: 8px 0; padding: 4px 0 4px 12px; color: #cbd5e1; background: rgba(255, 255, 255, 0.05); border-radius: 0 4px 4px 0; }
    mark.zymail-search-highlight { background: #593f12; color: #fde68a; border-radius: 2px; padding: 0 1px; }
    
    /* Smart Dark Mode Contrast Correction for Inline Dark Styles */
    [style*="color: black"], [style*="color: #000"], [style*="color:#000"],
    [style*="color: #0b0b0b" i], [style*="color:#0b0b0b" i],
    [style*="color: #111"], [style*="color: #222"], [style*="color: #333"], [style*="color:#333"],
    [style*="color: #444"], [style*="color: #555"],
    [style*="color:#172b4d" i], [style*="color: #172b4d" i],
    [style*="color:#1f2937" i], [style*="color: #1f2937" i],
    [style*="color:#0f172a" i], [style*="color: #0f172a" i],
    [style*="color:#1e293b" i], [style*="color: #1e293b" i] {
      color: #f1f5f9 !important;
    }
    [style*="color:#5b6573" i], [style*="color: #5b6573" i],
    [style*="color:#4b5563" i], [style*="color: #4b5563" i],
    [style*="color:#6b7280" i], [style*="color: #6b7280" i] {
      color: #94a3b8 !important;
    }
    [style*="color:#003584" i], [style*="color: #003584" i],
    [style*="color:#1d4ed8" i], [style*="color: #1d4ed8" i],
    [style*="color:#195e99" i], [style*="color: #195e99" i] {
      color: #60a5fa !important;
    }
    [style*="background-color:#ffffff" i], [style*="background-color: #ffffff" i],
    [style*="background:#ffffff" i], [style*="background: #ffffff" i],
    [style*="background-color:#fff;" i], [style*="background-color: #fff;" i] {
      background-color: transparent !important;
    }
    [style*="background-color:#eef4fb" i], [style*="background-color: #eef4fb" i],
    [style*="background:#eef4fb" i], [style*="background: #eef4fb" i],
    [style*="background-color:#f4f7fb" i], [style*="background-color: #f4f7fb" i],
    [style*="background:#f4f7fb" i], [style*="background: #f4f7fb" i],
    [style*="background-color:#f3f6fb" i], [style*="background-color: #f3f6fb" i],
    [style*="background-color:#f8fafc" i], [style*="background-color: #f8fafc" i],
    [style*="background-color:#f8fbfe" i], [style*="background-color: #f8fbfe" i],
    [style*="background-color:#f9fafb" i], [style*="background-color: #f9fafb" i] {
      background-color: rgba(148, 163, 184, 0.12) !important;
    }
    [style*="background-color:#fff4f2" i], [style*="background-color: #fff4f2" i],
    [style*="background:#fff4f2" i], [style*="background: #fff4f2" i] {
      background-color: rgba(248, 113, 113, 0.14) !important;
    }
  `;

  const iframeSrcDoc = safeHtmlBody
    ? `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>${iframeCss}${EMAIL_SIGNATURE_SPACING_CSS}</style>
</head>
<body${isSpam ? ' data-zymail-spam="true"' : ""}>
  ${!isSpam ? '<button id="zymail-image-preview-trigger" type="button" aria-label="放大查看邮件正文图片" title="放大查看">⌕ 放大查看</button>' : ""}
  ${safeHtmlBody}
  <script>
    (function() {
      var isSpam = ${isSpam ? "true" : "false"};
      var previewTrigger = document.getElementById("zymail-image-preview-trigger");
      var activePreviewImage = null;
      var previewFocusTarget = null;
      var hidePreviewTimer = null;

      if (isSpam) {
        if (previewTrigger) previewTrigger.style.display = "none";
        document.addEventListener("click", function(event) {
          var target = event.target;
          var el = target && target.closest ? target.closest("a, button, input, select, textarea, img, [role='button'], [role='link']") : null;
          if (el) {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            return false;
          }
        }, true);
        document.addEventListener("auxclick", function(event) {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation();
          return false;
        }, true);
        document.addEventListener("keydown", function(event) {
          var target = event.target;
          var el = target && target.closest ? target.closest("a, button, input, select, textarea, img, [role='button'], [role='link']") : null;
          if (el && (event.key === "Enter" || event.key === " ")) {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            return false;
          }
        }, true);
      }

      function clearPreviewTimer() {
        if (hidePreviewTimer) {
          clearTimeout(hidePreviewTimer);
          hidePreviewTimer = null;
        }
      }

      function declaredImageDimension(img, name) {
        return parseInt(img.getAttribute(name) || img.style[name] || "0", 10) || 0;
      }

      function isTrackingImage(img) {
        var declaredWidth = declaredImageDimension(img, "width");
        var declaredHeight = declaredImageDimension(img, "height");
        var naturalWidth = img.naturalWidth || 0;
        var naturalHeight = img.naturalHeight || 0;
        return [declaredWidth, declaredHeight, naturalWidth, naturalHeight]
          .some(function(value) { return value > 0 && value <= 2; });
      }

      function canPreviewImage(img) {
        if (isSpam) return false;
        return Boolean(
          img && img.isConnected && img.dataset.processed !== "true" &&
          img.style.display !== "none" && img.complete &&
          img.naturalWidth > 0 && img.naturalHeight > 0 && !isTrackingImage(img)
        );
      }

      function positionPreviewTrigger() {
        if (!previewTrigger || !canPreviewImage(activePreviewImage)) {
          if (previewTrigger) previewTrigger.style.display = "none";
          return;
        }
        var rect = activePreviewImage.getBoundingClientRect();
        previewTrigger.style.display = "inline-flex";
        var triggerWidth = previewTrigger.offsetWidth || 92;
        previewTrigger.style.left = Math.max(window.scrollX + rect.left + 6, window.scrollX + rect.right - triggerWidth - 6) + "px";
        previewTrigger.style.top = window.scrollY + rect.top + 6 + "px";
      }

      function showPreviewTrigger(img) {
        clearPreviewTimer();
        if (!canPreviewImage(img)) return;
        activePreviewImage = img;
        positionPreviewTrigger();
      }

      function hidePreviewTriggerSoon() {
        clearPreviewTimer();
        hidePreviewTimer = setTimeout(function() {
          if (previewTrigger && document.activeElement !== previewTrigger && document.activeElement !== activePreviewImage) {
            previewTrigger.style.display = "none";
          }
        }, 100);
      }

      function openImagePreview(img, focusTarget) {
        if (!canPreviewImage(img)) return;
        previewFocusTarget = focusTarget || img;
        window.parent.postMessage({
          type: "zymail:image-preview",
          src: img.currentSrc || img.src || img.getAttribute("src") || "",
          alt: (img.getAttribute("alt") || "邮件正文图片").trim() || "邮件正文图片"
        }, "*");
      }

      if (previewTrigger) {
        previewTrigger.addEventListener("mouseenter", clearPreviewTimer);
        previewTrigger.addEventListener("mouseleave", hidePreviewTriggerSoon);
        previewTrigger.addEventListener("click", function() { openImagePreview(activePreviewImage, previewTrigger); });
      }

      window.addEventListener("message", function(event) {
        if (
          event.source !== window.parent || !event.data ||
          event.data.type !== "${IMAGE_PREVIEW_RESTORE_FOCUS_MESSAGE_TYPE}"
        ) return;
        if (previewFocusTarget === previewTrigger && canPreviewImage(activePreviewImage)) {
          positionPreviewTrigger();
        }
        if (previewFocusTarget && previewFocusTarget.isConnected) {
          previewFocusTarget.focus({ preventScroll: true });
        } else if (canPreviewImage(activePreviewImage)) {
          activePreviewImage.focus({ preventScroll: true });
        }
      });

      function processImages() {
        var imgs = document.querySelectorAll("img");
        imgs.forEach(function(img) {
          if (img.dataset.processed === "true") return;

          var src = img.getAttribute("src") || "";
          var origSrc = "";
          try { origSrc = decodeURIComponent(img.getAttribute("data-original-src") || ""); } catch(e) { origSrc = img.getAttribute("data-original-src") || ""; }
          var alt = (img.getAttribute("alt") || "").trim();

          // Hide 1x1 tracking pixels
          if (isTrackingImage(img)) {
            img.style.display = "none";
            img.dataset.processed = "true";
            return;
          }

          if (img.dataset.previewBound === "true") return;
          img.dataset.previewBound = "true";
          if (!img.hasAttribute("tabindex")) img.tabIndex = 0;
          img.addEventListener("mouseenter", function() { showPreviewTrigger(img); });
          img.addEventListener("mouseleave", hidePreviewTriggerSoon);
          img.addEventListener("focus", function() { showPreviewTrigger(img); });
          img.addEventListener("blur", hidePreviewTriggerSoon);
          img.addEventListener("click", function(event) {
            event.preventDefault();
            event.stopPropagation();
            openImagePreview(img, img);
          });
          img.addEventListener("keydown", function(event) {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              openImagePreview(img, img);
            }
          });

          var displayAlt = alt ? '「' + alt + '」' : "内嵌图片资源";

          function escapeHtml(value) {
            return String(value || "").replace(/[&<>"']/g, function(ch) {
              return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
            });
          }

          function isSafeLink(value) {
            return /^(https?:|\\/|#)/i.test(String(value || ""));
          }

          function replaceWithCard(titleText, subText, iconType, rawUrl) {
            if (img.dataset.processed === "true") return;
            img.dataset.processed = "true";

            var card = document.createElement("div");
            card.className = "img-placeholder-card";

            var svgIcon = iconType === "cid"
              ? '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>'
              : '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>';

            var actionHtml = "";
            var linkTarget = rawUrl || src;
            var linkSvg = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:4px"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>';
            if (!isSpam && isSafeLink(linkTarget)) {
              actionHtml = '<a class="action-btn" href="' + escapeHtml(linkTarget) + '" target="_blank" rel="noopener noreferrer">' + linkSvg + '打开图片链接</a>';
            }

            card.innerHTML = 
              '<div class="icon-box">' + svgIcon + '</div>' +
              '<div class="info-box">' +
                '<div class="info-title">' + escapeHtml(titleText) + ' <span style="font-weight: 500; opacity: 0.85;">' + escapeHtml(displayAlt) + '</span></div>' +
                '<div class="info-sub">' + escapeHtml(subText) + '</div>' +
              '</div>' +
              actionHtml;

            if (img.parentNode) {
              img.parentNode.replaceChild(card, img);
            }
          }

          function doHandleError() {
            if (activePreviewImage === img && previewTrigger) previewTrigger.style.display = "none";
            // External images are deliberately stripped by the sanitizer
            // (data-external-image-blocked + data-blocked-src). Report the real
            // reason instead of mislabeling them as CID resources.
            if (img.dataset.externalImageBlocked === "true") {
              var blockedUrl = img.dataset.blockedSrc || origSrc || src;
              var blockedText = "为保护隐私，外部图片默认不自动加载";
              replaceWithCard("外部图片已拦截", blockedText, "error", blockedUrl);
              return;
            }
            var isCid = !src || src.startsWith("cid:") || origSrc.startsWith("cid:") || src.indexOf("/cid/") !== -1 || src.indexOf("/attachments/") !== -1;
            if (isCid) {
              replaceWithCard(
                "CID 附件资源",
                "Coremail 邮件内嵌 CID 资源受本地环境网络隔离保护，建议登录 Webmail 查看原图",
                "cid",
                origSrc || src
              );
            } else {
              var displayUrl = origSrc || src;
              var unreachableText = "图片暂时无法加载，可能是网络、登录状态或原始资源不可用。请稍后重试；如果仍无法显示，请联系发件人提供图片。";
              replaceWithCard("图片不可达", unreachableText, "error", displayUrl);
            }
          }

          // Replace sanitizer-blocked external images immediately on first pass so
          // the body does not jump 50ms-200ms later when fallback timers fire.
          if (img.dataset.externalImageBlocked === "true") {
            doHandleError();
            return;
          }
          // Trigger error if already complete with zero natural width/height
          if (img.complete && (img.naturalWidth === 0 || img.naturalHeight === 0)) {
            doHandleError();
          } else {
            img.onerror = doHandleError;
            img.addEventListener("error", doHandleError);
          }
        });
      }

      function wrapWideTables() {
        var tables = document.querySelectorAll('table:not([role="presentation"])');
        tables.forEach(function(table) {
          if (table.closest('[data-zymail-table-wrap]') || table.closest('[data-mail-block="signature"]')) return;
          var parent = table.parentElement;
          if (!parent) return;
          var availableWidth = parent.clientWidth || document.documentElement.clientWidth || 0;
          if (availableWidth > 0 && table.scrollWidth > availableWidth) {
            var wrap = document.createElement("div");
            wrap.setAttribute("data-zymail-table-wrap", "true");
            wrap.style.maxWidth = "100%";
            wrap.style.overflowX = "auto";
            wrap.style.webkitOverflowScrolling = "touch";
            parent.insertBefore(wrap, table);
            wrap.appendChild(table);
          }
        });
      }

      function highlightSearchTerms() {
        var tokens = ${JSON.stringify(highlightTokens).replace(/</g, "\\u003c")};
        if (!tokens || !tokens.length || !document.body || !document.createTreeWalker) return;
        if (document.body.dataset.zymailHighlighted === "true") return;
        document.body.dataset.zymailHighlighted = "true";
        var escaped = tokens.map(function(t) { return String(t).replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&"); });
        var regex;
        try { regex = new RegExp("(" + escaped.join("|") + ")", "gi"); } catch (e) { return; }
        var skipTags = { SCRIPT: 1, STYLE: 1, MARK: 1, BUTTON: 1, TEXTAREA: 1 };
        var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
          acceptNode: function(node) {
            if (!node.nodeValue || !node.parentElement) return NodeFilter.FILTER_REJECT;
            if (skipTags[node.parentElement.tagName]) return NodeFilter.FILTER_REJECT;
            return NodeFilter.FILTER_ACCEPT;
          }
        });
        var textNodes = [];
        var current;
        while ((current = walker.nextNode())) textNodes.push(current);
        var matchCount = 0;
        for (var i = 0; i < textNodes.length && matchCount < ${MAX_HIGHLIGHT_MATCHES}; i += 1) {
          var node = textNodes[i];
          var text = node.nodeValue || "";
          regex.lastIndex = 0;
          var match = regex.exec(text);
          if (!match) continue;
          var frag = document.createDocumentFragment();
          var lastIndex = 0;
          while (match && matchCount < ${MAX_HIGHLIGHT_MATCHES}) {
            if (match[0].length === 0) { regex.lastIndex += 1; match = regex.exec(text); continue; }
            if (match.index > lastIndex) frag.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
            var mark = document.createElement("mark");
            mark.className = "zymail-search-highlight";
            mark.appendChild(document.createTextNode(match[0]));
            frag.appendChild(mark);
            lastIndex = match.index + match[0].length;
            matchCount += 1;
            match = regex.exec(text);
          }
          if (lastIndex < text.length) frag.appendChild(document.createTextNode(text.slice(lastIndex)));
          if (node.parentNode) node.parentNode.replaceChild(frag, node);
        }
      }

      function handleContentRefresh() {
        processImages();
        wrapWideTables();
        highlightSearchTerms();
      }

      handleContentRefresh();
      document.addEventListener("DOMContentLoaded", handleContentRefresh);
      window.addEventListener("load", handleContentRefresh);
      window.addEventListener("scroll", positionPreviewTrigger, { passive: true });
      window.addEventListener("resize", function() {
        positionPreviewTrigger();
        wrapWideTables();
      });
      setTimeout(handleContentRefresh, 50);
      setTimeout(handleContentRefresh, 200);
      setTimeout(handleContentRefresh, 600);
      setTimeout(handleContentRefresh, 1500);
      setTimeout(handleContentRefresh, 3000);
    })();
  </script>
</body>
</html>`
    : "";

  const reloadDetail = () => {
    reloadControllerRef.current?.abort();
    const controller = new AbortController();
    reloadControllerRef.current = controller;
    const generation = ++detailRequestGeneration.current;
    fetch(`/api/emails/${id}`, { signal: controller.signal })
      .then(async (res) => {
        const result = await res.json();
        if (!res.ok || !result || !result.email) return null;
        return result as MailDetailData;
      })
      .then((result) => {
        if (!result || controller.signal.aborted || generation !== detailRequestGeneration.current) return;
        const pendingRead = pendingReadMutationRef.current;
        const normalizedResult = pendingRead?.emailId === result.email.id
          && result.email.is_read !== pendingRead.isRead
          ? { ...result, email: { ...result.email, is_read: pendingRead.isRead } }
          : result;
        setData((prev) => (prev && isSameMailDetail(prev, normalizedResult) ? prev : normalizedResult));
      })
      .catch(() => {});
  };

  const handleToggleRead = async () => {
    if (!rawEmail) return;
    const targetState = rawEmail.is_read === 1 ? 0 : 1;
    const prevState = rawEmail.is_read === 1 ? 1 : 0;
    autoReadIdRef.current = id;
    readRequestControllerRef.current?.abort();
    const controller = new AbortController();
    readRequestControllerRef.current = controller;
    pendingReadMutationRef.current = { emailId: id, isRead: targetState };
    const generation = ++readMutationGeneration.current;
    setReadLoading(true);

    setData((prev) => (prev ? { ...prev, email: { ...prev.email, is_read: targetState } } : prev));

    try {
      await persistLocalReadState(id, targetState === 1, controller.signal);
      if (controller.signal.aborted || generation !== readMutationGeneration.current) return;
      onReadChange?.(id, targetState === 1);
      showTriageMessage(targetState === 1 ? "✓ 邮件已标为已读" : "邮件已标为未读", 3000);
    } catch (err) {
      if (controller.signal.aborted || generation !== readMutationGeneration.current) return;
      setData((prev) => (prev ? { ...prev, email: { ...prev.email, is_read: prevState } } : prev));
      showTriageMessage(err instanceof Error ? err.message : "本地已读状态保存失败，请重试", 5000);
    } finally {
      if (readRequestControllerRef.current === controller) {
        readRequestControllerRef.current = null;
        pendingReadMutationRef.current = null;
      }
      if (generation === readMutationGeneration.current) setReadLoading(false);
    }
  };

  const handleTriage = async (state: "open" | "handled" | "snoozed" | "spam", snoozedDays?: number, selectedActions?: { id: number; version: number }[]) => {
    setTriageLoading(true);
    showTriageMessage(null);
    let snoozedUntil: string | undefined = undefined;
    if (snoozedDays) {
      snoozedUntil = computeNextMorningIso(snoozedDays);
    }
    try {
      const res = await fetch(`/api/emails/${id}/triage`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
        body: JSON.stringify({
          state,
          snoozed_until: snoozedUntil,
          version: rawEmail.triage_version ?? 0,
          ...(state === "handled" && selectedActions !== undefined ? { complete_actions: selectedActions } : {}),
        }),
      });
      const result = await res.json();
      if (!res.ok) {
        if (res.status === 409) {
          throw new Error("处置状态已被其他会话更新，已为您刷新最新数据");
        }
        throw new Error(result.message || "更新处置状态失败");
      }
      setLinkedPendingCount(state === "handled" && Number.isSafeInteger(result.related_pending_count)
        ? result.related_pending_count : null);
      showTriageMessage(state === "handled" && selectedActions?.length
        ? `邮件已处理，已完成 ${selectedActions.length} 项本地待办（飞书不自动同步）`
        : state === "spam"
          ? "已标为垃圾邮件并同步训练本地模型"
          : isSpam && state === "open"
            ? "已移出垃圾邮件并恢复至收件箱"
            : `已更新为: ${state === "handled"
              ? selectedActions ? "已处理，关联待办保留" : "已处理"
              : state === "snoozed" ? "稍后处理" : "未处理"}`, 3000);
      onTriageChange?.(id, state);
      setPendingMailDecision(null);
      reloadDetail();
    } catch (err) {
      showTriageMessage(err instanceof Error ? err.message : "更新失败", 5000);
      reloadDetail();
      if (selectedActions !== undefined) throw err;
    } finally {
      setTriageLoading(false);
    }
  };

  const reviewLinkedActions = async () => {
    setTriageLoading(true);
    try {
      const actions = await pendingActionsForEmail(id);
      if (actions.length) setPendingMailDecision(actions);
      else await handleTriage("handled");
    } catch (error) {
      showTriageMessage(error instanceof Error ? error.message : "无法核对关联待办，邮件尚未处理", 5000);
    } finally {
      setTriageLoading(false);
    }
  };

  const handleOverrideClassification = async (level: "P0" | "P1" | "P2") => {
    setShowOverrideMenu(false);
    try {
      const res = await fetch(`/api/emails/${id}/classification/override`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
        body: JSON.stringify({ level, reason: "用户在WebUI手动改判" }),
      });
      const result = await res.json();
      if (!res.ok) throw new Error(result.message || "覆盖分类失败");
      showTriageMessage(`优先级已调整为：${formatPriorityLabel(level)}`, 3000);
      onClassificationChange?.(id, level);
      reloadDetail();
    } catch (err) {
      showTriageMessage(err instanceof Error ? err.message : "覆盖失败", 5000);
    }
  };

  const handleResetClassification = async () => {
    setShowOverrideMenu(false);
    try {
      const res = await fetch(`/api/emails/${id}/classification/reset`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
        body: JSON.stringify({}),
      });
      const result = await res.json();
      if (!res.ok) throw new Error(result.message || "重置分类失败");
      showTriageMessage("已重置为系统规则默认分类", 3000);
      onClassificationChange?.(id, result.resetLevel ?? null);
      reloadDetail();
    } catch (err) {
      showTriageMessage(err instanceof Error ? err.message : "重置失败", 5000);
    }
  };

  return (
    <MailDetailShell onBack={onBack} backLabel={backLabel} embeddedInToday={embeddedInToday}>
      {pendingMailDecision && (
        <LinkedActionsDialog actions={pendingMailDecision} onCancel={() => setPendingMailDecision(null)}
          onConfirm={async (selected) => {
            await handleTriage("handled", undefined, selected);
            // handleTriage surfaces failures locally; keep the decision visible until success.
          }} />
      )}
      {previewImage && (
        <ImageLightbox
          key={previewImage.src}
          src={previewImage.src}
          alt={previewImage.alt}
          onClose={closeImagePreview}
        />
      )}

      {/* Subject & Meta Top Block: Crisp 2-Row Header (Row 1: subject + actions, Row 2: ContactHeader) */}
      <div className="mail-detail__subject-row">
        <div className="mail-detail__native-header">
        <div className="mail-detail__header-top">
        {/* Tier 1: Badges & Subject */}
        <div className="mail-detail__subject-tier">
          <div className="mail-detail__priority-badges">
            <div className="mail-detail__priority-anchor">
              <button
                ref={priorityBtnRef}
                type="button"
                disabled={isSpam}
                onClick={() => {
                  if (isSpam) return;
                  setShowOverrideMenu((prev) => !prev);
                }}
                aria-haspopup={isSpam ? undefined : "menu"}
                aria-expanded={isSpam ? undefined : showOverrideMenu}
                aria-describedby={!isSpam && showsClassificationReason ? priorityReasonId : undefined}
                title={isSpam
                  ? "垃圾邮件固定为常规级，请先移出垃圾后再调整优先级"
                  : `调整优先级（当前：${formatPriorityLabel(email.level)}${isManualClassification ? "，已人工覆盖" : ""}${hasClassificationReason ? ` · ${isManualClassification ? "判级说明" : "自动判级依据"}：${classificationReason}` : ""}，点击直接改判）`}
                className={`mail-detail__priority-btn badge-${normalizePriorityCode(email.level).toLowerCase()}`}
              >
                <span>{formatPriorityLabel(email.level)}</span>
                {!isSpam && isManualClassification && (
                  <span aria-hidden="true" className="mail-detail__priority-manual-mark">✎</span>
                )}
                {!isSpam && (
                  <UiIcon name="chevron-down" size={10} className="mail-detail__priority-chevron" />
                )}
              </button>
              {!isSpam && showsClassificationReason && (
                <span id={priorityReasonId} className="mail-detail__priority-reason sr-only">
                  <strong>{isManualClassification ? `手动判级：${formatPriorityLabel(email.level)}` : "自动判级依据"}</strong>
                  {hasClassificationReason && <span>：{classificationReason}</span>}
                </span>
              )}

              {!isSpam && showOverrideMenu && (
                <div
                  ref={overrideMenuRef}
                  role="menu"
                  aria-label="改判邮件分类"
                  className="mail-detail__override-menu"
                >
                  {showsClassificationReason && (
                    <div role="presentation" className="mail-detail__priority-reason-menu">
                      <strong>{isManualClassification ? `手动判级：${formatPriorityLabel(email.level)}` : "自动判级依据"}</strong>
                      {hasClassificationReason && <span>{classificationReason}</span>}
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() => handleOverrideClassification("P0")}
                    style={{
                      padding: "5px 8px",
                      textAlign: "left",
                      background: email.level === "P0" ? "var(--status-danger-bg)" : "var(--color-transparent)",
                      border: 0,
                      borderRadius: "var(--radius-sm)",
                      fontSize: "var(--font-xs)",
                      fontWeight: "var(--weight-semibold)",
                      color: "var(--status-danger-fg)",
                      cursor: "pointer",
                    }}
                  >
                    改判为 紧急
                  </button>
                  <button
                    type="button"
                    onClick={() => handleOverrideClassification("P1")}
                    style={{
                      padding: "5px 8px",
                      textAlign: "left",
                      background: email.level === "P1" ? "var(--status-warning-bg)" : "var(--color-transparent)",
                      border: 0,
                      borderRadius: "var(--radius-sm)",
                      fontSize: "var(--font-xs)",
                      fontWeight: "var(--weight-semibold)",
                      color: "var(--status-warning-fg)",
                      cursor: "pointer",
                    }}
                  >
                    改判为 重要
                  </button>
                  <button
                    type="button"
                    onClick={() => handleOverrideClassification("P2")}
                    style={{
                      padding: "5px 8px",
                      textAlign: "left",
                      background: email.level === "P2" ? "var(--surface-app)" : "var(--color-transparent)",
                      border: 0,
                      borderRadius: "var(--radius-sm)",
                      fontSize: "var(--font-xs)",
                      fontWeight: "var(--weight-semibold)",
                      color: "var(--text-muted)",
                      cursor: "pointer",
                    }}
                  >
                    改判为 常规
                  </button>
                  {isManualClassification && (
                    <button
                      type="button"
                      onClick={handleResetClassification}
                      style={{
                        padding: "5px 8px",
                        textAlign: "left",
                        background: "var(--color-transparent)",
                        borderTop: "1px solid var(--border-subtle)",
                        borderRadius: "var(--radius-sm)",
                        fontSize: "var(--font-xs)",
                        color: "var(--link-color)",
                        cursor: "pointer",
                      }}
                    >
                      恢复规则默认
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Triage state badge */}
            {rawEmail.triage_state === "handled" && (
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 3,
                  height: 24,
                  boxSizing: "border-box",
                  padding: "0 8px",
                  borderRadius: "var(--radius-sm)",
                  fontSize: "var(--font-xs)",
                  fontWeight: "var(--weight-semibold)",
                  background: "var(--status-success-bg)",
                  color: "var(--status-success-fg)",
                  border: "1px solid var(--status-success-border)",
                }}
              >
                ✓ 已处理
              </span>
            )}
            {isSpam && (
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 3,
                  height: 24,
                  boxSizing: "border-box",
                  padding: "0 8px",
                  borderRadius: "var(--radius-sm)",
                  fontSize: "var(--font-xs)",
                  fontWeight: "var(--weight-semibold)",
                  background: "var(--status-danger-bg)",
                  color: "var(--status-danger-fg)",
                  border: "1px solid var(--status-danger-border)",
                }}
              >
                <UiIcon name="ban" size={11} /> 垃圾邮件
              </span>
            )}
          </div>

          <h2 className="mail-detail__subject-title">
            {renderHighlightedText(email.subject || "(无主题)", highlightTokens)}
          </h2>
          {embeddedInToday && todaySlot?.headerClose && (
            <div className="mail-detail__embedded-close">{todaySlot.headerClose}</div>
          )}
        </div>

        {/* Tier 2: Dedicated Action Bar (single-row compact: Reply ▾, Agent, Handled, More) */}
        <div className="mail-detail__action-bar">
          {/* Primary Action Group: High frequency actions */}
          <div className="mail-detail__action-primary-group">
            <MailComposeActions
              mail={rawEmail}
              onOpenHumanCompose={onOpenHumanCompose}
              attachmentCount={attachments.length}
              merged
            />
            {embeddedInToday && todaySlot?.primaryActions}
          </div>

          {/* Secondary & Triage Action Group: handled toggle, Agent, and overflow menu */}
          <div className="mail-detail__action-secondary-group">
            {!embeddedInToday && email.direction !== "outbound" && !isSpam && (
              rawEmail.triage_state === "handled" ? (
                <button
                  type="button"
                  disabled={triageLoading}
                  onClick={() => handleTriage("open")}
                  title="点击标记为未处理"
                  aria-label="标记未处理"
                  className="btn btn-sm btn-secondary mail-detail__btn-handle mail-detail__btn--compact-narrow"
                >
                  <UiIcon name="reply" size={13} />
                  <span className="mail-detail__btn-label">标记未处理</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={triageLoading}
                  onClick={() => {
                    if (pendingActionsFromDetail > 0) {
                      void reviewLinkedActions();
                    } else {
                      void handleTriage("handled");
                    }
                  }}
                  title={pendingActionsFromDetail > 0 ? "核对关联待办并标记已处理" : "点击标记为已处理"}
                  aria-label="标记已处理"
                  className="btn btn-sm btn-secondary mail-detail__btn-handle mail-detail__btn--compact-narrow"
                >
                  <span className="mail-detail__btn-check" aria-hidden="true">✓</span>
                  <span className="mail-detail__btn-label">{" "}标记已处理</span>
                </button>
              )
            )}

            {!embeddedInToday && email.direction === "outbound" && (
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                disabled={trackSubmitting}
                onClick={() => {
                  const nextOpen = !trackProgressOpen;
                  setTrackProgressOpen(nextOpen);
                  if (nextOpen) {
                    void createWorkspaceApi()
                      .situationMatch({
                        emailIds: [email.id],
                        threadIds: email.thread_id ? [email.thread_id] : [],
                      })
                      .then((res) => setMatchedSituation(res?.situation ?? null))
                      .catch(() => setMatchedSituation(null));
                  }
                }}
                title="记录对方回复期待并加入「今日 → 等待中」"
              >
                <UiIcon name="clock" size={13} /> 跟踪进展
              </button>
            )}

            {isSpam ? (
              <PromptUnavailable message="垃圾邮件已禁用 Agent 提示词" />
            ) : emailPrompt?.prompt ? (
              <AgentPromptAction
                prompt={emailPrompt.prompt}
                resetKey={email.id}
                sourceKind="email"
                meta={{ title: email.subject || undefined, emailId: email.id, threadId: email.thread_id || undefined }}
              />
            ) : (
              <PromptUnavailable message={emailPrompt?.error} />
            )}

            {((embeddedInToday && (todaySlot?.overflowItems || email.direction !== "outbound")) || !embeddedInToday) && (
              <div
                className={`mail-detail__overflow-wrap${embeddedInToday ? "" : " mail-detail__overflow-wrap--standalone"}`}
                ref={moreMenuRef}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && moreMenuOpen) {
                    event.preventDefault();
                    event.stopPropagation();
                    setMoreMenuOpen(false);
                  }
                }}
              >
                <button
                  type="button"
                  className="btn btn-sm btn-secondary mail-detail__overflow-trigger"
                  aria-haspopup="menu"
                  aria-expanded={moreMenuOpen}
                  aria-label="更多邮件操作"
                  title="更多邮件操作"
                  onClick={() => setMoreMenuOpen((prev) => !prev)}
                >
                  <UiIcon name="more-horizontal" size={15} />
                </button>
                {moreMenuOpen && (
                  <div
                    className="mail-detail__overflow-menu"
                    role="menu"
                    aria-label="更多邮件操作"
                    onClick={(event) => {
                      if ((event.target as HTMLElement).closest("button")) {
                        setMoreMenuOpen(false);
                      }
                    }}
                  >
                    {todaySlot?.overflowItems}
                    {todaySlot?.overflowItems && email.direction !== "outbound" && (
                      <div className="mail-detail__overflow-divider" role="separator" />
                    )}
                    {email.direction !== "outbound" && (
                      <>
                        <button
                          type="button"
                          role="menuitem"
                          disabled={triageLoading || readLoading}
                          onClick={handleToggleRead}
                          className="mail-detail__overflow-item"
                        >
                          <UiIcon name={rawEmail.is_read === 0 ? "mail-open" : "mail"} size={13} />
                          <span>{readLoading ? "保存中…" : rawEmail.is_read === 0 ? "标为已读" : "标为未读"}</span>
                        </button>
                        {isSpam ? (
                          <button
                            type="button"
                            role="menuitem"
                            disabled={triageLoading}
                            onClick={() => handleTriage("open")}
                            className="mail-detail__overflow-item"
                          >
                            <UiIcon name="reply" size={13} /> 移出垃圾
                          </button>
                        ) : (
                          <button
                            type="button"
                            role="menuitem"
                            disabled={triageLoading}
                            onClick={() => handleTriage("spam")}
                            className="mail-detail__overflow-item mail-detail__overflow-item--danger"
                          >
                            <UiIcon name="ban" size={13} /> 标为垃圾
                          </button>
                        )}
                        <div className="mail-detail__overflow-divider" role="separator" />
                      </>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => handleThemeChange(isLight ? "dark" : "light")}
                      className="mail-detail__overflow-item"
                    >
                      <UiIcon name={isLight ? "moon" : "sun"} size={13} />
                      <span>{isLight ? "切换暗色正文阅读" : "切换亮色正文阅读"}</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
        </div>
        </div>

        <div className="mail-detail__meta-strip">
        {!embeddedInToday && email.direction === "outbound" && trackProgressOpen && (
          <div className="mail-detail__inline-track-drawer">
            <TrackProgressForm
              defaultTitle={email.subject || ""}
              defaultWaitingOn={(() => {
                const list = rawEmail?.to_list;
                if (Array.isArray(list) && list.length > 0) return String(list[0] || "").trim();
                const raw = typeof email?.to_addr === "string" ? email.to_addr : "";
                return raw.split(/[;,]/)[0]?.trim() || "";
              })()}
              defaultPriority={email.level === "P0" || email.level === "P1" || email.level === "P2" ? email.level : "P1"}
              emailIds={[email.id]}
              threadIds={email.thread_id ? [email.thread_id] : []}
              existingSituation={matchedSituation}
              submitting={trackSubmitting}
              onCancel={() => setTrackProgressOpen(false)}
              onSubmit={async (payload: TrackProgressPayload) => {
                setTrackSubmitting(true);
                try {
                  const outcome = await upsertWaitingSituation(
                    createWorkspaceApi(),
                    payload,
                    {
                      reason: "Tracked from outbound mail detail",
                      matchedSituation,
                    },
                  );
                  setTrackProgressOpen(false);
                  onTrackCreated?.();
                  showTriageMessage(
                    outcome.mode === "updated"
                      ? "已更新「今日 → 等待中」跟进状态"
                      : "已加入「今日 → 等待中」",
                    3500,
                  );
                } catch (err) {
                  showTriageMessage(err instanceof Error ? err.message : "跟踪创建失败", 5000);
                } finally {
                  setTrackSubmitting(false);
                }
              }}
            />
          </div>
        )}

        {embeddedInToday && todaySlot?.inlineDrawer}

        {isSpam && (
          <div className="mail-detail__spam-banner" role="alert">
            <div className="mail-detail__spam-banner-copy">
              <UiIcon name="shield-alert" size={16} />
              <div className="mail-detail__spam-banner-text">
                <span>
                  <strong>安全拦截：</strong>此邮件已被识别或标记为垃圾邮件。已自动禁用正文链接、附件预览与下载、回复转发及 Agent 操作。
                </span>
                {hasClassificationReason && (
                  <span className="mail-detail__spam-banner-reason">
                    拦截依据：{classificationReason}
                  </span>
                )}
              </div>
            </div>
            <button
              type="button"
              className="btn btn-xs btn-secondary mail-detail__spam-banner-action"
              disabled={triageLoading}
              onClick={() => handleTriage("open")}
              title="移出垃圾邮件并重新标为未处理"
            >
              <UiIcon name="reply" size={12} /> 移出垃圾以恢复
            </button>
          </div>
        )}

        {triageMessage && (
          <div role="status" className="mail-detail__status-toast">
            {triageMessage}
          </div>
        )}
        {!embeddedInToday && canCombineWithPendingWork && (
          <div role="status" className="mail-detail__linked-pending">
            <div className="mail-detail__linked-pending-info">
              <UiIcon name="clipboard" size={14} />
              <span>关联 <strong>{pendingActionsFromDetail}</strong> 项待办未完成</span>
              <span className="mail-detail__linked-pending-hint">
                （点击右上角「标记已处理」可一并结项）
              </span>
            </div>
            <button
              type="button"
              className="btn btn-sm btn-secondary mail-detail__linked-pending-btn"
              onClick={() => onOpenActions ? onOpenActions(id) : setActiveTab("actions")}
              title="切换至行动项面板查看待办详情"
            >
              查看待办
            </button>
          </div>
        )}
        {!embeddedInToday && showsSpamPendingNotice && (
          <div role="status" className="mail-detail__linked-pending">
            <div className="mail-detail__linked-pending-info">
              <UiIcon name="clipboard" size={14} />
              <span>还有 <strong>{visiblePendingCount}</strong> 项关联待办未完成</span>
            </div>
            <button
              type="button"
              className="btn btn-sm btn-secondary mail-detail__linked-pending-btn"
              onClick={() => onOpenActions ? onOpenActions(id) : setActiveTab("actions")}
            >
              查看并完成待办
            </button>
          </div>
        )}

        {/* Polished Compact Contact Header */}
        <ContactHeader
          fromName={email.from_name}
          fromAddr={email.from_addr}
          toListRaw={rawEmail.to_list}
          ccListRaw={rawEmail.cc_list}
          toAddrRaw={email.to_addr}
          dateStr={email.date}
        />

        {data.latest_daily_insight && (
          <div
            className={`mail-detail__daily-insight${dailyInsightExpanded ? "" : " mail-detail__daily-insight--collapsed"}`}
            role="note"
            aria-label="晨报研判"
          >
            <div className="mail-detail__daily-insight-head">
              <span className="mail-detail__daily-insight-badge">
                <UiIcon name="sparkles" size={12} />
                <span>晨报研判 · {data.latest_daily_insight.report_date}</span>
              </span>
              {!dailyInsightExpanded && (
                <span className="mail-detail__daily-insight-preview">
                  {data.latest_daily_insight.interpretation || (data.latest_daily_insight.risk ? `风险提示：${data.latest_daily_insight.risk}` : "点击展开查看摘要")}
                </span>
              )}
              <div className="mail-detail__daily-insight-actions">
                <button
                  type="button"
                  className="mail-detail__daily-insight-toggle"
                  aria-expanded={dailyInsightExpanded}
                  onClick={() => setDailyInsightExpanded((prev) => !prev)}
                >
                  {dailyInsightExpanded ? "收起" : "展开"}
                </button>
                {onOpenDailyReport && (
                  <button
                    type="button"
                    className="mail-detail__daily-insight-link"
                    onClick={() => onOpenDailyReport(data.latest_daily_insight!.run_id)}
                  >
                    {dailyInsightExpanded ? "查看完整晨报 →" : "完整晨报 →"}
                  </button>
                )}
              </div>
            </div>
            {dailyInsightExpanded && data.latest_daily_insight.interpretation && (
              <p className="mail-detail__daily-insight-text">{data.latest_daily_insight.interpretation}</p>
            )}
            {dailyInsightExpanded && data.latest_daily_insight.risk && (
              <p className="mail-detail__daily-insight-risk">
                <UiIcon name="alert-triangle" size={12} />
                <span>风险提示：{data.latest_daily_insight.risk}</span>
              </p>
            )}
          </div>
        )}
        </div>

      </div>

      {/* Tabs navigation with stable right tools layout (ISS-043) */}
      <div className={`mail-detail__body-tools${activeTab === "body" && !isLight ? " mail-detail__body-tools--dark" : ""}`}>
        <div className="mail-detail__tablist" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "body"}
            onClick={() => setActiveTab("body")}
            className={`mail-detail__tab ${activeTab === "body" ? "mail-detail__tab--active" : ""}`}
          >
            邮件正文
          </button>

          {(actions.length > 0 || activeTab === "actions") && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "actions"}
              onClick={() => setActiveTab("actions")}
              className={`mail-detail__tab ${activeTab === "actions" ? "mail-detail__tab--active" : ""}`}
            >
              行动项 ({actions.length})
            </button>
          )}

          {(attachments.length > 0 || activeTab === "attachments") && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "attachments"}
              onClick={() => setActiveTab("attachments")}
              className={`mail-detail__tab ${activeTab === "attachments" ? "mail-detail__tab--active" : ""}`}
            >
              附件 ({attachments.length})
            </button>
          )}

          {(!threadData || threadData.count > 1 || threadMails.length > 0 || activeTab === "thread") && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "thread"}
              onClick={() => setActiveTab("thread")}
              className={`mail-detail__tab ${activeTab === "thread" ? "mail-detail__tab--active" : ""}`}
            >
              {threadData || threadMails.length > 0
                ? `会话线程 (${threadData?.count ?? threadMails.length + 1})`
                : "会话线程"}
            </button>
          )}
        </div>

        {/* Stable Right Tools (pure white canvas by default; dark toggle moved into More menu) */}
        <div className={`mail-detail__tab-tools-wrapper ${activeTab !== "body" ? "mail-detail__tab-tools-hidden" : ""}`}>
          <button
            type="button"
            onClick={handleCopyBody}
            title={isSpam ? "安全隔离：仅复制纯文本正文" : "复制邮件正文"}
            className="btn btn-xs btn-ghost mail-detail__copy-btn"
          >
            {copied ? "✓ 已复制" : (isSpam ? "复制纯文本" : "复制正文")}
          </button>
        </div>
      </div>

      {/* Tab Content */}
      <div className={activeTab === "body" && Boolean(safeHtmlBody) ? "mail-detail__content mail-detail__content--iframe" : "mail-detail__content"}>
        {activeTab === "body" && (
          <div
            className={isLight ? "mail-detail__body-stage" : "mail-detail__body-stage mail-detail__body-stage--dark"}
          >
            {safeHtmlBody ? (
              <iframe
                ref={bodyIframeRef}
                className="mail-detail__iframe"
                title="email-html-body"
                srcDoc={iframeSrcDoc}
                sandbox={isSpam ? "allow-scripts" : "allow-popups allow-scripts"}
                style={{
                  background: isLight ? "var(--body-paper-bg)" : "var(--body-dark-bg)",
                  boxShadow: "none",
                  transition: "background 0.2s ease",
                }}
              />
            ) : (
              <pre
                style={{
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                  fontFamily: "var(--font-sans)",
                  fontSize: "var(--font-md)",
                  lineHeight: "var(--leading-loose)",
                  color: isLight ? "var(--body-paper-text)" : "var(--body-dark-text)",
                  background: isLight ? "var(--body-paper-bg)" : "var(--body-dark-bg)",
                  padding: isLight ? "var(--space-3) var(--mail-detail-padding-x)" : "var(--space-3) var(--space-4)",
                  borderRadius: isLight ? 0 : "var(--radius-md)",
                  border: isLight ? 0 : "1px solid var(--border-dark-surface)",
                  margin: 0,
                  flex: 1,
                  boxShadow: "none",
                  transition: "background 0.2s ease, color 0.2s ease, border-color 0.2s ease",
                }}
              >
                {renderHighlightedText(email.text_body || "(无正文内容)", highlightTokens)}
              </pre>
            )}
          </div>
        )}

        {activeTab === "actions" && (
          <div className="mail-detail__tab-panel">
            {isSpam && (
              <div
                role="alert"
                style={{
                  padding: "8px 12px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--status-danger-bg)",
                  border: "1px solid var(--status-danger-border)",
                  color: "var(--status-danger-fg)",
                  fontSize: "var(--font-sm)",
                  fontWeight: "var(--weight-semibold)",
                  marginBottom: 10,
                }}
              >
                <UiIcon name="ban" size={13} /> 安全拦截：此邮件为垃圾邮件，已禁用待办事项生成与关联操作。
              </div>
            )}
            {actions.length ? (
              actions.map((act) => (
                <div
                  key={act.id}
                  style={{
                    padding: 10,
                    borderRadius: "var(--radius-md)",
                    background: "var(--surface-subtle)",
                    border: "1px solid var(--border-card)",
                    marginBottom: 6,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: "var(--radius-full)",
                        background: act.status === "done" ? "var(--status-success-fg)" : "var(--status-danger-fg)",
                      }}
                    />
                    <span style={{ fontSize: "var(--font-base)", color: "var(--text-primary)", fontWeight: "var(--weight-semibold)" }}>
                      {act.task || act.description || "未设定任务项"}
                    </span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    {(act.due_date || act.deadline) && (
                      <span style={{ fontSize: "var(--font-xs)", color: "var(--text-muted)" }}>
                        截止: {act.due_date || act.deadline}
                      </span>
                    )}
                    <span style={{ fontSize: "var(--font-xs)", color: "var(--text-primary)", padding: "2px 8px", borderRadius: "var(--radius-xs)", background: "var(--color-slate-200)", fontWeight: "var(--weight-semibold)" }}>
                      {act.status === "pending" ? "待处理" : act.status === "done" ? "已完成" : act.status === "skipped" ? "已跳过" : act.status}
                    </span>
                  </div>
                </div>
              ))
            ) : (
              <p style={{ color: "var(--text-muted)", textAlign: "center", padding: 20, fontSize: "var(--font-base)" }}>该邮件没有行动项</p>
            )}
          </div>
        )}

        {activeTab === "attachments" && (
          <div className="mail-detail__tab-panel">
            {isSpam && (
              <div
                role="alert"
                style={{
                  padding: "8px 12px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--status-danger-bg)",
                  border: "1px solid var(--status-danger-border)",
                  color: "var(--status-danger-fg)",
                  fontSize: "var(--font-sm)",
                  fontWeight: "var(--weight-semibold)",
                  marginBottom: 10,
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                }}
              >
                <UiIcon name="ban" size={13} />
                <span>安全拦截：此邮件为垃圾邮件，已禁用所有附件的下载与预览。</span>
              </div>
            )}
            {attachments.length > 1 && (
              <div style={{ display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 8, marginBottom: 10 }}>
                {isSpam ? (
                  <button
                    type="button"
                    disabled
                    className="btn btn-sm"
                    style={{
                      padding: "5px 11px",
                      borderRadius: "var(--radius-sm)",
                      border: "1px solid var(--border-card)",
                      background: "var(--surface-subtle)",
                      color: "var(--text-disabled)",
                      fontSize: "var(--font-xs)",
                      fontWeight: "var(--weight-bold)",
                      cursor: "not-allowed",
                      opacity: 0.6,
                    }}
                    title="垃圾邮件已禁用附件打包下载"
                  >
                    打包下载已禁用
                  </button>
                ) : attachments.every((attachment) =>
                  (attachment.availability === "preview" || attachment.availability === "download")
                  && Boolean(attachment.download_url)
                ) ? (
                  <a
                    href={`/api/emails/${email.id}/attachments/archive`}
                    download
                    style={{ padding: "5px 11px", borderRadius: "var(--radius-sm)", border: "1px solid var(--action-primary-border)", background: "var(--action-primary-bg)", color: "var(--color-white)", fontSize: "var(--font-xs)", fontWeight: "var(--weight-bold)", textDecoration: "none" }}
                  >
                    打包下载全部
                  </a>
                ) : (
                  <span role="status" style={{ color: "var(--status-warning-fg)", fontSize: "var(--font-xs)", fontWeight: "var(--weight-semibold)" }}>
                    全部附件提取完成后才能打包下载
                  </span>
                )}
              </div>
            )}
            {attachments.length > 1 && (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  marginBottom: 10,
                  padding: "9px 10px",
                  border: "1px solid var(--color-indigo-200)",
                  borderLeft: "3px solid var(--color-indigo-700)",
                  borderRadius: "var(--radius-md)",
                  background: "var(--surface-thread-category)",
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ color: "var(--text-thread-category)", fontSize: "var(--font-sm)", fontWeight: "var(--weight-bold)" }}>全部附件定位信息</div>
                  <div style={{ marginTop: 2, color: "var(--text-muted)", fontSize: "var(--font-xs)" }}>复制当前邮件及全部附件的定位信息</div>
                </div>
                {isSpam ? (
                  <PromptUnavailable message="垃圾邮件已禁用附件定位提示词" />
                ) : allAttachmentsPrompt?.prompt ? (
                  <AgentPromptAction
                    prompt={allAttachmentsPrompt.prompt}
                    resetKey={email.id}
                    compact
                  
                    sourceKind="all_attachments"
                    meta={{ title: email.subject || undefined, emailId: email.id }}
                  />
                ) : (
                  <PromptUnavailable message={allAttachmentsPrompt?.error || "无法生成提示词：附件定位信息无效"} />
                )}
              </div>
            )}
            {attachments.length ? (
              attachments.map((att) => {
                const hasSummary = Boolean(att.content_summary?.trim());
                const canDirectPreview = att.availability === "preview" && Boolean(att.content_url);
                const canPreview = canDirectPreview || hasSummary;
                const canDownload = (
                  att.availability === "preview"
                  || att.availability === "download"
                  || att.availability === "not_extracted"
                  || att.availability === "missing"
                ) && Boolean(att.download_url);
                const showingPreview = !isSpam && previewAttId === att.id;
                const attachmentPrompt = !isSpam ? buildPromptSafely(() => buildAttachmentAgentPrompt(data, att)) : null;
                return (
                  <div
                    key={att.id}
                    style={{
                      padding: 12,
                      borderRadius: "var(--radius-md)",
                      background: "var(--surface-subtle)",
                      border: "1px solid var(--border-card)",
                      marginBottom: 8,
                      display: "flex",
                      flexDirection: "column",
                      gap: 6,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ fontWeight: "var(--weight-bold)", fontSize: "var(--font-base)", color: "var(--status-info-fg)", wordBreak: "break-all" }}>
                        <UiIcon name="file-text" size={13} /> {att.filename}
                      </span>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                        {Boolean(att.size) && (
                          <span style={{ fontSize: "var(--font-xs)", color: "var(--text-muted)" }}>
                            {((att.size || 0) / 1024).toFixed(1)} KB
                          </span>
                        )}
                      </div>
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      {canPreview && (
                        <button
                          type="button"
                          disabled={isSpam}
                          className="btn btn-sm"
                          onClick={isSpam ? undefined : () => setPreviewAttId(showingPreview ? null : att.id)}
                          style={{
                            padding: "4px 10px",
                            border: isSpam ? "1px solid var(--border-card)" : "1px solid var(--status-info-hover-border)",
                            background: isSpam ? "var(--surface-subtle)" : "var(--status-info-bg)",
                            color: isSpam ? "var(--text-disabled)" : "var(--status-info-fg)",
                            fontSize: "var(--font-xs)",
                            fontWeight: "var(--weight-bold)",
                            cursor: isSpam ? "not-allowed" : "pointer",
                            opacity: isSpam ? 0.6 : 1,
                          }}
                          title={isSpam ? "垃圾邮件已禁用附件预览" : (showingPreview ? "收起预览" : "预览")}
                        >
                          {isSpam ? "预览（已禁用）" : (showingPreview ? "收起预览" : "预览")}
                        </button>
                      )}
                      {canDownload && (
                        isSpam ? (
                          <button
                            type="button"
                            disabled
                            className="btn btn-sm"
                            style={{
                              padding: "4px 10px",
                              borderRadius: "var(--radius-sm)",
                              border: "1px solid var(--border-card)",
                              background: "var(--surface-subtle)",
                              color: "var(--text-disabled)",
                              fontSize: "var(--font-xs)",
                              fontWeight: "var(--weight-bold)",
                              cursor: "not-allowed",
                              opacity: 0.6,
                            }}
                            title="垃圾邮件已禁用附件下载"
                          >
                            下载（已禁用）
                          </button>
                        ) : (
                          <a
                            href={att.download_url}
                            download={att.filename}
                            style={{ padding: "4px 10px", borderRadius: "var(--radius-sm)", border: "1px solid var(--control-border)", background: "var(--surface-default)", color: "var(--text-primary)", fontSize: "var(--font-xs)", fontWeight: "var(--weight-bold)", textDecoration: "none" }}
                          >
                            下载
                          </a>
                        )
                      )}
                      {!canPreview && !canDownload && (
                        <span style={{ fontSize: "var(--font-xs)", color: "var(--text-disabled)" }}>
                          暂不支持页面预览，仅支持下载
                        </span>
                      )}
                      {att.availability === "not_extracted" && (
                        <span style={{ fontSize: "var(--font-xs)", color: "var(--status-warning-fg)" }}>
                          {isSpam ? "垃圾邮件已禁用附件提取与回源" : (canDownload ? "本地未缓存，点击下载将尝试回源" : "请使用 Agent 或 zy-mail extract")}
                        </span>
                      )}
                      {att.availability === "missing" && (
                        <span style={{ fontSize: "var(--font-xs)", color: "var(--status-danger-fg)" }}>
                          {isSpam ? "垃圾邮件已禁用附件提取与回源" : (canDownload ? "本地文件丢失，点击下载将尝试回源" : "本地文件丢失，请重新提取")}
                        </span>
                      )}
                      <div style={{ marginLeft: "auto" }}>
                        {isSpam ? (
                          <PromptUnavailable message="垃圾邮件已禁用附件定位提示词" />
                        ) : attachmentPrompt?.prompt ? (
                          <AgentPromptAction
                            prompt={attachmentPrompt.prompt}
                            resetKey={`${email.id}:${att.id}`}
                            compact
                          
                            sourceKind="attachment"
                            meta={{ title: att.filename || email.subject || undefined, emailId: email.id, attachmentId: att.id }}
                          />
                        ) : (
                          <PromptUnavailable message={attachmentPrompt?.error} />
                        )}
                      </div>
                    </div>

                    {!isSpam && showingPreview && att.content_url && att.preview_kind === "image" && (
                      <img src={att.content_url} alt={att.filename} style={{ maxWidth: "100%", maxHeight: 420, objectFit: "contain", borderRadius: "var(--radius-sm)", border: "1px solid var(--border-card)" }} />
                    )}
                    {!isSpam && showingPreview && att.content_url && att.preview_kind === "text" && (
                      <iframe title={`预览 ${att.filename}`} src={att.content_url} sandbox="" style={{ width: "100%", height: 360, border: "1px solid var(--border-card)", borderRadius: "var(--radius-sm)", background: "var(--surface-default)" }} />
                    )}
                    {!isSpam && showingPreview && !canDirectPreview && hasSummary && (
                      <div
                        data-attachment-summary-preview
                        style={{
                          marginTop: 4,
                          padding: 10,
                          borderRadius: "var(--radius-sm)",
                          background: "var(--surface-default)",
                          border: "1px solid var(--border-card)",
                          boxShadow: "var(--shadow-control-inset)",
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
                          <span style={{ fontSize: "var(--font-xs)", fontWeight: "var(--weight-bold)", color: "var(--text-muted)" }}>
                            <UiIcon name="file-text" size={12} /> 本地解析文本预览
                          </span>
                          <span style={{ fontSize: "var(--font-xs)", color: "var(--text-disabled)" }}>
                            点击“下载”可获取原文件
                          </span>
                        </div>
                        <pre style={{
                          margin: 0,
                          maxHeight: 280,
                          overflowY: "auto",
                          whiteSpace: "pre-wrap",
                          wordBreak: "break-word",
                          fontSize: "var(--font-sm)",
                          lineHeight: "var(--leading-normal)",
                          color: "var(--text-primary)",
                          fontFamily: "inherit",
                        }}>
                          {att.content_summary}
                        </pre>
                      </div>
                    )}

                    {!showingPreview && canDirectPreview && att.content_summary && (
                      <div style={{ fontSize: "var(--font-xs)", color: "var(--text-secondary)", background: "var(--surface-default)", padding: 8, borderRadius: "var(--radius-sm)", border: "1px solid var(--border-card)" }}>
                        {att.content_summary}
                      </div>
                    )}
                  </div>
                );
              })
            ) : (
              <p style={{ color: "var(--text-muted)", textAlign: "center", padding: 20, fontSize: "var(--font-base)" }}>该邮件没有解析出的附件</p>
            )}
          </div>
        )}

        {activeTab === "thread" && (
          <div className="mail-detail-thread-tab mail-detail__tab-panel">
            {threadLoading && (
              <div className="thread-tab-state thread-tab-state--loading" role="status">
                <p style={{ margin: 0, color: "var(--text-muted)", fontSize: "var(--font-base)" }}>正在加载会话线程…</p>
              </div>
            )}

            {threadError && (
              <div className="thread-tab-state thread-tab-state--error" role="alert">
                <p className="thread-tab-error-message">{threadError}</p>
                <button
                  type="button"
                  className="thread-tab-retry-btn"
                  onClick={() => setThreadRetryVersion((value) => value + 1)}
                >
                  重新加载线程
                </button>
              </div>
            )}

            {!threadLoading && !threadError && threadData && (
              <>
                <div className="thread-tab-hero">
                  <div className="thread-tab-hero__main">
                    <div className="thread-tab-hero__eyebrow">
                      <span><UiIcon name="message-square" size={13} /> 会话往来卷宗</span>
                      <span className="thread-tab-hero__badge">
                        {threadData.summary.participant_count} 位参与人 · {threadData.count} 封邮件
                      </span>
                    </div>
                    <h3 className="thread-tab-hero__title">
                      {threadData.summary.subject || email.subject || "(无主题)"}
                    </h3>
                    <div className="thread-tab-hero__meta">
                      <span className="thread-tab-hero__meta-item">
                        <UiIcon name="users" size={12} /> 参与人：
                        {threadData.summary.participants
                          ? threadData.summary.participants.map((p) => p.name || p.email).join("、")
                          : "暂无记录"}
                      </span>
                      {threadData.summary.first_date && (
                        <span className="thread-tab-hero__meta-item">
                          <UiIcon name="calendar" size={12} /> 往来区间：{formatThreadDate(threadData.summary.first_date)} 至 {formatThreadDate(threadData.summary.latest_date)}
                        </span>
                      )}
                      <span className="thread-tab-hero__meta-item">
                        <UiIcon name="paperclip" size={12} /> 附件 {threadData.summary.attachment_count || 0} · <UiIcon name="check-square" size={12} /> 待办 {threadData.summary.pending_action_count || 0}
                      </span>
                    </div>
                  </div>
                  <div className="thread-tab-hero__action">
                    {isSpam ? (
                      <PromptUnavailable message="垃圾邮件已禁用会话提示词" />
                    ) : threadPrompt?.prompt ? (
                      <AgentPromptAction
                        prompt={threadPrompt.prompt}
                        resetKey={email.id}
                        compact
                      
                        sourceKind="thread"
                        meta={{ title: threadData.summary.subject || email.subject || undefined, emailId: email.id, threadId: threadData.thread_id || undefined }}
                      />
                    ) : (
                      <PromptUnavailable message={threadPrompt?.error || "无法生成提示词：会话定位信息无效"} />
                    )}
                  </div>
                </div>

                {threadData.count === 1 && (
                  <div className="thread-tab-singleton-banner">
                    <span>单封邮件，无其他往来</span>
                  </div>
                )}

                <div className="thread-tab-timeline-wrapper">
                  <ThreadTimeline
                    data={threadData}
                    focusId={id}
                    onOpenMail={(mailId, tab) => onSelectMailById?.(mailId, tab)}
                    onOpenHumanCompose={onOpenHumanCompose}
                    loadMailDetail={fetchMailDetail}
                    initialMailDetail={data}
                    markRead={(ids, isRead, signal) => persistLocalReadState(ids, isRead, signal)}
                    onReadChange={onReadChange}
                  />
                </div>
              </>
            )}

            {!threadLoading && !threadError && !threadData && (
              <div className="thread-tab-state thread-tab-state--empty">
                <p style={{ margin: 0, color: "var(--text-muted)", fontSize: "var(--font-base)" }}>选择“会话线程”后加载完整往来</p>
              </div>
            )}
          </div>
        )}
      </div>
    </MailDetailShell>
  );
}
