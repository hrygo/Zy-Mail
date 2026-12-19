import React from "react";
import type { EmbedMode } from "../embed-mode";
import { Dashboard, Health } from "../types";
import { APP_VERSION, formatDisplayVersion } from "../version";
import { type UpdateBadgeKind } from "../update/update-presentation";
import { GlobalMailSearch, GlobalMailSearchProps } from "./GlobalMailSearch";

export type HeaderUpdateBadge = {
  kind: UpdateBadgeKind;
  version?: string | null;
  statusLabel?: string;
  progressPercent?: number;
  attentionId?: string;
};

const updateAttentionIcon = "M6 4v2.5M6 8.5h.01M11 6A5 5 0 1 1 1 6a5 5 0 0 1 10 0Z";
const idleUpdateIcon = "M2.25 6a3.75 3.75 0 0 1 6.6-2.4M9.75 6a3.75 3.75 0 0 1-6.6 2.4M9 1.85v1.85H7.15M3 10.15V8.3h1.85";
const versionStates: Record<UpdateBadgeKind, { label: string; shortLabel: string; icon: string; spin?: boolean }> = {
  checking: { label: "正在检查更新", shortLabel: "检查中", icon: "M10.5 6a4.5 4.5 0 1 1-1.32-3.18", spin: true },
  available: { label: "有新版本", shortLabel: "有新版", icon: "M6 10V2.5M2.75 5.75 6 2.5l3.25 3.25" },
  running: { label: "更新中", shortLabel: "更新中", icon: "M10.5 6a4.5 4.5 0 1 1-1.32-3.18", spin: true },
  resumable: { label: "待继续", shortLabel: "待继续", icon: updateAttentionIcon },
  ready: { label: "待刷新", shortLabel: "待刷新", icon: "m2 6.25 2.75 2.5 5.25-5.5" },
  unavailable: { label: "待检查", shortLabel: "待检查", icon: "M9.75 5.25a3.75 3.75 0 1 1-3.75-3h3m0 0v3" },
  migration: { label: "目标版本待迁移", shortLabel: "待迁移", icon: updateAttentionIcon },
  needs_support: { label: "需协助", shortLabel: "需协助", icon: updateAttentionIcon },
};

interface HeaderProps {
  embedMode?: EmbedMode;
  health?: Health | null;
  error?: string | null;
  dashboard: Dashboard | null;
  onSync: (type: "fetch" | "fetchSent") => void;
  onOpenJobs?: () => void;
  onOpenStatus?: () => void;
  onOpenUpdate?: React.MouseEventHandler<HTMLButtonElement>;
  onOpenOnboarding?: () => void;
  syncRunning: boolean;
  activeJobType?: "fetch" | "fetchSent" | null;
  updateBadge?: HeaderUpdateBadge | null;
  updateOpen?: boolean;
  search?: GlobalMailSearchProps;
}

