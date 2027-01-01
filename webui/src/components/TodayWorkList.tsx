import { useMemo, useState } from "react";
import { UiIcon } from "./ui/SvgIcon";
import { RowContextMenu, type RowContextMenuItem } from "./ui/RowContextMenu";
import { TodaySnoozeMenu } from "./TodaySnoozeMenu";
import type {
  FocusAction,
  FocusCard,
  FocusSection,
  TodayFocusFeed,
} from "../types";
import {
  focusReasonCompactLabels,
  focusReasonLabels,
  formatFocusDate,
  formatRelativeDeadline,
  formatRelativeMailAge,
  orderSectionItems,
  primaryFocusReason,
} from "./today-presentation";

export interface TodayWorkListProps {
  feed: TodayFocusFeed | null;
  section?: FocusSection;
  showCounts?: boolean;
  loading?: boolean;
  error?: string | null;
  selectedCardKey?: string | null;
  onSelectCard?: (card: FocusCard) => void;
  onReplyCard?: (card: FocusCard) => void;
  onCompleteAction?: (id: number, version: number) => Promise<void> | void;
  onPlanCardToday?: (id: number, version: number) => Promise<void> | void;
  onSnoozeCard?: (card: FocusCard, untilIso: string, label: string) => Promise<void> | void;
  snoozeOpenCardKey?: string | null;
  onSnoozeOpenChange?: (key: string | null) => void;
  onLoadMore?: () => void;
  hasMore?: boolean;
  loadingMore?: boolean;
  onRetry?: () => void;
  onSelectMailById?: (id: number) => void;
  onSelectThread?: (id: number) => void;
  onSelectSection?: (section: FocusSection) => void;
  hideEmptyState?: boolean;
  onTriageMail?: (
    id: number,
    state: "handled" | "snoozed",
    days?: number,
    selectedActions?: { id: number; version: number }[],
    untilIso?: string,
  ) => Promise<void> | void;
}

const emptyCopy: Record<FocusSection, [string, string]> = {
  today: [
    "今天暂无已安排事项",
    "没有符合今日条件的到期待办或跟进事项。可以点击右上角「规划今天」挑选工作。",
  ],
  upcoming: [
    "未来 3 天暂无临期工作",
    "临近 3 天截止的待办与事项会提前出现在这里。",
  ],
  review: [
    "暂无需要查看的新进展",
    "这里会显示关联邮件的更新，以及等待你回应的直接来信。",
  ],
  waiting: [
    "暂无等待他人回执的事项",
    "派出去或标记为等待中的事项会集中在这里，方便随时跟进。",
  ],
  tracking: [
    "暂无持续跟踪事项",
    "无截止日的独立待办、远期计划与已暂缓工作会出现在这里。",
  ],
};

function resolveReasonText(card: FocusCard, asOf?: string): { full: string; compact: string } {
  const reason = primaryFocusReason(card);
  if (card.situation?.waiting_on && (reason === "waiting" || reason === "follow_up")) {
    return {
      full: `等待：${card.situation.waiting_on}`,
      compact: `等 ${card.situation.waiting_on}`,
    };
  }
  const targetDate =
    card.actions[0]?.deadline ||
    card.situation?.deadline_at ||
    null;
  if ((reason === "overdue" || reason === "due_today" || reason === "upcoming") && targetDate) {
    const rel = formatRelativeDeadline(targetDate, asOf);
    return { full: rel, compact: rel };
  }
  if ((reason === "direct_mail" || reason === "today_p1") && card.mail?.date) {
    const age = formatRelativeMailAge(card.mail.date, asOf);
    const prefix = reason === "today_p1" ? "重要" : "紧急";
    return {
      full: age ? `${prefix} · ${age}` : focusReasonLabels[reason],
      compact: age || focusReasonCompactLabels[reason],
    };
  }
  return {
    full: focusReasonLabels[reason],
    compact: focusReasonCompactLabels[reason],
  };
}

function hashSenderIndex(seed: string): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash << 5) - hash + seed.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash) % 8;
}

