import { useState } from "react";
import type { ClassificationSuggestion } from "../types";
import type { HumanComposeSession } from "../workspace/types";
import { StandaloneDesktopStatusBanner } from "./StandaloneDesktopStatusBanner";
import { SideDrawer } from "./ui";
import { UiIcon } from "./ui/SvgIcon";
import { formatPriorityLabel } from "../utils/priority-labels";

export interface UnifiedBannerSlotProps {
  sessionExpired?: boolean;
  onSessionRelogin?: () => void;
  navigationError: string | null;
  onDismissNavigationError: () => void;
  unverifiedDeliveriesCount?: number;
  unverifiedTarget?: "personal" | "done" | "draft" | null;
  onNavigateUnverifiedDeliveries?: (target?: "personal" | "done" | "draft") => void;
  failedJobsCount?: number;
  onOpenFailedJobs?: () => void;
  sentLookup: { session: HumanComposeSession; loading: boolean } | null;
  showSentLookup: boolean;
  syncRunning: boolean;
  onSyncSent: () => void;
  onRetrySentLookup: (session: HumanComposeSession) => void;
  onDismissSentLookup: () => void;
  suggestions: ClassificationSuggestion[];
  onAcceptSuggestion: (suggestion: ClassificationSuggestion) => void;
  onRejectSuggestion: (suggestion: ClassificationSuggestion) => void;
}

/**
 * Single-slot banner arbitration above the main workspace:
 * P1: StandaloneDesktopStatusBanner (runtime/login/migration)
 * P2: navigationError
 * P2.2: sessionExpired (Coremail session expired, local cache still read-only)
 * P2.5a: unverifiedDeliveriesCount (sent_unverified / failed deliveries)
 * P2.5b: failedJobsCount (sync job failures)
 * P3: sentLookup (outbound view only)
 * P4: aggregated classification suggestions (opens SideDrawer for details)
 */
