import type { TodayWorkSummary } from "../types";
import { UiIcon } from "./ui/SvgIcon";

export type MailDraftsTargetFilter = "awaiting" | "personal" | "done" | "draft";

export interface TodayAttentionStripProps {
  workSummary: TodayWorkSummary | null;
  onOpenStatus?: () => void;
  onNavigateMailDrafts?: (target?: MailDraftsTargetFilter) => void;
}

export function TodayAttentionStrip({
  workSummary,
  onOpenStatus,
  onNavigateMailDrafts,
}: TodayAttentionStripProps) {
  if (!workSummary) return null;

  const awaitingDrafts = workSummary.awaiting_drafts_count ?? 0;
  const unverifiedDeliveries = workSummary.unverified_deliveries_count ?? 0;
  const failedJobs = workSummary.failed_jobs_count ?? 0;
  const sessionNeedsAction = Boolean(workSummary.session_needs_action);

  const hasAlerts =
    sessionNeedsAction ||
    failedJobs > 0 ||
    awaitingDrafts > 0 ||
    unverifiedDeliveries > 0;

  if (!hasAlerts) return null;

  return (
    <div className="today-attention-strip" role="region" aria-label="今日要事提醒">
      {sessionNeedsAction && (
        <button
          type="button"
          className="today-attention-chip today-attention-chip--danger"
          onClick={onOpenStatus}
          disabled={!onOpenStatus}
        >
          <UiIcon name="shield-alert" size={13} />
          <span>{workSummary.session_message || "邮箱会话需重新认证"}</span>
          {onOpenStatus && <span className="today-attention-chip__cta">查看状态</span>}
        </button>
      )}
      {failedJobs > 0 && (
        <button
          type="button"
          className="today-attention-chip today-attention-chip--danger"
          onClick={onOpenStatus}
          disabled={!onOpenStatus}
        >
          <UiIcon name="alert-triangle" size={13} />
          <span>同步任务异常 {failedJobs} 次</span>
          {onOpenStatus && <span className="today-attention-chip__cta">排查</span>}
        </button>
      )}
      {awaitingDrafts > 0 && (
        <button
          type="button"
          className="today-attention-chip today-attention-chip--warning"
          onClick={() => onNavigateMailDrafts?.("awaiting")}
          disabled={!onNavigateMailDrafts}
        >
          <UiIcon name="file-text" size={13} />
          <span>待审批草稿 {awaitingDrafts} 封</span>
          {onNavigateMailDrafts && <span className="today-attention-chip__cta">去放行</span>}
        </button>
      )}
      {unverifiedDeliveries > 0 && (
        <button
          type="button"
          className="today-attention-chip today-attention-chip--warning"
          onClick={() => onNavigateMailDrafts?.(workSummary.unverified_target || "personal")}
          disabled={!onNavigateMailDrafts}
        >
          <UiIcon name="clock" size={13} />
          <span>投递待核验/失败 {unverifiedDeliveries} 封</span>
          {onNavigateMailDrafts && <span className="today-attention-chip__cta">核验</span>}
        </button>
      )}
    </div>
  );
}
