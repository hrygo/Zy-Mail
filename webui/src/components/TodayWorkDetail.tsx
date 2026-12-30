import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { FocusCard, FocusEmailSummary } from "../types";
import { TodaySnoozeMenu } from "./TodaySnoozeMenu";
import {
  computeDateMorningIso,
  focusReasonLabels,
  formatFocusDate,
  formatRelativeDeadline,
  getCstTodayDateStr,
  primaryFocusReason,
} from "./today-presentation";
import type { HumanComposeLaunch } from "./ComposeMailView";
import type { MailDetailTodaySlot } from "./MailDetail";
import { TrackProgressForm, type TrackProgressPayload } from "./TrackProgressForm";
import { UiIcon } from "./ui/SvgIcon";
import { formatPriorityLabel } from "../utils/priority-labels";

export interface TodayWorkDetailProps {
  card: FocusCard | null;
  busy?: boolean;
  queuePosition?: { index: number; total: number } | null;
  onSelectPrev?: () => void;
  onSelectNext?: () => void;
  onClose?: () => void;
  onReviewSituation?: (
    id: string,
    version: number,
    inbound: number,
  ) => Promise<void> | void;
  onCompleteSituation?: (id: string, version: number) => Promise<void> | void;
  onUpdateSituation?: (
    id: string,
    version: number,
    change: {
      status?: "active" | "waiting" | "snoozed" | "completed" | "ignored";
      waiting_on?: string | null;
      next_follow_up_at?: string | null;
      deadline_at?: string | null;
    },
  ) => Promise<void> | void;
  onCompleteAction?: (id: number, version: number) => Promise<void> | void;
  onPlanAction?: (
    id: number,
    version: number,
    date?: string,
  ) => Promise<void> | void;
  onUnplanAction?: (id: number, version: number) => Promise<void> | void;
  onSnoozeAction?: (
    id: number,
    version: number,
    until?: string,
  ) => Promise<void> | void;
  onSkipAction?: (id: number, version: number) => Promise<void> | void;
  onEditAction?: (
    id: number,
    version: number,
    change: { description?: string; deadline?: string | null; priority?: "high" | "normal" | "low" },
  ) => Promise<void> | void;
  onCreateAction?: (
    emailId: number,
    input: { description: string; deadline?: string | null; priority?: "high" | "normal" },
  ) => Promise<void> | void;
  onAttachAction?: (
    id: number,
    version: number,
    situation: string,
  ) => Promise<void> | void;
  onDetachAction?: (id: number, version: number) => Promise<void> | void;
  onReopenAction?: (id: number, version: number) => Promise<void> | void;
  onSelectMailById?: (id: number) => void;
  onSelectThread?: (id: number) => void;
  onOpenHumanCompose?: (launch: HumanComposeLaunch) => void;
  onTriageMail?: (
    id: number,
    state: "handled" | "snoozed",
    days?: number,
    selectedActions?: { id: number; version: number }[],
    untilIso?: string,
  ) => Promise<void> | void;
  onHandleMailWithActions?: (id: number) => Promise<void> | void;
  onTrackProgress?: (payload: TrackProgressPayload) => Promise<void> | void;
  renderInlineMail?: (emailId: number, slot?: MailDetailTodaySlot) => ReactNode;
  availableSituations?: Array<{ situation_id: string; title: string }>;
}

const statusLabels: Record<string, string> = {
  active: "进行中",
  waiting: "等待中",
  snoozed: "已暂缓",
  completed: "已完成",
  ignored: "已忽略",
};

interface PendingActionSummary {
  id?: number;
  description?: string;
}

function parsePendingActions(
  details: unknown,
  fallbackActions: FocusCard["actions"],
): PendingActionSummary[] {
  const d = details as
    | { pending_actions?: PendingActionSummary[]; pending_action_ids?: number[] }
    | undefined;
  if (d?.pending_actions && Array.isArray(d.pending_actions) && d.pending_actions.length > 0) {
    return d.pending_actions.map((a) => ({ id: a.id, description: a.description }));
  }
  if (d?.pending_action_ids && Array.isArray(d.pending_action_ids) && d.pending_action_ids.length > 0) {
    return d.pending_action_ids.map((id) => {
      const match = fallbackActions.find((a) => a.id === id);
      return { id, description: match?.description || `待办 #${id}` };
    });
  }
  const pendingInCard = fallbackActions.filter((a) => a.status === "pending");
  if (pendingInCard.length > 0) {
    return pendingInCard.map((a) => ({ id: a.id, description: a.description }));
  }
  return [];
}

function localizeSituationError(
  err: unknown,
  fallbackActions: FocusCard["actions"],
): { message: string; pendingActions?: PendingActionSummary[] } {
  const code = (err as { code?: string })?.code;
  const rawMsg =
    err instanceof Error ? err.message : (err as { message?: string })?.message || "";
  const details = (err as { details?: unknown })?.details;

  if (
    code === "SITUATION_HAS_PENDING_ACTIONS" ||
    rawMsg.includes("Cannot complete situation with pending action items") ||
    rawMsg.includes("未完成的待办事项")
  ) {
    const pending = parsePendingActions(details, fallbackActions);
    return {
      message: "无法结束跟踪：当前事项下仍有未完成的待办事项。请先处理或移除待办后，再结束跟踪。",
      pendingActions: pending,
    };
  }

  if (code === "VERSION_CONFLICT" || rawMsg.includes("VERSION_CONFLICT")) {
    return { message: "事项状态已被其他会话更新，请刷新后重试。" };
  }

  if (code === "SITUATION_NOT_FOUND") {
    return { message: "未找到对应事项，该事项可能已被移除。" };
  }

  return { message: rawMsg || "操作失败，请重试" };
}

const sectionEyebrowLabels: Record<FocusCard["section"], string> = {
  today: "今天要做",
  upcoming: "近期临期",
  review: "新进展",
  waiting: "等待中",
  tracking: "持续跟踪",
};

