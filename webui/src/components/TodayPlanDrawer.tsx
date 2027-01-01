import { useEffect, useMemo, useRef, useState } from "react";
import type { ActionItem, FocusAction, FocusCard } from "../types";
import { isTopmostModalDialog, restoreFocusSafely, trapFocusInContainer } from "../utils/focusTrap";
import { formatRelativeDeadline, getCstTodayDateStr, toCstDateStr } from "./today-presentation";

export interface TodayPlanDrawerProps {
  isOpen: boolean;
  busy?: boolean;
  todayCards: FocusCard[];
  upcomingCards: FocusCard[];
  trackingCards: FocusCard[];
  reportUnhandledCount?: number;
  onSwitchToReport?: () => void;
  onClose: () => void;
  onPlanAction: (actionId: number, version: number) => Promise<void> | void;
  onUnplanAction: (actionId: number, version: number) => Promise<void> | void;
}

type PlanEntry = {
  action: FocusAction;
  cardTitle: string;
  isToday: boolean;
  sourceLabel: string;
};

type RemotePendingAction = ActionItem & {
  subject?: string;
};

const DAILY_CAPACITY_TARGET = 5;

export function TodayPlanDrawer({
  isOpen,
  busy = false,
  todayCards,
  upcomingCards,
  trackingCards,
  reportUnhandledCount = 0,
  onSwitchToReport,
  onClose,
  onPlanAction,
  onUnplanAction,
}: TodayPlanDrawerProps) {
  const [remoteActions, setRemoteActions] = useState<RemotePendingAction[]>([]);
  const drawerRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const previousActiveRef = useRef<HTMLElement | null>(null);
  const cstToday = getCstTodayDateStr();

  useEffect(() => {
    if (!isOpen) return;
    previousActiveRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const raf = window.requestAnimationFrame(() => {
      closeButtonRef.current?.focus({ preventScroll: true });
    });
    return () => {
      window.cancelAnimationFrame(raf);
      restoreFocusSafely(previousActiveRef.current);
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isTopmostModalDialog(drawerRef.current)) return;
      if (event.key === "Escape") {
        if (event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      trapFocusInContainer(drawerRef.current, event);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose]);

  useEffect(() => {
    if (!isOpen) return;
    const controller = new AbortController();
    fetch("/api/action-items?status=pending", {
      signal: controller.signal,
      credentials: "same-origin",
      cache: "no-store",
    })
      .then(async (res) => {
        if (!res.ok) return null;
        return (await res.json()) as { items?: RemotePendingAction[] };
      })
      .then((data) => {
        if (controller.signal.aborted) return;
        if (Array.isArray(data?.items)) {
          setRemoteActions(data.items);
        }
      })
      .catch(() => {
        // Keep prop-supplied items when full list fetch is unavailable.
      });
    return () => controller.abort();
  }, [isOpen, todayCards, upcomingCards, trackingCards]);

  const { mustDoToday, plannedToday, candidates, capacity, candidateBuckets } = useMemo(() => {
    const seen = new Set<number>();
    const mustDo: PlanEntry[] = [];
    const planned: PlanEntry[] = [];
    const available: PlanEntry[] = [];

    const isActionFutureSnoozed = (snoozedUntil?: string | null) => {
      if (!snoozedUntil) return false;
      const ms = Date.parse(snoozedUntil);
      return Number.isFinite(ms) && ms > Date.now();
    };

    const collect = (cards: FocusCard[], sourceLabel: string) => {
      for (const card of cards) {
        const isAutoTodayCard =
          sourceLabel === "今日" &&
          card.reasons.some((reason) =>
            reason === "overdue" ||
            reason === "due_today" ||
            reason === "follow_up" ||
            reason === "reminder",
          );
        for (const action of card.actions) {
          if (action.status !== "pending" || seen.has(action.id)) continue;
          seen.add(action.id);
          const isPlannedToday = Boolean(action.planned_for && action.planned_for <= cstToday);
          const deadlineCst = action.deadline ? toCstDateStr(action.deadline) : null;
          const isMustDo =
            isAutoTodayCard ||
            Boolean(
              !isPlannedToday &&
                !isActionFutureSnoozed(action.snoozed_until) &&
                deadlineCst &&
                deadlineCst <= cstToday,
            );
          const entry: PlanEntry = {
            action,
            cardTitle: card.title,
            isToday: isPlannedToday || isMustDo,
            sourceLabel,
          };
          if (isMustDo) mustDo.push(entry);
          else if (isPlannedToday) planned.push(entry);
          else available.push(entry);
        }
      }
    };

    collect(todayCards, "今日");
    collect(upcomingCards, "近期临期");
    collect(trackingCards, "持续跟踪");

    for (const remote of remoteActions) {
      if (remote.status !== "pending" || seen.has(remote.id)) continue;
      seen.add(remote.id);
      const mappedAction: FocusAction = {
        id: remote.id,
        version: Number(remote.version || 0),
        email_id: Number(remote.email_id || 0),
        description: remote.description || remote.task || `待办 #${remote.id}`,
        status: "pending",
        priority: remote.priority === "high" ? "high" : "normal",
        deadline: remote.deadline ?? null,
        planned_for: remote.planned_for ?? null,
        snoozed_until: remote.snoozed_until ?? null,
        situation_id: remote.situation_id ?? null,
      };
      const isPlannedToday = Boolean(mappedAction.planned_for && mappedAction.planned_for <= cstToday);
      const mappedDeadlineCst = mappedAction.deadline ? toCstDateStr(mappedAction.deadline) : null;
      const isMustDo = Boolean(
        !isPlannedToday &&
          !isActionFutureSnoozed(mappedAction.snoozed_until) &&
          mappedDeadlineCst &&
          mappedDeadlineCst <= cstToday,
      );
      const entry: PlanEntry = {
        action: mappedAction,
        cardTitle: remote.subject || mappedAction.description,
        isToday: isPlannedToday || isMustDo,
        sourceLabel: "全部待办",
      };
      if (isMustDo) mustDo.push(entry);
      else if (isPlannedToday) planned.push(entry);
      else available.push(entry);
    }

    const sortByDeadlineThenPriority = (a: PlanEntry, b: PlanEntry) => {
      const ad = a.action.deadline || "9999-12-31";
      const bd = b.action.deadline || "9999-12-31";
      if (ad !== bd) return ad.localeCompare(bd);
      if (a.action.priority !== b.action.priority) {
        return a.action.priority === "high" ? -1 : 1;
      }
      return a.action.id - b.action.id;
    };

    mustDo.sort(sortByDeadlineThenPriority);

    const upcomingBucket = available
      .filter((entry) => entry.sourceLabel === "近期临期")
      .sort(sortByDeadlineThenPriority);
    const highPriorityBucket = available
      .filter((entry) => entry.sourceLabel !== "近期临期" && entry.action.priority === "high")
      .sort(sortByDeadlineThenPriority);
    const otherBucket = available
      .filter((entry) => entry.sourceLabel !== "近期临期" && entry.action.priority !== "high")
      .sort(sortByDeadlineThenPriority);

    const overdueCount = todayCards.filter((card) => card.reasons.includes("overdue")).length;
    const dueTodayCount = todayCards.filter(
      (card) => !card.reasons.includes("overdue") && card.reasons.includes("due_today"),
    ).length;
    const totalTodayWork = todayCards.length;
    const followUpAndPlannedCount = Math.max(0, totalTodayWork - overdueCount - dueTodayCount);
    const todayActionCount = mustDo.length + planned.length;
    const nonActionTodayCount = todayCards.filter(
      (card) => !card.actions.some((action) => action.status === "pending"),
    ).length;
    const healthTone: "healthy" | "near-limit" | "overloaded" =
      totalTodayWork > DAILY_CAPACITY_TARGET
        ? "overloaded"
        : totalTodayWork >= DAILY_CAPACITY_TARGET - 1
          ? "near-limit"
          : "healthy";
    const healthLabel =
      healthTone === "overloaded"
        ? "已超载"
        : healthTone === "near-limit"
          ? "接近上限"
          : "容量健康";

    return {
      mustDoToday: mustDo,
      plannedToday: planned,
      candidates: available,
      capacity: {
        totalTodayWork,
        target: DAILY_CAPACITY_TARGET,
        overdueCount,
        dueTodayCount,
        followUpAndPlannedCount,
        todayActionCount,
        nonActionTodayCount,
        healthTone,
        healthLabel,
        loadPct: Math.min(100, Math.round((totalTodayWork / DAILY_CAPACITY_TARGET) * 100)),
        overloaded: totalTodayWork > DAILY_CAPACITY_TARGET,
      },
      candidateBuckets: [
        { key: "upcoming", label: "近期临期（3 天内）", items: upcomingBucket },
        { key: "high", label: "高优先级待办", items: highPriorityBucket },
        { key: "other", label: "其他待办与跟踪", items: otherBucket },
      ].filter((bucket) => bucket.items.length > 0),
    };
  }, [todayCards, upcomingCards, trackingCards, remoteActions, cstToday]);

  if (!isOpen) return null;

  return (
    <div
      className="today-plan-backdrop"
      role="presentation"
      onClick={onClose}
    >
      <div
        ref={drawerRef}
        className="today-plan-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="规划今天的工作"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        {onSwitchToReport && (
          <nav className="today-drawer-tabs" role="tablist" aria-label="晨报与规划切换">
            <button
              type="button"
              role="tab"
              aria-selected={false}
              className="today-drawer-tab"
              onClick={onSwitchToReport}
            >
              <span>晨报重点</span>
              {reportUnhandledCount > 0 && (
                <span className="today-drawer-tab__count">{reportUnhandledCount}</span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={true}
              className="today-drawer-tab today-drawer-tab--active"
            >
              <span>规划今天</span>
            </button>
          </nav>
        )}

        <header className="today-plan-drawer__header">
          <div>
            <h2>规划今天</h2>
            <p className="today-muted">逾期与今日截止已自动纳入今天，可从下方待选池补充工作。</p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onClose}
            aria-label="关闭规划面板"
          >
            关闭
          </button>
        </header>

        <div
          className={`today-plan-capacity${capacity.overloaded ? " today-plan-capacity--overloaded" : ""}`}
        >
          <div className="today-plan-capacity__row">
            <div className="today-plan-capacity__lead">
              <strong data-tabular="true">今日已承载 {capacity.totalTodayWork}/{capacity.target} 件工作</strong>
              <span
                className={`today-plan-capacity__health today-plan-capacity__health--${capacity.healthTone}`}
                data-testid="today-plan-health"
              >
                {capacity.healthLabel}
              </span>
            </div>
            <span className="today-muted" data-tabular="true">
              逾期 {capacity.overdueCount} · 今日截止 {capacity.dueTodayCount} · 持续跟进/已安排 {capacity.followUpAndPlannedCount}
            </span>
          </div>
          {(capacity.todayActionCount !== capacity.totalTodayWork || capacity.nonActionTodayCount > 0) && (
            <p className="today-plan-capacity__reconcile" data-testid="today-plan-reconcile-note">
              下方列表共含 {capacity.todayActionCount} 条待办动作
              {capacity.nonActionTodayCount > 0
                ? `；另有 ${capacity.nonActionTodayCount} 项无待办的邮件/跟进事项`
                : ""}
            </p>
          )}
          <div className="today-plan-capacity__track" aria-hidden="true">
            <div
              className="today-plan-capacity__fill"
              style={{ width: `${capacity.loadPct}%` }}
            />
          </div>
          {capacity.overloaded && (
            <p className="today-plan-capacity__warn">
              今日聚焦已较满，建议优先处理逾期与高优项。
            </p>
          )}
        </div>

        <div className="today-plan-drawer__body">
          {mustDoToday.length > 0 && (
            <section className="today-plan-group">
              <h3>
                今日必办（自动纳入） <span className="today-section-count">{mustDoToday.length}</span>
              </h3>
              <ul className="today-plan-list">
                {mustDoToday.map(({ action, cardTitle }) => (
                  <li key={action.id} className="today-plan-item">
                    <div className="today-plan-item__copy">
                      <strong>{action.description}</strong>
                      <span className="today-muted">
                        {cardTitle !== action.description ? `${cardTitle} · ` : ""}
                        {action.deadline ? formatRelativeDeadline(action.deadline) : "今日跟进/提醒"}
                      </span>
                    </div>
                    <span className="today-plan-item__badge">已在今日</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className="today-plan-group">
            <h3>
              已安排今天 <span className="today-section-count">{plannedToday.length}</span>
            </h3>
            {plannedToday.length === 0 ? (
              <p className="today-muted">暂未手动安排额外待办。</p>
            ) : (
              <ul className="today-plan-list">
                {plannedToday.map(({ action, cardTitle }) => (
                  <li key={action.id} className="today-plan-item">
                    <div className="today-plan-item__copy">
                      <strong>{action.description}</strong>
                      <span className="today-muted">
                        {cardTitle !== action.description ? `${cardTitle} · ` : ""}
                        {action.deadline ? formatRelativeDeadline(action.deadline) : "今日计划"}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busy}
                      onClick={() => void onUnplanAction(action.id, action.version)}
                    >
                      移出今天
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="today-plan-group">
            <h3>
              待选工作 <span className="today-section-count">{candidates.length}</span>
            </h3>
            {candidates.length === 0 ? (
              <p className="today-muted">暂无待挑选的临期或跟踪待办。</p>
            ) : (
              <div className="today-plan-buckets">
                {candidateBuckets.map((bucket) => (
                  <div key={bucket.key} className="today-plan-bucket">
                    <div className="today-plan-subhead">
                      <span>{bucket.label}</span>
                      <span className="today-muted">{bucket.items.length}</span>
                    </div>
                    <ul className="today-plan-list">
                      {bucket.items.map(({ action, cardTitle, sourceLabel }) => (
                        <li key={action.id} className="today-plan-item">
                          <div className="today-plan-item__copy">
                            <strong>{action.description}</strong>
                            <span className="today-muted">
                              {sourceLabel}
                              {cardTitle !== action.description ? ` · ${cardTitle}` : ""}
                              {action.deadline ? ` · ${formatRelativeDeadline(action.deadline)}` : ""}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={busy}
                            onClick={() => void onPlanAction(action.id, action.version)}
                          >
                            加入今天
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>

        <footer className="today-plan-drawer__footer">
          <span><kbd>Esc</kbd> 关闭</span>
          <span><kbd>Tab</kbd> 切换焦点</span>
        </footer>
      </div>
    </div>
  );
}