export function UnifiedBannerSlot({
  sessionExpired = false,
  onSessionRelogin,
  navigationError,
  onDismissNavigationError,
  unverifiedDeliveriesCount = 0,
  unverifiedTarget = null,
  onNavigateUnverifiedDeliveries,
  failedJobsCount = 0,
  onOpenFailedJobs,
  sentLookup,
  showSentLookup,
  syncRunning,
  onSyncSent,
  onRetrySentLookup,
  onDismissSentLookup,
  suggestions,
  onAcceptSuggestion,
  onRejectSuggestion,
}: UnifiedBannerSlotProps) {
  const [desktopBannerActive, setDesktopBannerActive] = useState(false);
  const [suggestionsDrawerOpen, setSuggestionsDrawerOpen] = useState(false);

  const normalizedUnverified = Math.max(0, Number(unverifiedDeliveriesCount) || 0);
  const normalizedFailedJobs = Math.max(0, Number(failedJobsCount) || 0);

  const hasP2 = Boolean(navigationError);
  const hasP2_2 = Boolean(sessionExpired);
  const hasP2_5a = normalizedUnverified > 0;
  const hasP2_5b = normalizedFailedJobs > 0;
  const hasP3 = showSentLookup && Boolean(sentLookup);
  const hasP4 = suggestions.length > 0;

  const activeCount = [desktopBannerActive, hasP2, hasP2_2, hasP2_5a, hasP2_5b, hasP3, hasP4].filter(Boolean).length;
  const queuedCount = Math.max(0, activeCount - 1);

  const showP2 = !desktopBannerActive && hasP2;
  const showP2_2 = !desktopBannerActive && !showP2 && hasP2_2;
  const showP2_5a = !desktopBannerActive && !showP2 && !showP2_2 && hasP2_5a;
  const showP2_5b = !desktopBannerActive && !showP2 && !showP2_2 && !showP2_5a && hasP2_5b;
  const showP3 = !desktopBannerActive && !showP2 && !showP2_2 && !showP2_5a && !showP2_5b && hasP3;
  const showP4 = !desktopBannerActive && !showP2 && !showP2_2 && !showP2_5a && !showP2_5b && !showP3 && hasP4;

  const queueBadge = queuedCount > 0 ? (
    <span
      className="zy-unified-banner__queue-badge"
      data-testid="banner-queue-badge"
      title={`另有 ${queuedCount} 条待处理提示`}
    >
      +{queuedCount}
    </span>
  ) : null;

  return (
    <>
      <StandaloneDesktopStatusBanner onActiveChange={setDesktopBannerActive} />

      {showP2 && navigationError && (
        <section className="mail-journey-notice mail-journey-notice--warning" role="status" data-testid="navigation-error">
          <div className="mail-journey-notice__copy">
            <strong>未能完成导航</strong>
            <span>{navigationError}</span>
          </div>
          <div className="mail-journey-notice__actions">
            {queueBadge}
            <button type="button" className="btn btn-ghost btn-sm" onClick={onDismissNavigationError}>
              关闭提示
            </button>
          </div>
        </section>
      )}

      {showP2_2 && (
        <section
          className="zy-unified-banner zy-unified-banner--warning"
          role="status"
          data-testid="session-expired-banner"
        >
          <span className="zy-unified-banner__message">
            <UiIcon name="alert-triangle" size={14} />
            <strong>Coremail 会话已过期 · 点击重新登录</strong>
            <span className="zy-unified-banner__sub">本地缓存仍可只读浏览</span>
          </span>
          <div className="zy-unified-banner__actions">
            {queueBadge}
            {onSessionRelogin && (
              <button
                type="button"
                className="btn btn-xs btn-tint-amber"
                data-testid="session-expired-relogin-btn"
                onClick={onSessionRelogin}
              >
                重新登录
              </button>
            )}
          </div>
        </section>
      )}

      {showP2_5a && (
        <section
          className="zy-unified-banner zy-unified-banner--warning"
          role="status"
          data-testid="unverified-deliveries-banner"
        >
          <span className="zy-unified-banner__message">
            <UiIcon name="clock" size={14} />
            <strong>投递待核验/失败 {normalizedUnverified} 封</strong>
            <span>· 结果待核对，绝不自动重发</span>
          </span>
          <div className="zy-unified-banner__actions">
            {queueBadge}
            {onNavigateUnverifiedDeliveries && (
              <button
                type="button"
                className="btn btn-xs btn-tint-amber"
                onClick={() => onNavigateUnverifiedDeliveries(unverifiedTarget || "personal")}
              >
                前往核验 →
              </button>
            )}
          </div>
        </section>
      )}

      {showP2_5b && (
        <section
          className="zy-unified-banner zy-unified-banner--danger"
          role="status"
          data-testid="failed-jobs-banner"
        >
          <span className="zy-unified-banner__message">
            <UiIcon name="alert-triangle" size={14} />
            <strong>同步任务异常 {normalizedFailedJobs} 次</strong>
          </span>
          <div className="zy-unified-banner__actions">
            {queueBadge}
            {onOpenFailedJobs && (
              <button
                type="button"
                className="btn btn-xs btn-secondary"
                onClick={onOpenFailedJobs}
              >
                查看状态 →
              </button>
            )}
          </div>
        </section>
      )}

      {showP3 && sentLookup && (
        <section className="mail-journey-notice" aria-live="polite" aria-busy={sentLookup.loading}>
          <div className="mail-journey-notice__copy" role="status">
            <strong>{sentLookup.loading ? "正在定位本次投递…" : "暂时无法定位到已发送邮件"}</strong>
            {!sentLookup.loading && <span>发送记录已保留。可同步发件箱后重试定位，无需再次发送。</span>}
          </div>
          <div className="mail-journey-notice__actions">
            {queueBadge}
            {!sentLookup.loading && (
              <>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={onSyncSent}
                  disabled={syncRunning}
                >
                  同步发件箱
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => onRetrySentLookup(sentLookup.session)}
                >
                  重试定位
                </button>
              </>
            )}
            <button type="button" className="btn btn-ghost btn-sm" onClick={onDismissSentLookup}>
              关闭提示
            </button>
          </div>
        </section>
      )}

      {showP4 && (
        <div className="app-notice app-notice--warning" role="status" data-testid="suggestions-summary-banner">
          <span>
            <UiIcon name="lightbulb" size={14} />{" "}
            <strong>规则反哺建议</strong>：有 {suggestions.length} 条待处理的发件人优先级规则建议。
          </span>
          <div className="app-notice__actions">
            {queueBadge}
            <button
              type="button"
              className="btn btn-xs btn-tint-amber"
              onClick={() => setSuggestionsDrawerOpen(true)}
            >
              查看全部
            </button>
          </div>
        </div>
      )}

      <SideDrawer
        open={suggestionsDrawerOpen && suggestions.length > 0}
        title="优先级规则反哺建议"
        subtitle={`共 ${suggestions.length} 条基于手动纠错生成的建议`}
        onClose={() => setSuggestionsDrawerOpen(false)}
      >
        <div className="app-notice--stacked">
          {suggestions.map((s) => (
            <div key={s.id} className="app-notice__row">
              <span>
                <UiIcon name="lightbulb" size={14} /> 检测到发件人 <code>{s.pattern}</code> 已累计{" "}
                {s.evidence_count} 次手动纠错，建议规则设定为 <strong>{formatPriorityLabel(s.proposed_level)}</strong>。
              </span>
              <div className="app-notice__actions">
                <button
                  type="button"
                  onClick={() => onAcceptSuggestion(s)}
                  className="btn btn-xs btn-tint-amber"
                >
                  采纳规则 (写入配置)
                </button>
                <button
                  type="button"
                  onClick={() => onRejectSuggestion(s)}
                  className="btn btn-xs btn-secondary"
                >
                  忽略
                </button>
              </div>
            </div>
          ))}
        </div>
      </SideDrawer>
    </>
  );
}
