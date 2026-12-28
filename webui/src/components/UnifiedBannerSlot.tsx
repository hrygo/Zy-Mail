import { useState } from "react";
import type { ClassificationSuggestion } from "../types";
import type { HumanComposeSession } from "../workspace/types";
import { StandaloneDesktopStatusBanner } from "./StandaloneDesktopStatusBanner";
import { SideDrawer } from "./ui";
import { UiIcon } from "./ui/SvgIcon";

export interface UnifiedBannerSlotProps {
  navigationError: string | null;
  onDismissNavigationError: () => void;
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
 * P3: sentLookup (outbound view only)
 * P4: aggregated classification suggestions (opens SideDrawer for details)
 */
export function UnifiedBannerSlot({
  navigationError,
  onDismissNavigationError,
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

  const hasP2 = Boolean(navigationError);
  const hasP3 = showSentLookup && Boolean(sentLookup);
  const hasP4 = suggestions.length > 0;

  const activeCount = [desktopBannerActive, hasP2, hasP3, hasP4].filter(Boolean).length;
  const queuedCount = Math.max(0, activeCount - 1);

  const showP2 = !desktopBannerActive && hasP2;
  const showP3 = !desktopBannerActive && !showP2 && hasP3;
  const showP4 = !desktopBannerActive && !showP2 && !showP3 && hasP4;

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
                {s.evidence_count} 次手动纠错，建议规则设定为 <strong>{s.proposed_level}</strong>。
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