export function TodayWorkDetail({
  card,
  busy = false,
  queuePosition = null,
  onSelectPrev,
  onSelectNext,
  onClose,
  onReviewSituation,
  onCompleteSituation,
  onUpdateSituation,
  onCompleteAction,
  onPlanAction,
  onUnplanAction,
  onSnoozeAction,
  onSkipAction,
  onEditAction,
  onCreateAction,
  onAttachAction,
  onDetachAction,
  onReopenAction,
  onSelectMailById,
  onSelectThread,
  onOpenHumanCompose,
  onTriageMail,
  onHandleMailWithActions,
  onTrackProgress,
  renderInlineMail,
  availableSituations = [],
}: TodayWorkDetailProps) {
  const [error, setError] = useState<string | null>(null);
  const [blockingActions, setBlockingActions] = useState<PendingActionSummary[] | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [targets, setTargets] = useState<Record<number, string>>({});
  const [sourcePickerOpen, setSourcePickerOpen] = useState(false);
  const [confirmSkipId, setConfirmSkipId] = useState<number | null>(null);
  const [editingDeadlineId, setEditingDeadlineId] = useState<number | null>(null);
  const [deadlineDraft, setDeadlineDraft] = useState("");
  const [createActionOpen, setCreateActionOpen] = useState(false);
  const [trackProgressOpen, setTrackProgressOpen] = useState(false);
  const [newActionDesc, setNewActionDesc] = useState("");
  const [newActionDeadline, setNewActionDeadline] = useState("");
  const [newActionPriority, setNewActionPriority] = useState<"high" | "normal">("normal");
  const [editingSituation, setEditingSituation] = useState(false);
  const [waitingOnDraft, setWaitingOnDraft] = useState("");
  const [followUpDateDraft, setFollowUpDateDraft] = useState("");
  const sourcePickerRef = useRef<HTMLDetailsElement>(null);
  const waitingOnInputRef = useRef<HTMLInputElement>(null);
  const sourcePickerId = useId();

  useEffect(() => {
    if (!editingSituation) return undefined;
    const raf = window.requestAnimationFrame(() => {
      const input = waitingOnInputRef.current;
      if (!input) return;
      input.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
      input.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [editingSituation]);

  useEffect(() => {
    setSourcePickerOpen(false);
    setConfirmSkipId(null);
    setEditingDeadlineId(null);
    setCreateActionOpen(false);
    setTrackProgressOpen(false);
    setEditingSituation(false);
    setNewActionDesc(card?.mail?.subject || card?.title || "");
    setNewActionDeadline(getCstTodayDateStr());
    setNewActionPriority("normal");
    setWaitingOnDraft(card?.situation?.waiting_on || "");
    setFollowUpDateDraft(
      card?.situation?.next_follow_up_at
        ? card.situation.next_follow_up_at.slice(0, 10)
        : "",
    );
  }, [card?.key, card?.mail?.subject, card?.situation?.next_follow_up_at, card?.situation?.waiting_on, card?.title]);

  useEffect(() => {
    const handleDocumentClick = (e: MouseEvent) => {
      const openDropdowns = document.querySelectorAll<HTMLDetailsElement>(
        ".today-more-dropdown[open]",
      );
      openDropdowns.forEach((d) => {
        if (!d.contains(e.target as Node)) {
          d.removeAttribute("open");
        }
      });
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const openDropdowns = Array.from(
        document.querySelectorAll<HTMLDetailsElement>(".today-more-dropdown[open]"),
      );
      if (openDropdowns.length === 0) return;
      e.preventDefault();
      const last = openDropdowns[openDropdowns.length - 1];
      openDropdowns.forEach((d) => d.removeAttribute("open"));
      last?.querySelector<HTMLElement>("summary")?.focus();
    };
    document.addEventListener("click", handleDocumentClick);
    window.addEventListener("keydown", handleEscape, true);
    return () => {
      document.removeEventListener("click", handleDocumentClick);
      window.removeEventListener("keydown", handleEscape, true);
    };
  }, []);

  if (!card) return null;

  const situation = card.situation;
  const mail = card.mail;
  const cstToday = getCstTodayDateStr();
  const mailPendingActions = mail
    ? card.actions.filter(
        (a) => a.status === "pending" && (!a.email_id || !mail.id || a.email_id === mail.id),
      )
    : [];
  const hasMailPendingActions = Boolean(
    mail &&
      ((typeof mail.pending_action_count === "number" && mail.pending_action_count > 0) ||
        mailPendingActions.length > 0),
  );
  const hasNewInbound = Boolean(
    situation && situation.latest_inbound_id > situation.reviewed_inbound_id,
  );

  const run = async (fn: () => Promise<void> | void) => {
    if (submitting || busy) return;
    setSubmitting(true);
    setError(null);
    setBlockingActions(null);
    try {
      await fn();
    } catch (e) {
      const localized = localizeSituationError(e, card.actions);
      setError(localized.message);
      if (localized.pendingActions && localized.pendingActions.length > 0) {
        setBlockingActions(localized.pendingActions);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const disabled = submitting || busy;
  const openHumanReply = (emailId: number) => {
    if (disabled) return;
    if (onOpenHumanCompose) onOpenHumanCompose({ mode: "reply", sourceEmailId: emailId, replyScope: "sender" });
    else onSelectMailById?.(emailId);
  };
  const chooseSource = () => {
    setSourcePickerOpen(true);
    requestAnimationFrame(() => sourcePickerRef.current?.querySelector<HTMLButtonElement>("button")?.focus());
  };
  const closeDropdown = (e: React.MouseEvent) => {
    const details = e.currentTarget.closest("details");
    if (details) details.removeAttribute("open");
  };

  const summaryMap = new Map<number, FocusEmailSummary>(
    (card.email_summaries || []).map((s) => [s.id, s]),
  );

  const convertEmailId = mail?.id || card.email_ids[0] || null;
  const isInlineDirectMail = Boolean(
    mail && !situation && card.actions.length === 0 && renderInlineMail,
  );
  const inlineMailElement = mail && renderInlineMail && !isInlineDirectMail
    ? renderInlineMail(mail.id)
    : null;

  const renderCreateActionForm = () => {
    if (!createActionOpen || !onCreateAction || !convertEmailId) return null;
    return (
      <form
        className="today-inline-create-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!newActionDesc.trim()) return;
          void run(async () => {
            await onCreateAction(convertEmailId, {
              description: newActionDesc.trim(),
              deadline: newActionDeadline.trim() || null,
              priority: newActionPriority,
            });
            setCreateActionOpen(false);
          });
        }}
      >
        <div className="today-inline-create-form__row">
          <label htmlFor="today-new-action-desc">待办内容</label>
          <input
            id="today-new-action-desc"
            type="text"
            value={newActionDesc}
            onChange={(e) => setNewActionDesc(e.target.value)}
            placeholder="明确要完成的动作…"
            required
          />
        </div>
        <div className="today-inline-create-form__grid">
          <div>
            <label htmlFor="today-new-action-deadline">截止日期</label>
            <input
              id="today-new-action-deadline"
              type="date"
              value={newActionDeadline}
              onChange={(e) => setNewActionDeadline(e.target.value)}
            />
          </div>
          <div>
            <label htmlFor="today-new-action-priority">优先级</label>
            <select
              id="today-new-action-priority"
              value={newActionPriority}
              onChange={(e) => setNewActionPriority(e.target.value as "high" | "normal")}
            >
              <option value="normal">普通</option>
              <option value="high">高优</option>
            </select>
          </div>
        </div>
        <div className="today-actions">
          <button type="submit" className="btn btn-primary btn-sm" disabled={disabled || !newActionDesc.trim()}>
            保存待办
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setCreateActionOpen(false)}>
            取消
          </button>
        </div>
      </form>
    );
  };

  if (isInlineDirectMail && mail) {
    const inlineDrawer =
      error || warning || createActionOpen || trackProgressOpen ? (
        <>
          {error && (
            <div className="today-inline-error" role="alert">
              <div className="today-inline-error-header">
                <UiIcon name="alert-triangle" size={14} />
                <span>{error}</span>
              </div>
            </div>
          )}

          {warning && (
            <p className="today-notice" role="status">
              {warning}
            </p>
          )}

          {createActionOpen && (
            <div className="today-inline-context-drawer">
              {renderCreateActionForm()}
            </div>
          )}

          {trackProgressOpen && onTrackProgress && (
            <div className="today-inline-context-drawer">
              <TrackProgressForm
                defaultTitle={mail.subject || card.title}
                defaultWaitingOn={mail.from_name || mail.from_addr || ""}
                defaultPriority={mail.level === "P0" || mail.level === "P1" || mail.level === "P2" ? mail.level : "P1"}
                emailIds={[mail.id]}
                threadIds={mail.thread_id ? [mail.thread_id] : card.thread_ids}
                submitting={disabled}
                onCancel={() => setTrackProgressOpen(false)}
                onSubmit={async (payload) => {
                  await run(async () => {
                    await onTrackProgress(payload);
                    setTrackProgressOpen(false);
                  });
                }}
              />
            </div>
          )}
        </>
      ) : null;

    const showQueueNav = Boolean(
      queuePosition &&
      queuePosition.total > 1 &&
      queuePosition.index >= 0 &&
      queuePosition.index < queuePosition.total,
    );
    const queueNavControls = showQueueNav && queuePosition ? (
      <div className="today-detail-queue-nav" role="group" aria-label="队列导航">
        <span
          className="today-detail-queue-pos"
          aria-live="polite"
          aria-label={`第 ${queuePosition.index + 1} 条，共 ${queuePosition.total} 条`}
        >
          {queuePosition.index + 1} / {queuePosition.total}
        </span>
        <button
          type="button"
          className="btn btn-icon btn-ghost today-detail-nav-btn"
          disabled={!onSelectPrev || queuePosition.index <= 0}
          onClick={onSelectPrev}
          aria-label="上一条工作"
          title="上一条工作 (K)"
        >
          <UiIcon name="chevron-down" size={14} style={{ transform: "rotate(180deg)" }} />
        </button>
        <button
          type="button"
          className="btn btn-icon btn-ghost today-detail-nav-btn"
          disabled={!onSelectNext || queuePosition.index >= queuePosition.total - 1}
          onClick={onSelectNext}
          aria-label="下一条工作"
          title="下一条工作 (J)"
        >
          <UiIcon name="chevron-down" size={14} />
        </button>
      </div>
    ) : null;

    const todaySlot: MailDetailTodaySlot = {
      headerClose: (onClose || queueNavControls) ? (
        <div className="today-detail-header-controls">
          {queueNavControls}
          {onClose && (
        <button
          type="button"
          className="btn btn-icon btn-ghost today-detail-close-btn"
          onClick={onClose}
          aria-label="关闭工作详情"
          title="关闭工作详情 (Esc)"
        >
          <span className="today-detail-back-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" width="14" height="14">
              <path d="M19 12H5M12 19l-7-7 7-7" />
            </svg>
          </span>
          <span className="today-detail-close-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" width="14" height="14">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </span>
          <span className="sr-only">关闭</span>
        </button>
          )}
        </div>
      ) : undefined,
      primaryActions: onTriageMail ? (
        <>
          <button
            type="button"
            className="btn btn-sm btn-secondary today-btn-done"
            disabled={disabled}
            title={hasMailPendingActions ? "仅标记邮件已处理，保留关联待办" : "标记邮件已处理"}
            onClick={() => void run(() => onTriageMail(mail.id, "handled"))}
          >
            <span className="today-check-mark" aria-hidden="true">✓</span> 已处理
          </button>
          <TodaySnoozeMenu
            label="推迟"
            disabled={disabled}
            onSelectSnooze={(untilIso) =>
              run(() => onTriageMail(mail.id, "snoozed", 1, undefined, untilIso))
            }
          />
        </>
      ) : undefined,
      overflowItems:
        (onCreateAction && convertEmailId) || (onTrackProgress && mail) || (onHandleMailWithActions && hasMailPendingActions) ? (
          <>
            {onCreateAction && convertEmailId && (
              <button
                type="button"
                role="menuitem"
                className="mail-detail__overflow-item"
                disabled={disabled}
                onClick={() => {
                  setTrackProgressOpen(false);
                  setCreateActionOpen((prev) => !prev);
                }}
              >
                + 转为待办
              </button>
            )}
            {onTrackProgress && (
              <button
                type="button"
                role="menuitem"
                className="mail-detail__overflow-item"
                disabled={disabled}
                onClick={() => {
                  setCreateActionOpen(false);
                  setTrackProgressOpen((prev) => !prev);
                }}
              >
                + 跟踪进展（等回复）
              </button>
            )}
            {onHandleMailWithActions && hasMailPendingActions && (
              <button
                type="button"
                role="menuitem"
                className="mail-detail__overflow-item"
                disabled={disabled}
                onClick={() => void run(() => onHandleMailWithActions(mail.id))}
              >
                处理并完成待办…
              </button>
            )}
          </>
        ) : undefined,
      inlineDrawer,
    };

    return (
      <section className="today-work-detail today-work-detail--inline-mail" aria-label="工作详情">
        <div className="today-inline-mail-reader today-inline-mail-reader--flush">
          {renderInlineMail!(mail.id, todaySlot)}
        </div>
      </section>
    );
  }

  return (
    <section className="today-work-detail" aria-label="工作详情">
      <header className="today-detail-heading">
        <div className="today-detail-eyebrow-row">
          <span className="today-eyebrow">
            {sectionEyebrowLabels[card.section]}
          </span>
          {queuePosition &&
            queuePosition.total > 1 &&
            queuePosition.index >= 0 &&
            queuePosition.index < queuePosition.total && (
            <span
              className="today-detail-queue-pos"
              aria-live="polite"
              aria-label={`第 ${queuePosition.index + 1} 条，共 ${queuePosition.total} 条`}
            >
              {queuePosition.index + 1} / {queuePosition.total}
            </span>
          )}
        </div>
        <div className="today-detail-header-controls">
          {queuePosition &&
            queuePosition.total > 1 &&
            queuePosition.index >= 0 &&
            queuePosition.index < queuePosition.total && (
            <div className="today-detail-queue-nav" role="group" aria-label="队列导航">
              <button
                type="button"
                className="btn btn-icon btn-ghost today-detail-nav-btn"
                disabled={!onSelectPrev || queuePosition.index <= 0}
                onClick={onSelectPrev}
                aria-label="上一条工作"
                title="上一条工作 (K)"
              >
                <UiIcon name="chevron-down" size={14} style={{ transform: "rotate(180deg)" }} />
              </button>
              <button
                type="button"
                className="btn btn-icon btn-ghost today-detail-nav-btn"
                disabled={!onSelectNext || queuePosition.index >= queuePosition.total - 1}
                onClick={onSelectNext}
                aria-label="下一条工作"
                title="下一条工作 (J)"
              >
                <UiIcon name="chevron-down" size={14} />
              </button>
            </div>
          )}
          {onClose && (
            <button
              type="button"
              className="btn btn-sm btn-ghost today-detail-close-btn"
              onClick={onClose}
              aria-label="关闭工作详情"
              title="关闭工作详情 (Esc)"
            >
              <span className="today-detail-back-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" width="14" height="14">
                  <path d="M19 12H5M12 19l-7-7 7-7" />
                </svg>
              </span>
              <span className="today-detail-close-label">关闭</span>
            </button>
          )}
        </div>
      </header>
      <div className="today-work-detail__body">
      <h2 className="today-detail-title">{card.title}</h2>
      <p className="today-detail-reason">
        {focusReasonLabels[primaryFocusReason(card)]}
        {situation?.waiting_on && ` · 等待：${situation.waiting_on}`}
        {mail?.reply_status === "replied" && " · 线程已回复"}
      </p>

      {error && (
        <div className="today-inline-error" role="alert">
          <div className="today-inline-error-header">
            <UiIcon name="alert-triangle" size={14} />
            <span>{error}</span>
          </div>
          {blockingActions && blockingActions.length > 0 && (
            <ul className="today-blocking-action-list" aria-label="未完成待办清单">
              {blockingActions.map((item, idx) => (
                <li key={item.id ?? idx}>
                  <span>• {item.description || `待办 #${item.id}`}</span>
                  {item.id && <span className="today-muted">（#{item.id}）</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {warning && (
        <p className="today-notice" role="status">
          {warning}
        </p>
      )}

      {hasNewInbound && situation && (
        <section className="today-detail-section today-inbound-alert">
          <h3>最新进展</h3>
          <p>关联会话收到新邮件，请查看原文确认变化。</p>
          <div className="today-actions">
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => onSelectMailById?.(situation.latest_inbound_id)}
            >
              查看最新邮件
            </button>
            {onReviewSituation && (
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                disabled={disabled}
                onClick={() =>
                  void run(() =>
                    onReviewSituation(
                      situation.situation_id,
                      situation.version,
                      situation.latest_inbound_id,
                    ),
                  )
                }
              >
                我已了解
              </button>
            )}
          </div>
        </section>
      )}

      {mail && (
        <section className="today-detail-section today-mail-detail-section">
          <div className="today-mail-meta-header">
            <h3>邮件处置</h3>
            <p className="today-mail-meta-author">
              <span className="today-mail-from">{mail.from_name || mail.from_addr}</span>
              <span className="today-mail-separator">·</span>
              <span className="today-mail-date">{formatFocusDate(mail.date)}</span>
            </p>
          </div>
          {!inlineMailElement && mail.snippet && (
            <blockquote className="today-excerpt">
              <span className="today-excerpt-label">原文摘录</span>
              <p>{mail.snippet}</p>
            </blockquote>
          )}
          <div className="today-actions today-mail-actions">
            <button
              type="button"
              className="btn btn-sm btn-primary today-btn-reply"
              disabled={disabled || (!onOpenHumanCompose && !onSelectMailById)}
              onClick={() => openHumanReply(mail.id)}
            >
              回复邮件
            </button>
            {onTriageMail && (
              <>
                <button
                  type="button"
                  className="btn btn-sm btn-secondary today-btn-done"
                  disabled={disabled}
                  title={hasMailPendingActions ? "仅标记邮件已处理，保留关联待办" : "标记邮件已处理"}
                  onClick={() =>
                    void run(() => onTriageMail(mail.id, "handled"))
                  }
                >
                  标记已处理
                </button>
                <TodaySnoozeMenu
                  label="推迟"
                  disabled={disabled}
                  onSelectSnooze={(untilIso) =>
                    run(() => onTriageMail(mail.id, "snoozed", 1, undefined, untilIso))
                  }
                />
              </>
            )}
            {((onTriageMail && onHandleMailWithActions && hasMailPendingActions) ||
              (onCreateAction && convertEmailId) ||
              (onSelectThread && mail.thread_id) ||
              (!inlineMailElement && onSelectMailById)) && (
              <details key={`${card.key}:mail-more`} className="today-more today-more-dropdown">
                <summary
                  className="btn btn-sm btn-secondary today-more-summary"
                  aria-label="更多邮件操作"
                  title="更多邮件操作"
                >
                  <UiIcon name="more-horizontal" size={15} />
                </summary>
                <div className="today-more-content today-more-menu">
                  {onTriageMail && onHandleMailWithActions && hasMailPendingActions && (
                    <button
                      type="button"
                      className="today-text-button today-dropdown-item today-btn-handle-with-actions"
                      disabled={disabled}
                      title="处理邮件并核对关联待办是否一并完成"
                      onClick={(e) => {
                        closeDropdown(e);
                        void run(() => onHandleMailWithActions(mail.id));
                      }}
                    >
                      处理并完成待办…
                    </button>
                  )}
                  {onCreateAction && convertEmailId && (
                    <button
                      type="button"
                      className="today-text-button today-dropdown-item"
                      disabled={disabled}
                      onClick={(e) => {
                        closeDropdown(e);
                        setCreateActionOpen((prev) => !prev);
                      }}
                    >
                      + 转为待办
                    </button>
                  )}
                  {onSelectThread && mail.thread_id && (
                    <button
                      type="button"
                      className="today-text-button today-dropdown-item"
                      onClick={(e) => {
                        closeDropdown(e);
                        onSelectThread(mail.id);
                      }}
                    >
                      查看会话
                    </button>
                  )}
                  {!inlineMailElement && onSelectMailById && (
                    <button
                      type="button"
                      className="today-text-button today-dropdown-item today-btn-read-full"
                      onClick={(e) => {
                        closeDropdown(e);
                        onSelectMailById(mail.id);
                      }}
                    >
                      阅读完整邮件
                    </button>
                  )}
                </div>
              </details>
            )}
          </div>

          {renderCreateActionForm()}

          {inlineMailElement && (
            <div className="today-inline-mail-reader">
              {inlineMailElement}
            </div>
          )}
        </section>
      )}

      {card.actions.length === 0 && situation && situation.status !== "completed" && (() => {
        const isWaitingSituation =
          card.section === "waiting" ||
          situation.status === "waiting" ||
          Boolean(situation.waiting_on);
        const canNudgeWaiting =
          isWaitingSituation &&
          card.email_ids.length > 0 &&
          Boolean(onOpenHumanCompose || onSelectMailById);
        const isTrackingSituation = card.section === "tracking" && !isWaitingSituation;
        return (
          <section className="today-detail-section">
            <h3>下一步</h3>
            <div className="today-action">
              <p className="today-action-title">
                <span>
                  {isWaitingSituation
                    ? `正在等待 ${situation.waiting_on || "对方"} 反馈${situation.next_follow_up_at ? `（跟进日：${formatFocusDate(situation.next_follow_up_at)}）` : ""}；需要推进时可直接催办或更新跟进计划。`
                    : "当前暂无待完成的待办事项；若该事项已办结，可直接结束跟踪。"}
                </span>
              </p>
              <div className="today-actions today-action-item-actions">
                {canNudgeWaiting && (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={disabled}
                    onClick={() =>
                      card.email_ids.length > 1
                        ? chooseSource()
                        : openHumanReply(card.email_ids[0])
                    }
                  >
                    {card.email_ids.length > 1 ? "选择邮件催办" : "起草催办邮件"}
                  </button>
                )}
                {isTrackingSituation && onUpdateSituation && (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={disabled}
                    onClick={() =>
                      void run(() =>
                        onUpdateSituation(situation.situation_id, situation.version, {
                          status: "active",
                          next_follow_up_at: computeDateMorningIso(cstToday),
                        }),
                      )
                    }
                  >
                    安排今天跟进
                  </button>
                )}
                {onUpdateSituation && (
                  <button
                    type="button"
                    className="btn btn-sm btn-secondary"
                    disabled={disabled}
                    onClick={() => setEditingSituation(true)}
                  >
                    {isWaitingSituation ? "更新等待/跟进信息" : "转为等待他人"}
                  </button>
                )}
                {onCreateAction && convertEmailId && (
                  <button
                    type="button"
                    className="btn btn-sm btn-secondary"
                    disabled={disabled}
                    onClick={() => setCreateActionOpen((prev) => !prev)}
                  >
                    + 新建待办
                  </button>
                )}
                {onCompleteSituation && (
                  <button
                    type="button"
                    className={`btn btn-sm ${isWaitingSituation || isTrackingSituation ? "btn-ghost" : "btn-primary"} today-btn-action-complete`}
                    disabled={disabled}
                    onClick={() =>
                      void run(() =>
                        onCompleteSituation(
                          situation.situation_id,
                          situation.version,
                        ),
                      )
                    }
                  >
                    结束跟踪
                  </button>
                )}
              </div>
              {renderCreateActionForm()}
            </div>
          </section>
        );
      })()}

      {card.actions.length > 0 && (
        <section className="today-detail-section">
          <div className="today-detail-section-head">
            <h3>
              下一步 <span className="today-muted">{card.actions.length}</span>
            </h3>
            {onCreateAction && convertEmailId && (
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                data-testid="today-detail-inline-add-action"
                disabled={disabled}
                onClick={() => setCreateActionOpen((prev) => !prev)}
              >
                {createActionOpen ? "收起" : "+ 新增待办"}
              </button>
            )}
          </div>
          {!mail && renderCreateActionForm()}
          <div className="today-detail-actions">
            {card.actions.map((action) => {
              const isPlannedToday = Boolean(action.planned_for && action.planned_for <= cstToday);
              return (
                <div className="today-action" key={action.id}>
                  <div className="today-action-header">
                    <div className="today-action-main">
                      <p className="today-action-title">
                        <span
                          className={`today-status-dot today-status-dot--${action.status}`}
                          aria-hidden="true"
                        />
                        <span
                          className={
                            action.status === "done"
                              ? "today-action-title--done"
                              : undefined
                          }
                        >
                          {action.description}
                        </span>
                      </p>
                      <p className="today-action-meta">
                        {action.status === "pending"
                          ? "待完成"
                          : action.status === "done"
                            ? "已完成"
                            : "已跳过"}
                        {action.deadline &&
                          ` · ${formatRelativeDeadline(action.deadline)}`}
                        {action.planned_for &&
                          ` · 已安排 ${formatFocusDate(action.planned_for, true)}`}
                        {action.snoozed_until &&
                          ` · 提醒 ${formatFocusDate(action.snoozed_until)}`}
                      </p>
                    </div>
                    <div className="today-actions today-action-item-actions">
                      {action.status === "pending" ? (
                        <>
                          {onCompleteAction && (
                            <button
                              type="button"
                              className="btn btn-sm btn-primary today-btn-action-complete"
                              disabled={disabled}
                              onClick={() =>
                                void run(() =>
                                  onCompleteAction(action.id, action.version),
                                )
                              }
                            >
                              完成此待办
                            </button>
                          )}
                          {onPlanAction && card.section === "tracking" && !isPlannedToday && (
                            <button
                              type="button"
                              className="btn btn-sm btn-secondary today-btn-action-plan"
                              disabled={disabled}
                              onClick={() =>
                                void run(() =>
                                  onPlanAction(action.id, action.version),
                                )
                              }
                            >
                              安排今天
                            </button>
                          )}
                          {onSnoozeAction && (
                            <TodaySnoozeMenu
                              label="推迟"
                              disabled={disabled}
                              onSelectSnooze={(untilIso) =>
                                run(() => onSnoozeAction(action.id, action.version, untilIso))
                              }
                            />
                          )}
                          <details key={`${card.key}:action-more:${action.id}`} className="today-more today-more-dropdown">
                            <summary
                              className="btn btn-sm btn-secondary today-more-summary"
                              aria-label="更多操作"
                              title="更多操作"
                            >
                              <UiIcon name="more-horizontal" size={15} />
                            </summary>
                            <div className="today-more-content today-more-menu">
                              {onPlanAction && card.section !== "tracking" && (!isPlannedToday || card.section !== "today") && (
                                <button
                                  type="button"
                                  className="today-text-button today-dropdown-item today-btn-action-plan"
                                  disabled={disabled}
                                  onClick={(e) => {
                                    closeDropdown(e);
                                    void run(() =>
                                      onPlanAction(action.id, action.version),
                                    );
                                  }}
                                >
                                  安排今天
                                </button>
                              )}
                              {onUnplanAction && isPlannedToday && (
                                <button
                                  type="button"
                                  className="today-text-button today-dropdown-item"
                                  disabled={disabled}
                                  onClick={(e) => {
                                    closeDropdown(e);
                                    void run(() =>
                                      onUnplanAction(action.id, action.version),
                                    );
                                  }}
                                >
                                  移出今天
                                </button>
                              )}
                              {onEditAction && (
                                <button
                                  type="button"
                                  className="today-text-button today-dropdown-item"
                                  disabled={disabled}
                                  onClick={(e) => {
                                    closeDropdown(e);
                                    setDeadlineDraft(action.deadline ? action.deadline.slice(0, 10) : cstToday);
                                    setEditingDeadlineId(action.id);
                                  }}
                                >
                                  修改截止日期
                                </button>
                              )}
                              {onSkipAction && (
                                <button
                                  type="button"
                                  className="today-text-button today-dropdown-item"
                                  disabled={disabled}
                                  onClick={(e) => {
                                    closeDropdown(e);
                                    setConfirmSkipId(action.id);
                                  }}
                                >
                                  跳过此待办
                                </button>
                              )}
                              {action.situation_id
                                ? onDetachAction && (
                                    <button
                                      type="button"
                                      className="today-text-button today-dropdown-item today-dropdown-item--detach"
                                      disabled={disabled}
                                      onClick={(e) => {
                                        closeDropdown(e);
                                        void run(() =>
                                          onDetachAction(action.id, action.version),
                                        );
                                      }}
                                    >
                                      解除归属
                                    </button>
                                  )
                                : onAttachAction &&
                                  availableSituations.length > 0 && (
                                    <div className="today-dropdown-association">
                                      <span className="today-dropdown-association-label">
                                        关联事项
                                      </span>
                                      <div className="today-dropdown-association-row">
                                        <select
                                          aria-label="选择要关联的跟踪事项"
                                          value={targets[action.id] || ""}
                                          disabled={disabled}
                                          onChange={(e) =>
                                            setTargets((old) => ({
                                              ...old,
                                              [action.id]: e.target.value,
                                            }))
                                          }
                                        >
                                          <option value="">选择事项</option>
                                          {availableSituations.map((s) => (
                                            <option
                                              value={s.situation_id}
                                              key={s.situation_id}
                                            >
                                              {s.title}
                                            </option>
                                          ))}
                                        </select>
                                        <button
                                          type="button"
                                          className="btn btn-secondary btn-sm"
                                          disabled={disabled || !targets[action.id]}
                                          onClick={(e) => {
                                            closeDropdown(e);
                                            void run(() =>
                                              onAttachAction(
                                                action.id,
                                                action.version,
                                                targets[action.id],
                                              ),
                                            );
                                          }}
                                        >
                                          关联
                                        </button>
                                      </div>
                                    </div>
                                  )}
                            </div>
                          </details>
                        </>
                      ) : (
                        onReopenAction && (
                          <button
                            type="button"
                            className="btn btn-sm btn-secondary"
                            disabled={disabled}
                            onClick={() =>
                              void run(async () => {
                                await onReopenAction(action.id, action.version);
                                setWarning(
                                  "重新打开仅恢复本地，飞书任务状态不会自动恢复",
                                );
                              })
                            }
                          >
                            重新打开
                          </button>
                        )
                      )}
                    </div>
                  </div>
                  {editingDeadlineId === action.id && onEditAction && (
                    <div className="today-inline-deadline-editor">
                      <input
                        type="date"
                        aria-label="修改截止日期"
                        value={deadlineDraft}
                        onChange={(e) => setDeadlineDraft(e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={disabled}
                        onClick={() =>
                          void run(async () => {
                            await onEditAction(action.id, action.version, {
                              deadline: deadlineDraft.trim() || null,
                            });
                            setEditingDeadlineId(null);
                          })
                        }
                      >
                        保存日期
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setEditingDeadlineId(null)}
                      >
                        取消
                      </button>
                    </div>
                  )}
                  {confirmSkipId === action.id && onSkipAction && (
                    <div className="today-inline-confirm" role="region" aria-label="确认跳过待办">
                      <span>跳过后该项不再算作未完成待办，也不计入已完成工作。</span>
                      <div className="today-actions">
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          disabled={disabled}
                          onClick={() =>
                            void run(async () => {
                              await onSkipAction(action.id, action.version);
                              setConfirmSkipId(null);
                            })
                          }
                        >
                          确认跳过
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => setConfirmSkipId(null)}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {card.email_ids.length > 0 && !mail && (
        <section className="today-detail-section">
          <h3>原文依据</h3>
          <p className="today-muted">
            {card.email_ids.length} 封相关邮件
            {card.thread_ids.length > 0 &&
              ` · ${card.thread_ids.length} 个会话`}
          </p>
          <div className="today-actions">
            {onSelectMailById && (
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={disabled}
                onClick={() => card.email_ids.length > 1 ? chooseSource() : onSelectMailById(card.email_ids[0])}
              >
                查看相关邮件
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm btn-secondary today-btn-reply"
              disabled={disabled || (!onOpenHumanCompose && !onSelectMailById)}
              aria-controls={card.email_ids.length > 1 ? sourcePickerId : undefined}
              aria-expanded={card.email_ids.length > 1 ? sourcePickerOpen : undefined}
              onClick={() => card.email_ids.length > 1 ? chooseSource() : openHumanReply(card.email_ids[0])}
            >
              {card.email_ids.length > 1 ? "选择回复来源" : "回复邮件"}
            </button>
            {onSelectThread && card.thread_ids.length > 0 && (
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={disabled}
                onClick={() => card.thread_ids.length > 1 ? chooseSource() : onSelectThread(card.email_ids[0])}
              >
                {card.thread_ids.length > 1 ? "选择会话来源" : "查看完整会话"}
              </button>
            )}
          </div>
          {card.email_ids.length === 1 && summaryMap.get(card.email_ids[0]) && (
            <div className="today-single-source-summary">
              <strong>{summaryMap.get(card.email_ids[0])?.subject || "无主题邮件"}</strong>
              <span className="today-muted">
                {summaryMap.get(card.email_ids[0])?.from_name || summaryMap.get(card.email_ids[0])?.from_addr || ""}
                {summaryMap.get(card.email_ids[0])?.date ? ` · ${formatFocusDate(summaryMap.get(card.email_ids[0])?.date)}` : ""}
                {summaryMap.get(card.email_ids[0])?.reply_status === "replied" ? " · 已回复" : ""}
              </span>
            </div>
          )}
          {card.email_ids.length > 1 && (
            <details
              className="today-more today-more-expandable"
              id={sourcePickerId}
              ref={sourcePickerRef}
              open={sourcePickerOpen}
              onToggle={(event) => setSourcePickerOpen(event.currentTarget.open)}
            >
              <summary>全部相关邮件 ({card.email_ids.length})</summary>
              <div className="today-more-content">
                <p className="today-muted">先确认原邮件，再回复对应线程。发送回复后，关联待办仍需单独处理。</p>
                {card.email_ids.map((id, i) => {
                  const summary = summaryMap.get(id);
                  const linkedAction = card.actions.find((action) => action.email_id === id);
                  return (
                    <div className="mail-workspace-source-choice" key={id}>
                      <div className="mail-workspace-source-choice__copy">
                        <strong>
                          {summary?.subject ? summary.subject : `相关邮件 ${i + 1}`}
                        </strong>
                        {summary && (
                          <span className="today-muted">
                            {summary.from_name || summary.from_addr || ""}
                            {summary.date ? ` · ${formatFocusDate(summary.date)}` : ""}
                            {summary.has_attachment ? " · 有附件" : ""}
                            {summary.reply_status === "replied" ? " · 已回复" : ""}
                          </span>
                        )}
                        {linkedAction && (
                          <span className="today-muted">关联待办：{linkedAction.description}</span>
                        )}
                      </div>
                      <div className="today-actions">
                        {onSelectMailById && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            aria-label={`查看相关邮件 ${i + 1} 的原文`}
                            disabled={disabled}
                            onClick={() => onSelectMailById(id)}
                          >
                            查看原文
                          </button>
                        )}
                        {onSelectThread && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            aria-label={`查看相关邮件 ${i + 1} 的会话`}
                            disabled={disabled}
                            onClick={() => onSelectThread(id)}
                          >
                            查看会话
                          </button>
                        )}
                        {onOpenHumanCompose && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            aria-label={`回复相关邮件 ${i + 1}`}
                            disabled={disabled}
                            onClick={() => openHumanReply(id)}
                          >
                            回复此邮件
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </details>
          )}
        </section>
      )}

      {situation && (
        <details
          key={`${card.key}:situation-meta`}
          className="today-detail-section today-more"
          open={
            editingSituation ||
            card.section === "waiting" ||
            situation.status === "waiting" ||
            Boolean(situation.waiting_on) ||
            card.reasons.includes("follow_up") ||
            card.reasons.includes("new_mail")
          }
        >
          <summary>
            <span>事项信息与管理</span>
            <span className="today-more-summary-meta">
              {[statusLabels[situation.status] || situation.status, situation.priority ? formatPriorityLabel(situation.priority) : null, situation.waiting_on ? `等待 ${situation.waiting_on}` : null].filter(Boolean).join(" · ")}
            </span>
          </summary>
          <div className="today-metadata-grid">
            <div className="today-metadata-cell">
              <span className="today-metadata-label">状态</span>
              <span className="today-metadata-value">
                {statusLabels[situation.status] || situation.status}
              </span>
            </div>
            <div className="today-metadata-cell">
              <span className="today-metadata-label">优先级</span>
              <span className="today-metadata-value">{formatPriorityLabel(situation.priority)}</span>
            </div>
            {situation.waiting_on && (
              <div className="today-metadata-cell">
                <span className="today-metadata-label">等待对象</span>
                <span className="today-metadata-value">{situation.waiting_on}</span>
              </div>
            )}
            {situation.deadline_at && (
              <div className="today-metadata-cell">
                <span className="today-metadata-label">截止</span>
                <span className="today-metadata-value">
                  {formatFocusDate(situation.deadline_at)}
                </span>
              </div>
            )}
            {situation.next_follow_up_at && (
              <div className="today-metadata-cell">
                <span className="today-metadata-label">跟进</span>
                <span className="today-metadata-value">
                  {formatFocusDate(situation.next_follow_up_at)}
                </span>
              </div>
            )}
          </div>
          {(() => {
            const hasPrimaryControlsAbove = card.actions.length === 0;
            const canNudgeWaiting =
              !hasPrimaryControlsAbove &&
              situation.status !== "completed" &&
              (card.section === "waiting" || situation.status === "waiting" || Boolean(situation.waiting_on)) &&
              card.email_ids.length > 0 &&
              Boolean(onOpenHumanCompose || onSelectMailById);
            if (!situation || situation.status === "completed") return null;
            if (!onUpdateSituation && !canNudgeWaiting) return null;
            return (
              <div className="today-situation-edit-wrap">
                {!editingSituation ? (
                  !hasPrimaryControlsAbove ? (
                    <div className="today-actions">
                      {canNudgeWaiting && (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={disabled}
                          onClick={() =>
                            card.email_ids.length > 1
                              ? chooseSource()
                              : openHumanReply(card.email_ids[0])
                          }
                        >
                          {card.email_ids.length > 1 ? "选择邮件催办" : "起草催办邮件"}
                        </button>
                      )}
                      {onUpdateSituation && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={disabled}
                          onClick={() => setEditingSituation(true)}
                        >
                          更新等待/跟进信息
                        </button>
                      )}
                      {onUpdateSituation && onCompleteSituation && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          disabled={disabled}
                          onClick={() =>
                            void run(() =>
                              onCompleteSituation(
                                situation.situation_id,
                                situation.version,
                              ),
                            )
                          }
                        >
                          结束跟踪
                        </button>
                      )}
                    </div>
                  ) : null
                ) : (
                <form
                  className="today-inline-create-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!onUpdateSituation) return;
                    const trimmedWaiting = waitingOnDraft.trim();
                    const nextFollowIso = followUpDateDraft.trim()
                      ? new Date(`${followUpDateDraft.trim()}T09:00:00+08:00`).toISOString()
                      : null;
                    void run(async () => {
                      await onUpdateSituation(situation.situation_id, situation.version, {
                        waiting_on: trimmedWaiting || null,
                        status: trimmedWaiting ? "waiting" : "active",
                        next_follow_up_at: nextFollowIso,
                      });
                      setEditingSituation(false);
                    });
                  }}
                >
                  <div className="today-inline-create-form__grid">
                    <div>
                      <label htmlFor="today-sit-waiting-on">等待对象</label>
                      <input
                        id="today-sit-waiting-on"
                        ref={waitingOnInputRef}
                        type="text"
                        value={waitingOnDraft}
                        onChange={(e) => setWaitingOnDraft(e.target.value)}
                        placeholder="留空则恢复为进行中"
                      />
                    </div>
                    <div>
                      <label htmlFor="today-sit-follow-up">下次跟进日</label>
                      <input
                        id="today-sit-follow-up"
                        type="date"
                        value={followUpDateDraft}
                        onChange={(e) => setFollowUpDateDraft(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="today-actions">
                    <button type="submit" className="btn btn-primary btn-sm" disabled={disabled}>
                      保存更新
                    </button>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditingSituation(false)}>
                      取消
                    </button>
                  </div>
                </form>
              )}
              </div>
            );
          })()}
          {!onUpdateSituation && onCompleteSituation && situation.status !== "completed" && card.actions.length > 0 && (
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              disabled={disabled}
              onClick={() =>
                void run(() =>
                  onCompleteSituation(
                    situation.situation_id,
                    situation.version,
                  ),
                )
              }
            >
              结束跟踪
            </button>
          )}
        </details>
      )}
      </div>
    </section>
  );
}
