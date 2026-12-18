import React from "react";
import { Dashboard, Health } from "../types";
import { RelativeTime } from "./SyncStatusWidget";

interface SidebarProps {
  view: "today" | "mail" | "compose" | "search" | "mail-drafts" | "actions" | "jobs" | "priority-rules" | "protected-recipients" | "service-status" | "knowledge-workbench";
  folder: "inbound" | "outbound";
  triageFilter?: string;
  dashboard: Dashboard | null;
  health?: Health | null;
  error?: string | null;
  syncRunning?: boolean;
  activeJobType?: "fetch" | "fetchSent" | null;
  isCollapsed?: boolean;
  disableCollapse?: boolean;
  onToggleCollapse?: () => void;
  onSync?: (type: "fetch" | "fetchSent") => void;
  onOpenStatus?: () => void;
  onNavigateToday: () => void;
  onNavigateMail: (folder: "inbound" | "outbound") => void;
  onNavigateSpam?: () => void;
  onNavigateCompose: () => void;
  onNavigateMailDrafts: () => void;
  onNavigateActions: () => void;
  onNavigatePriorityRules: () => void;
  onNavigateProtectedRecipients: () => void;
  onNavigateJobs: () => void;
  onNavigateWorkspace: () => void;
}

export function Sidebar({
  view,
  folder,
  triageFilter,
  dashboard,
  health = null,
  error = null,
  syncRunning = false,
  isCollapsed = false,
  disableCollapse = false,
  onToggleCollapse,
  onSync,
  onOpenStatus,
  onNavigateToday,
  onNavigateMail,
  onNavigateSpam,
  onNavigateCompose,
  onNavigateMailDrafts,
  onNavigateActions,
  onNavigatePriorityRules,
  onNavigateProtectedRecipients,
  onNavigateJobs,
  onNavigateWorkspace,
}: SidebarProps) {
  const byDirection = dashboard?.byDirection || [];
  const inboundItem = byDirection.find((item) => item.direction === "inbound");
  const outboundItem = byDirection.find((item) => item.direction === "outbound");
  const inboundUnread = inboundItem?.unread_cnt ?? (dashboard?.unreadTotal ?? 0);
  const outboundUnread = outboundItem?.unread_cnt ?? 0;
  const spamTotal = dashboard?.spamCount ?? 0;
  const spamUnread = dashboard?.spamUnread ?? 0;
  const awaitingDrafts = dashboard?.awaitingDraftsCount ?? 0;
  const todayFocusCount = dashboard?.todayFocusCount ?? 0;
  const todayOverdueCount = dashboard?.todayOverdueCount ?? 0;
  // Dashboard draftsCount mixes only some proposal/session states. An explicitly
  // scoped approval badge is useful without presenting that partial sum as a total.
  const draftsLabel = awaitingDrafts > 0 ? `草稿箱，${awaitingDrafts} 封待确认` : "草稿箱";

  const isSpamActive = view === "mail" && folder === "inbound" && triageFilter === "spam";
  const isInboxActive = view === "mail" && folder === "inbound" && triageFilter !== "spam";
  const isSecondaryActive = isSpamActive || view === "priority-rules" || view === "protected-recipients" || view === "jobs" || view === "service-status";

  const inboundState = health?.sync?.inbound;
  const outboundState = health?.sync?.outbound;
  const lastSuccess = [inboundState?.last_success_at, outboundState?.last_success_at]
    .filter(Boolean)
    .sort()
    .pop();
  const mailboxSyncFailed = Boolean(inboundState?.failed || outboundState?.failed);
  const systemTone: "healthy" | "error" | "pending" =
    Boolean(error) || mailboxSyncFailed || health?.sessionState === "needs_action"
      ? "error"
      : syncRunning || !health || health?.sessionState === "stale" || health?.sessionState === "failed"
        ? "pending"
        : "healthy";
  const systemStatusLabel =
    systemTone === "healthy" ? "正常" : systemTone === "error" ? "异常" : "连接中";
  const systemStatusSummary =
    systemTone === "healthy"
      ? "服务正常"
      : error
        ? error
        : mailboxSyncFailed
          ? "同步异常"
          : health?.sessionState === "needs_action"
            ? "需要重新登录"
            : syncRunning
              ? "同步中…"
              : "连接中";
  const showSystemIndicator = Boolean(onOpenStatus || onSync);
  const showSyncBadge = syncRunning || mailboxSyncFailed || Boolean(lastSuccess);

  const [isMoreExpanded, setIsMoreExpanded] = React.useState(isSecondaryActive);
  const [isPopoverOpen, setIsPopoverOpen] = React.useState(false);
  const moreToggleRef = React.useRef<HTMLButtonElement | null>(null);

  React.useEffect(() => {
    if (isSecondaryActive) {
      setIsMoreExpanded(true);
    }
  }, [isSecondaryActive]);

  React.useEffect(() => {
    if (!isCollapsed) {
      setIsPopoverOpen(false);
    }
  }, [isCollapsed]);

  React.useEffect(() => {
    if (!isCollapsed || !isPopoverOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setIsPopoverOpen(false);
        moreToggleRef.current?.focus();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [isCollapsed, isPopoverOpen]);

  const getItemClassName = (active: boolean, isSecondary = false) =>
    `sidebar-nav__item${isSecondary ? " sidebar-nav__item--secondary" : ""}${active ? " sidebar-nav__item--active" : ""}${isCollapsed ? " sidebar-nav__item--collapsed" : ""}`;

  const renderSecondaryItems = (onItemClick?: () => void) => (
    <>
      {/* Group 1: Mail Governance */}
      <button
        type="button"
        onClick={() => {
          onNavigateSpam?.();
          onItemClick?.();
        }}
        className={getItemClassName(isSpamActive, true)}
        aria-current={isSpamActive ? "page" : undefined}
        title={isCollapsed ? `垃圾邮件${spamTotal > 0 ? ` (${spamTotal})` : ""}` : undefined}
      >
        <div className="sidebar-nav__item-content">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 6h18" />
            <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
            <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
            <line x1="10" y1="11" x2="10" y2="17" />
            <line x1="14" y1="11" x2="14" y2="17" />
          </svg>
          {(!isCollapsed || onItemClick) && <span>垃圾邮件</span>}
          {(!isCollapsed || onItemClick) && spamTotal > 0 && (
            <span className="sidebar-nav__badge sidebar-nav__badge--spam">{spamTotal}</span>
          )}
          {isCollapsed && !onItemClick && spamUnread > 0 && (
            <span className="sidebar-nav__unread-indicator sidebar-nav__unread-indicator--outbound" aria-hidden="true" title={`未读垃圾邮件 ${spamUnread} 封`} />
          )}
        </div>
      </button>

      {/* Priority rules */}
      <button
        type="button"
        onClick={() => {
          onNavigatePriorityRules();
          onItemClick?.();
        }}
        className={getItemClassName(view === "priority-rules", true)}
        aria-current={view === "priority-rules" ? "page" : undefined}
        title={isCollapsed ? "优先级规则" : undefined}
      >
        <div className="sidebar-nav__item-content">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <line x1="4" y1="21" x2="4" y2="14" />
            <line x1="4" y1="10" x2="4" y2="3" />
            <line x1="12" y1="21" x2="12" y2="12" />
            <line x1="12" y1="8" x2="12" y2="3" />
            <line x1="20" y1="21" x2="20" y2="16" />
            <line x1="20" y1="12" x2="20" y2="3" />
            <line x1="1" y1="14" x2="7" y2="14" />
            <line x1="9" y1="8" x2="15" y2="8" />
            <line x1="17" y1="16" x2="23" y2="16" />
          </svg>
          {(!isCollapsed || onItemClick) && <span>优先级规则</span>}
        </div>
      </button>

      {/* Protected recipients */}
      <button
        type="button"
        onClick={() => {
          onNavigateProtectedRecipients();
          onItemClick?.();
        }}
        className={getItemClassName(view === "protected-recipients", true)}
        aria-current={view === "protected-recipients" ? "page" : undefined}
        title={isCollapsed ? "收件人保护" : undefined}
      >
        <div className="sidebar-nav__item-content">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
            <path d="m9 12 2 2 4-4" />
          </svg>
          {(!isCollapsed || onItemClick) && <span>收件人保护</span>}
        </div>
      </button>

      <div className="sidebar-hub__group-divider" aria-hidden="true" />

      {/* Group 2: Sync & System */}
      <button
        type="button"
        onClick={() => {
          onNavigateJobs();
          onItemClick?.();
        }}
        className={getItemClassName(view === "jobs", true)}
        aria-current={view === "jobs" ? "page" : undefined}
        title={isCollapsed ? "同步记录" : undefined}
      >
        <div className="sidebar-nav__item-content">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect width="20" height="14" x="2" y="3" rx="2" />
            <line x1="8" y1="21" x2="16" y2="21" />
            <line x1="12" y1="17" x2="12" y2="21" />
            <polyline points="7 9 10 12 7 15" />
            <line x1="12" y1="15" x2="17" y2="15" />
          </svg>
          {(!isCollapsed || onItemClick) && <span>同步记录</span>}
          {(!isCollapsed || onItemClick) && showSyncBadge && (
            <span
              className={`sidebar-nav__badge ${
                syncRunning
                  ? "sidebar-nav__badge--sync-running"
                  : mailboxSyncFailed
                    ? "sidebar-nav__badge--sync-error"
                    : "sidebar-nav__badge--sync-ok"
              }`}
            >
              {syncRunning ? "同步中…" : mailboxSyncFailed ? "异常" : <RelativeTime isoString={lastSuccess} />}
            </span>
          )}
        </div>
      </button>

      {onOpenStatus && (
        <button
          type="button"
          data-testid="sidebar-status-item"
          onClick={() => {
            onOpenStatus();
            onItemClick?.();
          }}
          className={getItemClassName(view === "service-status", true)}
          aria-current={view === "service-status" ? "page" : undefined}
          title={`${systemStatusSummary} · 点击查看系统各组件运行状态与数据流`}
        >
          <div className="sidebar-nav__item-content">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M22 12h-4l-3 9L9 3l-3 9H2" />
            </svg>
            {(!isCollapsed || onItemClick) && <span>服务状态</span>}
            {(!isCollapsed || onItemClick) && (
              <span className={`sidebar-nav__badge sidebar-nav__badge--status sidebar-nav__badge--status-${systemTone}`}>
                <span className="sidebar-nav__status-dot" aria-hidden="true" />
                {systemStatusLabel}
              </span>
            )}
          </div>
        </button>
      )}
    </>
  );

  return (
    <nav
      className="workspace-sidebar-nav"
      aria-label="主导航"
      data-collapsed={isCollapsed ? "true" : "false"}
    >
      <div>
        {/* Header & Toggle Button */}
        <div className="sidebar-nav__header">
          {!isCollapsed && (
            <span className="sidebar-nav__label">
              导航菜单
            </span>
          )}
          {onToggleCollapse && (
            <button
              type="button"
              disabled={disableCollapse}
              onClick={onToggleCollapse}
              aria-expanded={!isCollapsed}
              aria-label={isCollapsed ? "展开导航" : "折叠导航"}
              title={isCollapsed ? "展开导航" : "折叠导航"}
              className="btn btn-secondary sidebar-nav__collapse"
            >
              {isCollapsed ? (
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect width="18" height="18" x="3" y="3" rx="3" />
                  <path d="M9 3v18" />
                  <path d="m14 9 3 3-3 3" />
                </svg>
              ) : (
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect width="18" height="18" x="3" y="3" rx="3" />
                  <path d="M9 3v18" />
                  <path d="m16 15-3-3 3-3" />
                </svg>
              )}
            </button>
          )}
        </div>

        {/* Human compose: primary human action, separate from destinations */}
        <button
          type="button"
          data-testid="sidebar-compose"
          aria-label="写邮件"
          onClick={onNavigateCompose}
          className={`btn btn-primary btn-md sidebar-compose-cta${isCollapsed ? " sidebar-compose-cta--collapsed" : ""}`}
          title="写邮件"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 20h9" />
            <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
          </svg>
          <span className={isCollapsed ? "sr-only" : undefined}>写邮件</span>
        </button>
        <div className="sidebar-destination-divider" aria-hidden="true" />

        {/* === Primary Section: Daily Core Workflow === */}

        {/* Today */}
        <button
          type="button"
          onClick={onNavigateToday}
          className={getItemClassName(view === "today")}
          aria-current={view === "today" ? "page" : undefined}
          title={isCollapsed ? `今日工作台${todayFocusCount > 0 ? ` (${todayFocusCount})` : ""}` : undefined}
        >
          <div className="sidebar-nav__item-content">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="3" y="4" width="18" height="18" rx="3" />
              <line x1="16" y1="2" x2="16" y2="6" />
              <line x1="8" y1="2" x2="8" y2="6" />
              <line x1="3" y1="10" x2="21" y2="10" />
              <circle cx="12" cy="15" r="2" fill="currentColor" />
            </svg>
            {!isCollapsed && <span>今日</span>}
            {isCollapsed && todayFocusCount > 0 && (
              <span
                className={`sidebar-nav__unread-indicator ${todayOverdueCount > 0 ? "sidebar-nav__unread-indicator--drafts" : "sidebar-nav__unread-indicator--inbound"}`}
                aria-hidden="true"
                title={`今日待关注 ${todayFocusCount} 项`}
              />
            )}
            {!isCollapsed && todayFocusCount > 0 && (
              <span className={`sidebar-nav__badge${todayOverdueCount > 0 ? " sidebar-nav__badge--alert" : ""}`}>
                {todayFocusCount}
              </span>
            )}
          </div>
        </button>

        {/* Mail Inbound */}
        <button
          type="button"
          onClick={() => onNavigateMail("inbound")}
          className={getItemClassName(isInboxActive)}
          aria-current={isInboxActive ? "page" : undefined}
          title={isCollapsed ? `收件箱${inboundUnread > 0 ? ` (${inboundUnread} 未读)` : ""}` : undefined}
        >
          <div className="sidebar-nav__item-content">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M22 12h-6l-2 3h-4l-2-3H2" />
              <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
            </svg>
            {!isCollapsed && <span>收件箱</span>}
            {isCollapsed && inboundUnread > 0 && (
              <span className="sidebar-nav__unread-indicator sidebar-nav__unread-indicator--inbound" aria-hidden="true" title={`未读 ${inboundUnread} 封`} />
            )}
            {!isCollapsed && inboundUnread > 0 && (
              <span className="sidebar-nav__badge sidebar-nav__badge--alert">{inboundUnread}</span>
            )}
          </div>
        </button>

        {/* Mail Outbound */}
        <button
          type="button"
          onClick={() => onNavigateMail("outbound")}
          className={getItemClassName(view === "mail" && folder === "outbound")}
          aria-current={view === "mail" && folder === "outbound" ? "page" : undefined}
          title={isCollapsed ? `发件箱${outboundUnread > 0 ? ` (${outboundUnread} 未读)` : ""}` : undefined}
        >
          <div className="sidebar-nav__item-content">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <line x1="22" y1="2" x2="11" y2="13" />
              <polygon points="22 2 15 22 11 13 2 9 22 2" />
            </svg>
            {!isCollapsed && <span>发件箱</span>}
            {isCollapsed && outboundUnread > 0 && (
              <span className="sidebar-nav__unread-indicator sidebar-nav__unread-indicator--outbound" aria-hidden="true" title={`未读 ${outboundUnread} 封`} />
            )}
          </div>
        </button>

        {/* Mail drafts */}
        <button
          type="button"
          onClick={onNavigateMailDrafts}
          className={getItemClassName(view === "mail-drafts")}
          aria-current={view === "mail-drafts" ? "page" : undefined}
          title={draftsLabel}
          aria-label={draftsLabel}
        >
          <div className="sidebar-nav__item-content">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <polyline points="14 2 14 8 20 8" />
              <line x1="9" y1="13" x2="15" y2="13" />
              <line x1="9" y1="17" x2="13" y2="17" />
            </svg>
            {!isCollapsed && <span>草稿箱</span>}
            {isCollapsed && awaitingDrafts > 0 && (
              <span className="sidebar-nav__unread-indicator sidebar-nav__unread-indicator--drafts" aria-hidden="true" title={`待审批草稿 ${awaitingDrafts} 封`} />
            )}
            {!isCollapsed && awaitingDrafts > 0 && (
              <span className="sidebar-nav__badge sidebar-nav__badge--awaiting" title={`${awaitingDrafts} 封草稿待审查放行`}>{awaitingDrafts} 待确认</span>
            )}
          </div>
        </button>

        {/* Action items */}
        <button
          type="button"
          onClick={onNavigateActions}
          className={getItemClassName(view === "actions")}
          aria-current={view === "actions" ? "page" : undefined}
          title={isCollapsed ? "行动项" : undefined}
        >
          <div className="sidebar-nav__item-content">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m9 11 3 3L22 4" />
              <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
            </svg>
            {!isCollapsed && <span>行动项</span>}
          </div>
        </button>

        {/* Knowledge workbench */}
        <button
          type="button"
          onClick={onNavigateWorkspace}
          className={getItemClassName(view === "knowledge-workbench")}
          aria-current={view === "knowledge-workbench" ? "page" : undefined}
          title={isCollapsed ? "知识" : undefined}
        >
          <div className="sidebar-nav__item-content">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z" />
              <path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z" />
            </svg>
            {!isCollapsed && <span>知识</span>}
          </div>
        </button>
      </div>

      {/* === Bottom Footer: Collapsible System & Management Hub === */}
      <div className="sidebar-nav__footer">
        <div className="sidebar-destination-divider sidebar-nav__divider" aria-hidden="true" />
        <div className={`sidebar-hub sidebar-bottom-dock sidebar-more-container${isCollapsed ? " sidebar-hub--collapsed" : ""}`}>
          {/* Collapsed mode: Unified management & system popover floating to the right */}
          {isCollapsed && isPopoverOpen && (
            <>
              <div
                className="sidebar-more-popover-backdrop"
                onClick={() => setIsPopoverOpen(false)}
                aria-hidden="true"
              />
              <div className="sidebar-more-popover" role="dialog" aria-label="管理与支持">
                {renderSecondaryItems(() => setIsPopoverOpen(false))}
              </div>
            </>
          )}

          {/* Expanded mode: Collapsible drawer housing unified management & system items */}
          {!isCollapsed && isMoreExpanded && (
            <div className="sidebar-more-drawer sidebar-hub__drawer" role="region" aria-label="管理与支持">
              {renderSecondaryItems()}
            </div>
          )}

          {isCollapsed ? (
            <button
              ref={moreToggleRef}
              type="button"
              data-testid="sidebar-more-toggle"
              aria-expanded={isPopoverOpen}
              title={showSystemIndicator ? `管理与支持 · ${systemStatusSummary}` : "管理与支持"}
              onClick={() => setIsPopoverOpen((prev) => !prev)}
              className={`sidebar-bottom-toggle sidebar-hub__toggle sidebar-bottom-toggle--collapsed${isSecondaryActive ? " sidebar-bottom-toggle--active" : ""}`}
            >
              <div className="sidebar-bottom-toggle__lead">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="3" />
                  <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
                </svg>
                {(isSecondaryActive || systemTone === "error") && (
                  <span
                    className={`sidebar-nav__unread-indicator ${systemTone === "error" ? "sidebar-nav__unread-indicator--drafts" : "sidebar-nav__unread-indicator--inbound"}`}
                    aria-hidden="true"
                    title={systemTone === "error" ? systemStatusSummary : "管理与支持"}
                  />
                )}
              </div>
            </button>
          ) : (
            <div className="sidebar-hub__bar">
              <button
                ref={moreToggleRef}
                type="button"
                data-testid="sidebar-more-toggle"
                aria-expanded={isMoreExpanded}
                onClick={() => setIsMoreExpanded((prev) => !prev)}
                className={`sidebar-bottom-toggle sidebar-hub__toggle${isSecondaryActive ? " sidebar-bottom-toggle--active" : ""}`}
              >
                <div className="sidebar-bottom-toggle__lead">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="12" cy="12" r="3" />
                    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
                  </svg>
                  <span className="sidebar-bottom-toggle__title">管理与支持</span>
                  {showSystemIndicator && (
                    <span
                      className={`sidebar-hub__status-dot sidebar-hub__status-dot--${systemTone}`}
                      aria-hidden="true"
                      title={systemStatusSummary}
                    />
                  )}
                </div>
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className={`sidebar-bottom-toggle__chevron${isMoreExpanded ? " sidebar-bottom-toggle__chevron--open" : ""}`}
                  aria-hidden="true"
                >
                  <polyline points="18 15 12 9 6 15" />
                </svg>
              </button>
            </div>
          )}
        </div>
      </div>
    </nav>
  );
}