export function Header({
  embedMode = "web",
  dashboard,
  onSync,
  onOpenUpdate,
  onOpenOnboarding,
  syncRunning,
  activeJobType = null,
  updateBadge = null,
  updateOpen = false,
  search,
}: HeaderProps) {
  const byDirection = dashboard?.byDirection || [];
  const inboundCnt = byDirection.find((item) => item.direction === "inbound")?.cnt ?? "—";
  const outboundCnt = byDirection.find((item) => item.direction === "outbound")?.cnt ?? "—";
  const versionState = updateBadge ? versionStates[updateBadge.kind] : null;
  const visibleStatusLabel = versionState ? (updateBadge?.statusLabel || versionState.shortLabel) : null;
  const baseDetail = [versionState?.label, formatDisplayVersion(updateBadge?.version)].filter(Boolean).join(" ");
  const updateDetail = updateBadge?.kind === "running" && updateBadge.statusLabel && updateBadge.statusLabel !== "更新中"
    ? `${baseDetail}（${updateBadge.statusLabel}）`
    : baseDetail;
  const updateLabel = [`软件更新，当前版本 ${APP_VERSION}`, updateDetail].filter(Boolean).join("，");
  const progressPercent = updateBadge?.kind === "running"
    && typeof updateBadge.progressPercent === "number"
    && Number.isFinite(updateBadge.progressPercent)
    ? Math.min(100, Math.max(0, Math.round(updateBadge.progressPercent)))
    : undefined;
  const attentionId = updateBadge?.attentionId;
  const lastAttentionId = React.useRef<string | undefined>(undefined);
  const [pulseCandidate, setPulseCandidate] = React.useState<string>();

  React.useEffect(() => {
    if (!attentionId) setPulseCandidate(undefined);
    else if (attentionId !== lastAttentionId.current) {
      lastAttentionId.current = attentionId;
      setPulseCandidate(attentionId);
    }
  }, [attentionId]);

  const showPulse = attentionId && pulseCandidate === attentionId;

  return (
    <header
      className="zymail-header"
      data-window-drag={embedMode === "desktop" ? "true" : undefined}
    >
      {/* Brand title: 3D Dynamic Silver & Theme Blue Water Ripple Banner */}
      {embedMode !== "dsh" && (
      <div
        className="brand-banner-silver"
        data-update-state={updateBadge?.kind}
        data-update-open={updateOpen ? "true" : undefined}
      >
        <div className="brand-banner-silver__backdrop" aria-hidden="true">
          {/* Dynamic Silver-Blue Water Ripple Ambient SVG Waves */}
          <svg
            className="brand-banner-silver__waves-bg"
            viewBox="0 0 320 44"
            preserveAspectRatio="none"
          >
            <defs>
              {/* Wave 1: Sapphire to Liquid Silver */}
              <linearGradient id="silver-blue-wave-grad-1" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stopColor="#3b82f6" stopOpacity="0.38" />
                <stop offset="35%" stopColor="#93c5fd" stopOpacity="0.25" />
                <stop offset="70%" stopColor="#e2e8f0" stopOpacity="0.45" />
                <stop offset="100%" stopColor="#ffffff" stopOpacity="0.6" />
              </linearGradient>
              {/* Wave 2: Iridescent Platinum to Azure Glow */}
              <linearGradient id="silver-blue-wave-grad-2" x1="100%" y1="0%" x2="0%" y2="100%">
                <stop offset="0%" stopColor="#ffffff" stopOpacity="0.7" />
                <stop offset="40%" stopColor="#cbd5e1" stopOpacity="0.35" />
                <stop offset="75%" stopColor="#60a5fa" stopOpacity="0.28" />
                <stop offset="100%" stopColor="#1d4ed8" stopOpacity="0.2" />
              </linearGradient>
              {/* Wave 3: Subtle Translucent Ripple Highlight */}
              <linearGradient id="silver-blue-wave-grad-3" x1="0%" y1="50%" x2="100%" y2="50%">
                <stop offset="0%" stopColor="#bfdbfe" stopOpacity="0" />
                <stop offset="50%" stopColor="#ffffff" stopOpacity="0.5" />
                <stop offset="100%" stopColor="#93c5fd" stopOpacity="0" />
              </linearGradient>
            </defs>
            <path
              className="silver-wave-flow-1"
              d="M-30,22 C40,6 100,36 170,18 C240,2 300,32 370,16 L370,44 L-30,44 Z"
              fill="url(#silver-blue-wave-grad-1)"
            />
            <path
              className="silver-wave-flow-2"
              d="M-30,26 C35,38 95,10 165,28 C235,42 295,12 365,24 L365,44 L-30,44 Z"
              fill="url(#silver-blue-wave-grad-2)"
            />
            <path
              className="silver-wave-flow-3"
              d="M-30,18 C50,28 120,8 190,24 C260,38 320,16 380,26"
              fill="none"
              stroke="url(#silver-blue-wave-grad-3)"
              strokeWidth="1.5"
            />
          </svg>
        </div>

        <div className="brand-banner-silver__identity" title="Zy-Mail 本地邮件中心">
          {/* 3D Silver-Cobalt Liquid Metal Emblem with Concentric Water Ripples */}
          <div className="brand-banner-silver__icon-wrap">
            <svg className="brand-banner-silver__ripple-svg" viewBox="0 0 58 58" aria-hidden="true">
              <defs>
                <linearGradient id="silver-blue-ripple-stroke" x1="0%" y1="0%" x2="100%" y2="100%">
                  <stop offset="0%" stopColor="#e0f2fe" stopOpacity="0.55" />
                  <stop offset="45%" stopColor="#93c5fd" stopOpacity="0.4" />
                  <stop offset="80%" stopColor="#38bdf8" stopOpacity="0.25" />
                  <stop offset="100%" stopColor="#1e40af" stopOpacity="0.15" />
                </linearGradient>
              </defs>
              <circle cx="29" cy="29" r="28" className="silver-ripple-ring-1" vectorEffect="non-scaling-stroke" fill="none" stroke="url(#silver-blue-ripple-stroke)" />
              <circle cx="29" cy="29" r="28" className="silver-ripple-ring-2" vectorEffect="non-scaling-stroke" fill="none" stroke="url(#silver-blue-ripple-stroke)" />
              <circle cx="29" cy="29" r="28" className="silver-ripple-ring-3" vectorEffect="non-scaling-stroke" fill="none" stroke="url(#silver-blue-ripple-stroke)" />
            </svg>
            <div className="silver-shimmer-sweep" />
            <img
              src="/zymail-mail-icon.png"
              alt="Zy-Mail"
              width={24}
              height={24}
              className="brand-banner-silver__mail-icon"
            />
          </div>

          <div className="brand-banner-silver__wordmark">
            <h1 className="brand-banner-silver__title">
              Zy-Mail
            </h1>
            <span className="brand-banner-silver__subtitle">本地邮件中心</span>
          </div>
        </div>

        <span className="brand-banner-silver__divider" aria-hidden="true" />

        {embedMode !== "desktop" && onOpenUpdate ? (
          <button
            id="software-update-trigger"
            type="button"
            className="brand-banner-silver__version version-update-trigger"
            data-update-state={updateBadge?.kind}
            data-open={updateOpen ? "true" : undefined}
            aria-haspopup="dialog"
            aria-expanded={updateOpen}
            aria-label={updateLabel}
            title={updateDetail || "查看软件更新与版本信息"}
            onClick={onOpenUpdate}
          >
            <span className="version-update-trigger__version">{APP_VERSION}</span>
            {visibleStatusLabel && versionState ? (
              <span className="version-update-trigger__status">
                <svg
                  width="11"
                  height="11"
                  viewBox="0 0 12 12"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className={versionState.spin ? "version-update-trigger__icon spin-icon" : "version-update-trigger__icon"}
                  aria-hidden="true"
                >
                  <path d={versionState.icon} />
                </svg>
                <span className="version-update-trigger__status-label">{visibleStatusLabel}</span>
              </span>
            ) : (
              <svg
                width="11"
                height="11"
                viewBox="0 0 12 12"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="version-update-trigger__icon version-update-trigger__icon--idle"
                aria-hidden="true"
              >
                <path d={idleUpdateIcon} />
              </svg>
            )}
            {progressPercent !== undefined && (
              <progress
                className="version-update-trigger__progress"
                max={100}
                value={progressPercent}
                aria-hidden="true"
              />
            )}
            {showPulse && <span key={pulseCandidate} className="version-update-trigger__pulse" aria-hidden="true" />}
          </button>
        ) : (
          <span className="brand-banner-silver__version" aria-label={`版本 ${APP_VERSION}`}>{APP_VERSION}</span>
        )}
        <span className="sr-only" role="status">{showPulse ? `软件更新，${updateDetail}` : ""}</span>
      </div>
      )}

      {search && (
        <div className="zymail-header__search-slot">
          <GlobalMailSearch {...search} />
        </div>
      )}

      {/* Metrics & Sync Widgets in one compact row */}
      <div className="zymail-header__actions">
        {/* Metric stats with high contrast text */}
        <div className="zymail-header__metrics">
          <span className="zymail-header__metric">
            总计 <b className="zymail-header__metric-value">{dashboard?.total ?? "—"}</b>
          </span>
          <span className="zymail-header__metric-separator" aria-hidden="true">|</span>
          <span className="zymail-header__metric">
            收件 <b className="zymail-header__metric-value zymail-header__metric-value--inbound">{inboundCnt}</b>
          </span>
          <span className="zymail-header__metric-separator" aria-hidden="true">|</span>
          <span className="zymail-header__metric">
            发件 <b className="zymail-header__metric-value zymail-header__metric-value--outbound">{outboundCnt}</b>
          </span>
        </div>

        {/* Action buttons */}
        <div className="zymail-header__sync-actions">
          <div className="zymail-header__sync-group" role="group" aria-label="邮件增量同步操作">
            <button
              type="button"
              onClick={() => onSync("fetch")}
              disabled={syncRunning}
              className={`btn btn-sm zymail-header__btn zymail-header__btn--sync-inbound ${syncRunning && activeJobType === "fetch" ? "btn-tint-blue" : "btn-secondary"}`}
              title="立即同步收件箱（增量抓取最新邮件）"
              aria-label="同步收件"
            >
              {syncRunning && activeJobType === "fetch" ? (
                <svg className="spin-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
                  <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                </svg>
              ) : (
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                  <polyline points="7 10 12 15 17 10" />
                  <line x1="12" y1="15" x2="12" y2="3" />
                </svg>
              )}
              <span>{syncRunning && activeJobType === "fetch" ? "同步中…" : "同步收件"}</span>
            </button>
            <button
              type="button"
              onClick={() => onSync("fetchSent")}
              disabled={syncRunning}
              className={`btn btn-sm zymail-header__btn zymail-header__btn--sync-outbound ${syncRunning && activeJobType === "fetchSent" ? "btn-tint-blue" : "btn-secondary"}`}
              title="立即同步发件箱（增量抓取已发送邮件）"
              aria-label="同步发件"
            >
              {syncRunning && activeJobType === "fetchSent" ? (
                <svg className="spin-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
                  <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                </svg>
              ) : (
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="17 8 12 3 7 8" />
                  <line x1="12" y1="3" x2="12" y2="15" />
                </svg>
              )}
              <span>{syncRunning && activeJobType === "fetchSent" ? "同步中…" : "同步发件"}</span>
            </button>
          </div>
          {onOpenOnboarding && (
            <button
              type="button"
              onClick={onOpenOnboarding}
              className="btn btn-sm btn-secondary zymail-header__btn zymail-header__btn--onboarding"
              title="查看职场办公上手指南与工作流"
              aria-label="职场办公上手指南"
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                <circle cx="12" cy="12" r="10" />
                <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
                <line x1="12" y1="17" x2="12.01" y2="17" />
              </svg>
              <span>指南</span>
            </button>
          )}
        </div>
      </div>
    </header>
  );
}