export function TodayWorkList({
  feed,
  section = feed?.section || "today",
  showCounts = true,
  loading = false,
  error = null,
  selectedCardKey,
  hideEmptyState = false,
  onSelectCard,
  onReplyCard,
  onCompleteAction,
  onPlanCardToday,
  onSnoozeCard,
  snoozeOpenCardKey,
  onSnoozeOpenChange,
  onTriageMail,
  onLoadMore,
  hasMore,
  loadingMore,
  onRetry,
}: TodayWorkListProps) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [p1Expanded, setP1Expanded] = useState<boolean | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    card: FocusCard;
    anchorPoint: { x: number; y: number };
    triggerEl: HTMLElement | null;
  } | null>(null);

  const complete = async (action: FocusAction) => {
    if (busy !== null) return;
    setBusy(`action:${action.id}`);
    setActionError(null);
    try {
      await onCompleteAction?.(action.id, action.version);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "完成失败，请重试");
    } finally {
      setBusy(null);
    }
  };

  const triage = async (id: number, state: "handled" | "snoozed", days = 1, untilIso?: string) => {
    if (busy !== null) return;
    setBusy(`mail:${id}`);
    setActionError(null);
    try {
      await onTriageMail?.(id, state, days, undefined, untilIso);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "处置失败，请重试");
    } finally {
      setBusy(null);
    }
  };

  const contextMenuItems = useMemo<RowContextMenuItem[]>(() => {
    if (!contextMenu) return [];
    const targetCard = contextMenu.card;
    const reason = primaryFocusReason(targetCard);
    const pendingActions = targetCard.actions.filter((a) => a.status === "pending");
    const singleAction = targetCard.actions.length === 1 ? targetCard.actions[0] : null;
    const firstPending = pendingActions[0] || targetCard.actions[0] || null;
    const canPlanToday =
      Boolean(onPlanCardToday) &&
      (section === "upcoming" || section === "tracking") &&
      Boolean(firstPending && firstPending.status === "pending");
    const canReply = Boolean(targetCard.mail || targetCard.email_ids.length > 0) && Boolean(onReplyCard || onSelectCard);
    const isWaitingFollowUp = Boolean(targetCard.situation?.waiting_on) && (reason === "waiting" || reason === "follow_up");
    const isBusy = busy !== null;

    const menuItems: RowContextMenuItem[] = [
      {
        id: "open-detail",
        label: "查看详情",
        icon: "mail-open",
        onSelect: () => onSelectCard?.(targetCard),
      },
    ];

    if (singleAction && singleAction.status !== "done" && onCompleteAction) {
      menuItems.push({
        id: "complete-action",
        label: "完成此待办",
        icon: "check-circle",
        disabled: isBusy,
        onSelect: () => void complete(singleAction),
      });
    }
    if (targetCard.mail && onTriageMail) {
      menuItems.push({
        id: "mark-handled",
        label: "标记已处理",
        icon: "check-square",
        disabled: isBusy,
        onSelect: () => void triage(targetCard.mail!.id, "handled"),
      });
    }
    if (canPlanToday && firstPending && onPlanCardToday) {
      menuItems.push({
        id: "plan-today",
        label: "加入今天",
        icon: "calendar",
        disabled: isBusy,
        onSelect: () => void onPlanCardToday(firstPending.id, firstPending.version),
      });
    }
    if ((targetCard.mail || singleAction) && onSnoozeCard && onSnoozeOpenChange) {
      menuItems.push({
        id: "snooze",
        label: "推迟提醒…",
        icon: "clock",
        disabled: isBusy,
        onSelect: () => onSnoozeOpenChange(targetCard.key),
      });
    }
    if (canReply) {
      menuItems.push({
        id: "reply",
        label: isWaitingFollowUp ? "发信催办" : "起草回复",
        icon: "reply",
        disabled: isBusy,
        onSelect: () => {
          if (onReplyCard) onReplyCard(targetCard);
          else onSelectCard?.(targetCard);
        },
      });
    }
    menuItems.push({
      id: "copy-title",
      label: "复制标题",
      icon: "clipboard",
      dividerBefore: true,
      onSelect: () => {
        if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(targetCard.title || "").catch(() => {});
        }
      },
    });
    return menuItems;
  }, [busy, contextMenu, onCompleteAction, onPlanCardToday, onReplyCard, onSelectCard, onSnoozeCard, onSnoozeOpenChange, onTriageMail, section]);

  const renderCardRow = (card: FocusCard) => {
    const reason = primaryFocusReason(card);
    const reasonText = resolveReasonText(card, feed?.as_of);
    const pendingActions = card.actions.filter((a) => a.status === "pending");
    const singleAction = card.actions.length === 1 ? card.actions[0] : null;
    const firstPending = pendingActions[0] || card.actions[0] || null;
    const selected = card.key === selectedCardKey;
    const hasMultiActions = card.actions.length > 1;
    const doneActionsCount = card.actions.filter((a) => a.status === "done").length;

    const originName =
      card.mail?.from_name ||
      card.mail?.from_addr ||
      (card.situation ? "跟踪事项" : "邮件待办");

    const contextText =
      firstPending && firstPending.description !== card.title
        ? `下一步：${firstPending.description}`
        : card.mail?.snippet
          ? card.mail.snippet
          : card.situation?.waiting_on
            ? `等待：${card.situation.waiting_on}`
            : card.situation?.next_follow_up_at
              ? `跟进 ${formatFocusDate(card.situation.next_follow_up_at)}`
              : "";

    const canPlanToday =
      Boolean(onPlanCardToday) &&
      (section === "upcoming" || section === "tracking") &&
      Boolean(firstPending && firstPending.status === "pending");

    const canReply = Boolean(card.mail || card.email_ids.length > 0) && Boolean(onReplyCard || onSelectCard);
    const isWaitingFollowUp = Boolean(card.situation?.waiting_on) && (reason === "waiting" || reason === "follow_up");
    const avatarSeed = card.mail ? (card.mail.from_addr || card.mail.from_name || card.key) : "";
    const senderInitial = (originName.trim().charAt(0) || "邮").toUpperCase();

    return (
      <div
        className={`today-work-row${selected ? " today-work-row--selected" : ""}${card.mail?.is_read === 0 ? " today-work-row--unread" : ""}`}
        key={card.key}
        data-card-key={card.key}
        data-reason={reason}
        onContextMenu={(event) => {
          if (event.shiftKey) return;
          const target = event.target as HTMLElement | null;
          if (target?.closest("input, textarea, select")) return;
          event.preventDefault();
          event.stopPropagation();
          const triggerEl = event.currentTarget.querySelector<HTMLElement>(".today-row-select");
          setContextMenu({
            card,
            anchorPoint: { x: event.clientX, y: event.clientY },
            triggerEl,
          });
        }}
      >
        <div className="today-row-body">
          <div className="today-row-leading">
            {singleAction ? (
              <button
                type="button"
                className={`today-row-checkbox${singleAction.status === "done" ? " today-row-checkbox--checked" : ""}`}
                title={singleAction.status === "done" ? "已完成" : `完成此待办：${singleAction.description}`}
                aria-label={`完成此待办：${singleAction.description}`}
                disabled={busy !== null}
                onClick={(e) => {
                  e.stopPropagation();
                  if (onCompleteAction) void complete(singleAction);
                  else onSelectCard?.(card);
                }}
              >
                <span className="today-row-checkbox-circle" aria-hidden="true">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3">
                    <path d="M20 6 9 17l-5-5" />
                  </svg>
                </span>
              </button>
            ) : hasMultiActions ? (
              <button
                type="button"
                className="today-row-action-badge"
                aria-expanded={Boolean(expanded[card.key])}
                title={`包含 ${card.actions.length} 个待办，点击展开逐个完成`}
                aria-label={`展开 ${card.actions.length} 个待办：${card.title}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setExpanded((old) => ({ ...old, [card.key]: !old[card.key] }));
                }}
              >
                {doneActionsCount}/{card.actions.length}
              </button>
            ) : card.mail ? (
              <span
                className={`today-card-type-icon today-card-type-icon--mail today-card-avatar today-card-avatar--${hashSenderIndex(avatarSeed)}${card.mail.is_read === 0 ? " today-card-type-icon--unread" : ""}`}
                aria-hidden="true"
                title={card.mail.is_read === 0 ? `未读来信 · ${originName}` : `已读来信 · ${originName}`}
              >
                <span className="today-card-avatar__initial">{senderInitial}</span>
                {card.mail.is_read === 0 && (
                  <span className="today-unread-dot" aria-hidden="true" />
                )}
              </span>
            ) : (
              <span
                className="today-card-type-icon today-card-type-icon--situation"
                aria-hidden="true"
              >
                <UiIcon name={card.situation?.waiting_on ? "hourglass" : "target"} size={13} />
              </span>
            )}
          </div>

          <button
            type="button"
            className="today-row-select"
            aria-pressed={selected}
            aria-label={`查看工作详情：${card.title}`}
            onClick={() => onSelectCard?.(card)}
          >
            <span className="today-row-heading">
              <span className="today-row-title-text">{card.title}</span>
              <span
                className={`today-reason today-reason--${reason}`}
                title={focusReasonLabels[reason]}
              >
                <span className="today-reason-full">{reasonText.full}</span>
                <span className="today-reason-compact" aria-hidden="true">{reasonText.compact}</span>
              </span>
            </span>
            <span className="today-row-subline">
              <span className="today-row-origin">{originName}</span>
              {card.mail?.has_attachment ? (
                <span className="today-row-flag" title="包含附件" aria-label="包含附件">
                  <UiIcon name="paperclip" size={11} />
                </span>
              ) : null}
              {card.mail?.reply_status === "replied" && (
                <span className="today-row-flag today-row-flag--replied">已回复</span>
              )}
              {card.email_ids.length > 1 && (
                <span className="today-row-flag">{card.email_ids.length} 封邮件</span>
              )}
              {contextText && (
                <span className="today-row-snippet">{contextText}</span>
              )}
            </span>
          </button>

          <div className={`today-row-quick-actions${canPlanToday && firstPending ? " today-row-quick-actions--has-plan" : ""}`}>
            {canPlanToday && firstPending && (
              <button
                type="button"
                className="today-pill-btn today-pill-btn--primary today-pill-btn--plan"
                disabled={busy !== null}
                onClick={(e) => {
                  e.stopPropagation();
                  void onPlanCardToday?.(firstPending.id, firstPending.version);
                }}
              >
                + 今天
              </button>
            )}
            {card.mail && onTriageMail && (
              <button
                type="button"
                className="today-pill-btn"
                disabled={busy !== null}
                title="标记邮件已处理（保留关联待办）"
                onClick={(e) => {
                  e.stopPropagation();
                  void triage(card.mail!.id, "handled");
                }}
              >
                已处理
              </button>
            )}
            {(card.mail || singleAction) && onSnoozeCard && (
              <TodaySnoozeMenu
                compact
                label="推迟"
                disabled={busy !== null}
                defaultOpen={snoozeOpenCardKey === card.key}
                onOpenChange={(open) => onSnoozeOpenChange?.(open ? card.key : null)}
                onSelectSnooze={(untilIso, lbl) => onSnoozeCard(card, untilIso, lbl)}
              />
            )}
            {isWaitingFollowUp ? (
              <>
                <button
                  type="button"
                  className="today-pill-btn"
                  disabled={busy !== null}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectCard?.(card);
                  }}
                >
                  查看往来
                </button>
                {canReply && (
                  <button
                    type="button"
                    className="today-pill-btn today-pill-btn--primary"
                    disabled={busy !== null}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (onReplyCard) onReplyCard(card);
                      else onSelectCard?.(card);
                    }}
                  >
                    发信催办
                  </button>
                )}
              </>
            ) : canReply && (
              <button
                type="button"
                className="today-pill-btn today-pill-btn--primary"
                disabled={busy !== null}
                onClick={(e) => {
                  e.stopPropagation();
                  if (onReplyCard) onReplyCard(card);
                  else onSelectCard?.(card);
                }}
              >
                {card.mail || card.email_ids.length <= 1 ? "起草回复" : "选择回复"}
              </button>
            )}
            {hasMultiActions && (
              <button
                type="button"
                className="today-expand-actions-btn"
                aria-expanded={Boolean(expanded[card.key])}
                onClick={(e) => {
                  e.stopPropagation();
                  setExpanded((old) => ({
                    ...old,
                    [card.key]: !old[card.key],
                  }));
                }}
              >
                {expanded[card.key]
                  ? "收起待办"
                  : `另有 ${card.actions.length - 1} 个待办`}
              </button>
            )}
          </div>
        </div>

        {expanded[card.key] && hasMultiActions && (
          <ul className="today-subactions">
            {card.actions.map((a) => (
              <li key={a.id}>
                <span className="today-subaction-text">
                  <span>{a.description}</span>
                  {a.deadline && (
                    <span className="today-muted"> · {formatRelativeDeadline(a.deadline, feed?.as_of)}</span>
                  )}
                </span>
                {onCompleteAction && a.status === "pending" && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={busy !== null}
                    onClick={(e) => {
                      e.stopPropagation();
                      void complete(a);
                    }}
                  >
                    完成此待办
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  };

  const items = orderSectionItems(section, feed?.items || []);
  const isReviewSection = section === "review";
  const primaryItems = isReviewSection
    ? items.filter((c) => !c.reasons.includes("today_p1"))
    : items;
  const p1Items = isReviewSection
    ? items.filter((c) => c.reasons.includes("today_p1"))
    : [];
  const overdueItems =
    section === "today" ? primaryItems.filter((c) => c.reasons.includes("overdue")) : [];
  const remainingTodayItems =
    section === "today" ? primaryItems.filter((c) => !c.reasons.includes("overdue")) : [];
  const hasTodaySubgroups =
    section === "today" && overdueItems.length > 0 && remainingTodayItems.length > 0;
  const isP1Open = p1Expanded ?? primaryItems.length === 0;
  const sectionCount = feed?.counts[section] ?? { work_count: feed?.total ?? 0, action_count: feed?.action_count ?? 0 };

  return (
    <div className="today-work-list" aria-busy={loading}>
      {error && (
        <div className="today-inline-error" role="alert">
          <span>
            {error}
            {items.length ? "，当前保留上次内容。" : ""}
          </span>
          {onRetry && (
            <button
              type="button"
              className="today-text-button"
              onClick={onRetry}
            >
              重试
            </button>
          )}
        </div>
      )}
      {actionError && (
        <p className="today-inline-error" role="alert">
          {actionError}
        </p>
      )}
      {!feed && !error && (
        <p className="today-list-state" role="status">
          加载工作中…
        </p>
      )}
      {feed && items.length === 0 && !error && !hideEmptyState && (
        <div className="today-empty">
          <UiIcon name={section === "waiting" ? "hourglass" : "calendar"} size={28} />
          <div>
            <h3>{emptyCopy[section][0]}</h3>
            <p>{emptyCopy[section][1]}</p>
          </div>
        </div>
      )}
      {Boolean(items.length) && (
        <>
          {showCounts && (
            <p className="today-work-count">
              {feed?.total ?? 0} 件工作 · {sectionCount.action_count} 个待办
            </p>
          )}
          {hasTodaySubgroups ? (
            <div className="today-subgroups">
              <div className="today-subgroup">
                <div className="today-subgroup-label today-subgroup-label--danger">
                  <span>已逾期</span>
                  <span className="today-subgroup-count">{overdueItems.length}</span>
                </div>
                <div className="today-work-rows">
                  {overdueItems.map(renderCardRow)}
                </div>
              </div>
              <div className="today-subgroup">
                <div className="today-subgroup-label">
                  <span>今日截止与计划</span>
                  <span className="today-subgroup-count">{remainingTodayItems.length}</span>
                </div>
                <div className="today-work-rows">
                  {remainingTodayItems.map(renderCardRow)}
                </div>
              </div>
            </div>
          ) : (
            <div className="today-work-rows">
              {primaryItems.map(renderCardRow)}
            </div>
          )}
          {p1Items.length > 0 && (
            <div className="today-p1-group">
              <button
                type="button"
                className="today-p1-toggle today-collapsible-row"
                aria-expanded={isP1Open}
                onClick={() => setP1Expanded(!isP1Open)}
              >
                <span className="today-collapsible-row__title">
                  <span>今日未读重要来信</span>
                  <span className="today-section-count">{p1Items.length} 封</span>
                </span>
                <span className="today-collapsible-row__action">{isP1Open ? "收起 ▴" : "展开查看 ▾"}</span>
              </button>
              {isP1Open && (
                <div className="today-work-rows today-p1-rows">
                  {p1Items.map(renderCardRow)}
                </div>
              )}
            </div>
          )}
        </>
      )}
      {hasMore && !error && (
          <button
            type="button"
            className="btn btn-md btn-secondary today-load-more"
            disabled={loadingMore}
            aria-busy={loadingMore}
            onClick={onLoadMore}
          >
          {loadingMore ? "加载中…" : "加载更多"}
        </button>
      )}
      <RowContextMenu
        open={Boolean(contextMenu)}
        anchorPoint={contextMenu?.anchorPoint ?? null}
        items={contextMenuItems}
        ariaLabel="工作项操作菜单"
        onClose={() => setContextMenu(null)}
        restoreFocusTo={contextMenu?.triggerEl}
      />
    </div>
  );
}
