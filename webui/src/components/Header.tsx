import React from "react";
import { getTauriCurrentWindow, resolveDesktopPlatform, type EmbedMode } from "../embed-mode";
import { Dashboard, Health } from "../types";
import { APP_VERSION, formatDisplayVersion } from "../version";
import { type UpdateBadgeKind } from "../update/update-presentation";
import { GlobalMailSearch, GlobalMailSearchProps } from "./GlobalMailSearch";
import { BRAND_DISPLAY_NAME, BRAND_TAGLINE, splitBrandDisplayName } from "../brand";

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
  onNavigateHome?: () => void;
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
  onNavigateHome,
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
  const [syncMenuOpen, setSyncMenuOpen] = React.useState(false);
  const [windowMaximized, setWindowMaximized] = React.useState(false);
  const syncMenuRef = React.useRef<HTMLDivElement | null>(null);

  const isDesktop = embedMode === "desktop";
  const desktopPlatform = isDesktop ? resolveDesktopPlatform() : "other";
  const showWindowsCaptions = isDesktop && desktopPlatform === "windows";
  const brandParts = React.useMemo(() => splitBrandDisplayName(BRAND_DISPLAY_NAME), []);
  const brandHomeTitle = `${BRAND_DISPLAY_NAME} · ${BRAND_TAGLINE}（返回今日聚焦）`;

  React.useEffect(() => {
    if (!attentionId) setPulseCandidate(undefined);
    else if (attentionId !== lastAttentionId.current) {
      lastAttentionId.current = attentionId;
      setPulseCandidate(attentionId);
    }
  }, [attentionId]);

  React.useEffect(() => {
    if (!syncMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (syncMenuRef.current && !syncMenuRef.current.contains(event.target as Node)) {
        setSyncMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSyncMenuOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [syncMenuOpen]);

  React.useEffect(() => {
    if (!showWindowsCaptions) return;
    const handleMaximized = (event: Event) => {
      setWindowMaximized(Boolean((event as CustomEvent<boolean>).detail));
    };
    window.addEventListener("zymail:window-maximized", handleMaximized);
    const win = getTauriCurrentWindow();
    if (win?.isMaximized) {
      void win.isMaximized().then(setWindowMaximized).catch(() => {});
    }
    return () => window.removeEventListener("zymail:window-maximized", handleMaximized);
  }, [showWindowsCaptions]);

  const handleHeaderDoubleClick = (event: React.MouseEvent<HTMLElement>) => {
    if (!isDesktop) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, a, input, select, textarea, [role='button'], [role='menu'], .global-mail-search")) {
      return;
    }
    const win = getTauriCurrentWindow();
    if (win?.toggleMaximize) {
      void win.toggleMaximize().catch(() => {});
    }
  };

  const handleMinimize = () => {
    void getTauriCurrentWindow()?.minimize?.().catch(() => {});
  };

  const handleToggleMaximize = () => {
    void getTauriCurrentWindow()?.toggleMaximize?.().catch(() => {});
  };

  const handleClose = () => {
    void getTauriCurrentWindow()?.close?.().catch(() => {});
  };

  const showPulse = attentionId && pulseCandidate === attentionId;

  const brandTitleContent = (
    <>
      <span className="brand-banner-silver__title-primary">{brandParts.primary}</span>
      {brandParts.accent && (
        <span className="brand-banner-silver__title-accent">{brandParts.accent}</span>
      )}
    </>
  );

  return (
    <header
      className="zymail-header"
      data-window-drag={isDesktop ? "true" : undefined}
      data-tauri-drag-region={isDesktop ? "" : undefined}
      onDoubleClick={handleHeaderDoubleClick}
    >
      {/* Brand identity sits seamlessly on the unified toolbar surface; the mascot & accent wordmark anchor product identity. */}
      <div
        className="brand-banner-silver"
        data-update-state={updateBadge?.kind}
        data-update-open={updateOpen ? "true" : undefined}
        data-syncing={syncRunning ? "true" : undefined}
      >
        <div className="brand-banner-silver__identity">
          {onNavigateHome ? (
            <button
              type="button"
              className="brand-banner-silver__icon-btn"
              onClick={onNavigateHome}
              title={brandHomeTitle}
              aria-label={`${BRAND_DISPLAY_NAME}，返回今日聚焦`}
            >
              <span className="brand-banner-silver__icon-wrap">
                <img
                  src="/zymail-mail-icon.png"
                  alt=""
                  width={30}
                  height={30}
                  className="brand-banner-silver__mail-icon"
                />
              </span>
            </button>
          ) : (
            <div className="brand-banner-silver__icon-wrap" title={`${BRAND_DISPLAY_NAME} · ${BRAND_TAGLINE}`}>
              <img
                src="/zymail-mail-icon.png"
                alt={BRAND_DISPLAY_NAME}
                width={30}
                height={30}
                className="brand-banner-silver__mail-icon"
              />
            </div>
          )}

          <div className="brand-banner-silver__wordmark">
            <div className="brand-banner-silver__title-row">
              <h1 className="brand-banner-silver__title">
                {onNavigateHome ? (
                  <button
                    type="button"
                    className="brand-banner-silver__title-btn"
                    onClick={onNavigateHome}
                    title={brandHomeTitle}
                  >
                    {brandTitleContent}
                  </button>
                ) : (
                  brandTitleContent
                )}
              </h1>
            </div>

            <div className="brand-banner-silver__meta-row">
              <span className="brand-banner-silver__subtitle">{BRAND_TAGLINE}</span>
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
                        width="10"
                        height="10"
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
                      width="10"
                      height="10"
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
            </div>
          </div>
        </div>
        <span className="brand-banner-silver__divider" aria-hidden="true" />
        <span className="sr-only" role="status">{showPulse ? `软件更新，${updateDetail}` : ""}</span>
      </div>

      {search && (
        <div className="zymail-header__search-slot">
          <GlobalMailSearch {...search} />
        </div>
      )}

      {/* Quiet metrics & native toolbar actions */}
      <div className="zymail-header__actions">
        <div className="zymail-header__metrics" aria-label="邮件数量统计">
          <span className="zymail-header__metric" title={`总计 ${dashboard?.total ?? "—"} 封（收件 ${inboundCnt} · 发件 ${outboundCnt}）`}>
            <span className="zymail-header__metric-label">总计</span>{" "}
            <b className="zymail-header__metric-value">{dashboard?.total ?? "—"}</b>
          </span>
          <span className="zymail-header__metric-separator" aria-hidden="true" />
          <span className="zymail-header__metric">
            <span className="zymail-header__metric-label">收件</span>{" "}
            <b className="zymail-header__metric-value zymail-header__metric-value--inbound">{inboundCnt}</b>
          </span>
          <span className="zymail-header__metric-separator" aria-hidden="true" />
          <span className="zymail-header__metric">
            <span className="zymail-header__metric-label">发件</span>{" "}
            <b className="zymail-header__metric-value zymail-header__metric-value--outbound">{outboundCnt}</b>
          </span>
        </div>

        <div className="zymail-header__sync-actions">
          <div className="zymail-header__sync-group" role="group" aria-label="邮件增量同步操作">
            <button
              type="button"
              onClick={() => onSync("fetch")}
              disabled={syncRunning}
              className={`btn btn-sm zymail-header__btn zymail-header__btn--sync-inbound${syncRunning && activeJobType === "fetch" ? " zymail-header__btn--active" : ""}`}
              title="立即同步收件箱（增量抓取最新邮件）"
              aria-label="同步收件"
            >
              {syncRunning && activeJobType === "fetch" ? (
                <svg className="spin-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                </svg>
              ) : (
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 4v12" />
                  <path d="m7.5 11.5 4.5 4.5 4.5-4.5" />
                  <path d="M5 19.5h14" />
                </svg>
              )}
              <span>{syncRunning && activeJobType === "fetch" ? "同步中…" : "同步收件"}</span>
            </button>
            <span className="zymail-header__sync-divider" aria-hidden="true" />
            <button
              type="button"
              onClick={() => onSync("fetchSent")}
              disabled={syncRunning}
              className={`btn btn-sm zymail-header__btn zymail-header__btn--sync-outbound${syncRunning && activeJobType === "fetchSent" ? " zymail-header__btn--active" : ""}`}
              title="立即同步发件箱（增量抓取已发送邮件）"
              aria-label="同步发件"
            >
              {syncRunning && activeJobType === "fetchSent" ? (
                <svg className="spin-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                </svg>
              ) : (
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 16V4" />
                  <path d="m7.5 8.5 4.5-4.5 4.5 4.5" />
                  <path d="M5 19.5h14" />
                </svg>
              )}
              <span>{syncRunning && activeJobType === "fetchSent" ? "同步中…" : "同步发件"}</span>
            </button>
          </div>

          <div className="zymail-header__sync-compact" ref={syncMenuRef}>
            <button
              type="button"
              onClick={() => onSync("fetch")}
              disabled={syncRunning}
              className={`btn btn-sm zymail-header__sync-compact-main${syncRunning ? " zymail-header__btn--active" : ""}`}
              title={`立即同步收件箱（总计 ${dashboard?.total ?? "—"} 封）`}
              aria-label="同步收件"
            >
              <svg className={syncRunning ? "spin-icon" : undefined} width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                {syncRunning ? (
                  <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                ) : (
                  <>
                    <path d="M12 4v12" />
                    <path d="m7.5 11.5 4.5 4.5 4.5-4.5" />
                    <path d="M5 19.5h14" />
                  </>
                )}
              </svg>
            </button>
            <button
              type="button"
              onClick={() => setSyncMenuOpen((open) => !open)}
              disabled={syncRunning}
              className="btn btn-sm zymail-header__sync-compact-caret"
              aria-haspopup="menu"
              aria-expanded={syncMenuOpen}
              aria-label="更多同步选项"
              title="选择同步收件或发件"
            >
              <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m3 4.5 3 3 3-3" />
              </svg>
            </button>
            {syncMenuOpen && (
              <div className="zymail-header__sync-menu" role="menu" aria-label="同步选项">
                <button
                  type="button"
                  role="menuitem"
                  className="zymail-header__sync-menu-item"
                  onClick={() => {
                    setSyncMenuOpen(false);
                    onSync("fetch");
                  }}
                >
                  同步收件箱
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="zymail-header__sync-menu-item"
                  onClick={() => {
                    setSyncMenuOpen(false);
                    onSync("fetchSent");
                  }}
                >
                  同步发件箱
                </button>
              </div>
            )}
          </div>

          {onOpenOnboarding && (
            <button
              type="button"
              onClick={onOpenOnboarding}
              className="btn btn-sm zymail-header__btn zymail-header__btn--onboarding"
              title="查看职场办公上手指南与工作流"
              aria-label="职场办公上手指南"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="9.25" />
                <path d="M9.4 9.25a2.65 2.65 0 0 1 5.15.88c0 1.75-2.55 2.32-2.55 3.62" />
                <circle cx="12" cy="17" r="0.6" fill="currentColor" stroke="none" />
              </svg>
              <span>指南</span>
            </button>
          )}
        </div>
      </div>

      {showWindowsCaptions && (
        <div className="zymail-header__window-controls" role="group" aria-label="窗口控制">
          <button
            type="button"
            className="zymail-win-caption-btn"
            onClick={handleMinimize}
            aria-label="最小化"
            title="最小化"
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
              <path d="M1 5h8" />
            </svg>
          </button>
          <button
            type="button"
            className="zymail-win-caption-btn zymail-win-caption-btn--maximize"
            onClick={handleToggleMaximize}
            aria-label={windowMaximized ? "还原" : "最大化"}
            title={windowMaximized ? "还原" : "最大化"}
          >
            {windowMaximized ? (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
                <path d="M2.5 3.5h5v5h-5z" />
                <path d="M4 3.5V2h4.5v4.5H7.5" />
              </svg>
            ) : (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true">
                <rect x="1.5" y="1.5" width="7" height="7" />
              </svg>
            )}
          </button>
          <button
            type="button"
            className="zymail-win-caption-btn zymail-win-caption-btn--close"
            onClick={handleClose}
            aria-label="关闭"
            title="关闭"
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.1" aria-hidden="true">
              <path d="M1.5 1.5 8.5 8.5M8.5 1.5 1.5 8.5" />
            </svg>
          </button>
        </div>
      )}
    </header>
  );
}
