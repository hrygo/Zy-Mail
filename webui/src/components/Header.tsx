import React from "react";
import { createPortal } from "react-dom";
import { getTauriCurrentWindow, resolveDesktopPlatform, type EmbedMode } from "../embed-mode";
import { Dashboard, Health } from "../types";
import { type UpdateBadgeKind } from "../update/update-presentation";
import { GlobalMailSearch, GlobalMailSearchProps } from "./GlobalMailSearch";

export type HeaderUpdateBadge = {
  kind: UpdateBadgeKind;
  version?: string | null;
  statusLabel?: string;
  progressPercent?: number;
  attentionId?: string;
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
  onOpenCommandPalette?: () => void;
  syncRunning: boolean;
  activeJobType?: "fetch" | "fetchSent" | null;
  updateBadge?: HeaderUpdateBadge | null;
  updateOpen?: boolean;
  search?: GlobalMailSearchProps;
  sidebarCollapsed?: boolean;
  disableSidebarCollapse?: boolean;
  onToggleSidebar?: () => void;
  leadingSlotRef?: React.Ref<HTMLDivElement>;
  trailingSlotRef?: React.Ref<HTMLDivElement>;
}

export function Header({
  embedMode = "web",
  health = null,
  error = null,
  dashboard,
  onSync,
  onOpenJobs,
  onOpenStatus,
  onOpenOnboarding,
  onOpenCommandPalette,
  syncRunning,
  activeJobType = null,
  search,
  sidebarCollapsed = false,
  disableSidebarCollapse = false,
  onToggleSidebar,
  leadingSlotRef,
  trailingSlotRef,
}: HeaderProps) {
  const byDirection = dashboard?.byDirection || [];
  const inboundCnt = byDirection.find((item) => item.direction === "inbound")?.cnt ?? "—";
  const outboundCnt = byDirection.find((item) => item.direction === "outbound")?.cnt ?? "—";
  const totalCnt = dashboard?.total ?? "—";

  const [syncMenuOpen, setSyncMenuOpen] = React.useState(false);
  const [windowMaximized, setWindowMaximized] = React.useState(false);
  const syncMenuRef = React.useRef<HTMLDivElement | null>(null);
  const syncDropdownRef = React.useRef<HTMLDivElement | null>(null);
  const syncCaretRef = React.useRef<HTMLButtonElement | null>(null);

  const isDesktop = embedMode === "desktop";
  const desktopPlatform = isDesktop ? resolveDesktopPlatform() : "other";
  const isMacDesktop = isDesktop && desktopPlatform === "macos";
  const showWindowsCaptions = isDesktop && desktopPlatform === "windows";
  const showMacCollapsedExpand = isMacDesktop && sidebarCollapsed && Boolean(onToggleSidebar);

  const updateSyncMenuPosition = React.useCallback(() => {
    const anchor = syncMenuRef.current;
    if (!anchor || typeof window === "undefined") return;
    const rect = anchor.getBoundingClientRect();
    const minMargin = 8;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const estimatedWidth = 228;
    const estimatedHeight = 160;
    const rawRight = Math.max(minMargin, vw - rect.right);
    const maxRight = Math.max(minMargin, vw - estimatedWidth - minMargin);
    const right = Math.min(rawRight, maxRight);
    const belowTop = rect.bottom + 6;
    const top =
      belowTop + estimatedHeight <= vh - minMargin
        ? belowTop
        : Math.max(minMargin, rect.top - estimatedHeight - 6);
    const dropdown = syncDropdownRef.current;
    if (dropdown) {
      dropdown.style.top = `${Math.round(top)}px`;
      dropdown.style.right = `${Math.round(right)}px`;
    }
  }, []);

  React.useLayoutEffect(() => {
    if (!syncMenuOpen) return;
    updateSyncMenuPosition();
  }, [syncMenuOpen, updateSyncMenuPosition]);

  React.useEffect(() => {
    if (!syncMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (syncMenuRef.current?.contains(target) || syncDropdownRef.current?.contains(target)) {
        return;
      }
      setSyncMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setSyncMenuOpen(false);
        syncCaretRef.current?.focus({ preventScroll: true });
      }
    };
    const onViewportChange = () => updateSyncMenuPosition();
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
    };
  }, [syncMenuOpen, updateSyncMenuPosition]);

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
    if (target?.closest("button, a, input, select, textarea, [role='button'], [role='menu'], [role='tablist'], .global-mail-search")) {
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

  const syncTitle = `立即同步收件箱（总计 ${totalCnt} · 收件 ${inboundCnt} · 发件 ${outboundCnt}）`;

  return (
    <header
      className="zymail-header"
      data-window-drag={isDesktop ? "true" : undefined}
      data-tauri-drag-region={isDesktop ? "" : undefined}
      onDoubleClick={handleHeaderDoubleClick}
    >
      <div className="zymail-header__leading">
        {showMacCollapsedExpand && onToggleSidebar && (
          <button
            type="button"
            disabled={disableSidebarCollapse}
            onClick={onToggleSidebar}
            aria-expanded={false}
            aria-label="展开导航"
            title="展开导航"
            className="btn btn-icon btn-ghost sidebar-nav__collapse zymail-header__sidebar-expand"
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect width="18" height="18" x="3" y="3" rx="3" />
              <path d="M9 3v18" />
              <path d="m14 9 3 3-3 3" />
            </svg>
          </button>
        )}
        <div className="zymail-header__view-leading" ref={leadingSlotRef} />
      </div>

      <div
        className="zymail-header__drag-spacer"
        data-window-drag={isDesktop ? "true" : undefined}
        data-tauri-drag-region={isDesktop ? "" : undefined}
        aria-hidden="true"
      />

      {search && (
        <div className="zymail-header__search-slot">
          <GlobalMailSearch
            {...search}
            onOpenCommandPalette={search.onOpenCommandPalette ?? onOpenCommandPalette}
            compact
          />
        </div>
      )}

      <div
        className="zymail-header__drag-spacer zymail-header__drag-spacer--trailing"
        data-window-drag={isDesktop ? "true" : undefined}
        data-tauri-drag-region={isDesktop ? "" : undefined}
        aria-hidden="true"
      />

      <div className="zymail-header__right">
        {health?.sessionState === "needs_action" && (
          <button
            type="button"
            className="btn btn-xs zymail-header__session-alert"
            onClick={onOpenStatus}
            disabled={!onOpenStatus}
            title="邮箱会话已过期，点击查看状态并重新登录"
            aria-label="Coremail 待重登，点击查看状态"
          >
            <span className="zymail-header__session-alert-dot" aria-hidden="true" />
            <span>Coremail 待重登</span>
          </button>
        )}

        <div className="zymail-header__actions">
          <div className="zymail-header__sync-compact zymail-header__sync-popover-wrap" ref={syncMenuRef}>
            <button
              type="button"
              onClick={() => onSync("fetch")}
              disabled={syncRunning}
              className={`btn btn-sm zymail-header__sync-compact-main${syncRunning ? " zymail-header__btn--active" : ""}`}
              title={syncTitle}
              aria-label="同步收件"
            >
              {health && health.sessionState !== "needs_action" && !syncRunning && !error && (
                <span className="zymail-header__sync-dot" data-testid="header-sync-healthy-dot" aria-hidden="true" />
              )}
              <svg className={syncRunning ? "spin-icon" : undefined} width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                {syncRunning ? (
                  <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                ) : (
                  <>
                    <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                    <polyline points="21 3 21 9 15 9" />
                  </>
                )}
              </svg>
              <span className="zymail-header__sync-label">
                {syncRunning ? (activeJobType === "fetchSent" ? "发件同步中…" : "同步中…") : "同步"}
              </span>
            </button>
            <button
              ref={syncCaretRef}
              type="button"
              onClick={() => setSyncMenuOpen((open) => !open)}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setSyncMenuOpen(true);
                  window.requestAnimationFrame(() => {
                    syncDropdownRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus();
                  });
                }
              }}
              disabled={syncRunning}
              className="btn btn-sm zymail-header__sync-compact-caret"
              aria-haspopup="menu"
              aria-expanded={syncMenuOpen}
              aria-label="更多同步选项"
              title="查看邮件统计或选择同步方式"
            >
              <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m3 4.5 3 3 3-3" />
              </svg>
            </button>
            {syncMenuOpen &&
              (() => {
                const menuNode = (
                  <div
                    ref={syncDropdownRef}
                    className="zymail-header__sync-menu zymail-header__sync-menu--portal"
                    role="menu"
                    aria-label="同步选项"
                    onKeyDown={(event) => {
                      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
                      const items = Array.from(
                        event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
                      );
                      if (items.length === 0) return;
                      event.preventDefault();
                      event.stopPropagation();
                      const current = items.indexOf(document.activeElement as HTMLButtonElement);
                      const next =
                        event.key === "Home"
                          ? 0
                          : event.key === "End"
                            ? items.length - 1
                            : event.key === "ArrowDown"
                              ? (current + 1) % items.length
                              : current <= 0
                                ? items.length - 1
                                : current - 1;
                      items[next]?.focus();
                    }}
                  >
                    <div className="zymail-header__sync-metrics" aria-label="邮件数量统计">
                      <div className="zymail-header__sync-metric">
                        <span className="zymail-header__metric-label">总计</span>
                        <b className="zymail-header__metric-value">{totalCnt}</b>
                      </div>
                      <div className="zymail-header__sync-metric">
                        <span className="zymail-header__metric-label">收件</span>
                        <b className="zymail-header__metric-value zymail-header__metric-value--inbound">{inboundCnt}</b>
                      </div>
                      <div className="zymail-header__sync-metric">
                        <span className="zymail-header__metric-label">发件</span>
                        <b className="zymail-header__metric-value zymail-header__metric-value--outbound">{outboundCnt}</b>
                      </div>
                    </div>
                    <div className="zymail-header__sync-menu-divider" aria-hidden="true" />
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
                    {(onOpenStatus || onOpenJobs) && (
                      <>
                        <div className="zymail-header__sync-menu-divider" aria-hidden="true" />
                        {onOpenStatus && (
                          <button
                            type="button"
                            role="menuitem"
                            className="zymail-header__sync-menu-item"
                            onClick={() => {
                              setSyncMenuOpen(false);
                              onOpenStatus();
                            }}
                          >
                            账户与同步
                          </button>
                        )}
                        {onOpenJobs && (
                          <button
                            type="button"
                            role="menuitem"
                            className="zymail-header__sync-menu-item"
                            onClick={() => {
                              setSyncMenuOpen(false);
                              onOpenJobs();
                            }}
                          >
                            最近同步记录
                          </button>
                        )}
                      </>
                    )}
                  </div>
                );
                return typeof document !== "undefined" ? createPortal(menuNode, document.body) : menuNode;
              })()}
          </div>

          <div className="zymail-header__view-trailing" ref={trailingSlotRef} />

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
