import React from "react";
import { getTauriCurrentWindow, resolveDesktopPlatform, type EmbedMode } from "../embed-mode";
import { Dashboard, Health, SystemStatus } from "../types";
import { APP_VERSION, formatDisplayVersion } from "../version";
import { type UpdateBadgeKind } from "../update/update-presentation";
import { BRAND_DISPLAY_NAME } from "../brand";
import type { HeaderUpdateBadge } from "./Header";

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

interface SidebarProps {
  embedMode?: EmbedMode;
  view: "today" | "mail" | "compose" | "search" | "mail-drafts" | "actions" | "knowledge-workbench" | "settings";
  folder: "inbound" | "outbound";
  triageFilter?: string;
  dashboard: Dashboard | null;
  unverifiedDeliveriesCount?: number;
  health?: Health | null;
  systemOverall?: SystemStatus["overall"] | null;
  error?: string | null;
  syncRunning?: boolean;
  activeJobType?: "fetch" | "fetchSent" | null;
  isCollapsed?: boolean;
  disableCollapse?: boolean;
  onToggleCollapse?: () => void;
  onSync?: (type: "fetch" | "fetchSent") => void;
  onOpenStatus?: () => void;
  onOpenSettings?: () => void;
  onNavigateHome?: () => void;
  onOpenUpdate?: React.MouseEventHandler<HTMLButtonElement>;
  updateBadge?: HeaderUpdateBadge | null;
  updateOpen?: boolean;
  desktopUpdateManaged?: boolean;
  desktopUpdateReadyVersion?: string | null;
  desktopUpdateRestarting?: boolean;
  onRestartToUpdate?: () => void;
  onNavigateToday: () => void;
  onNavigateMail: (folder: "inbound" | "outbound") => void;
  onNavigateSpam?: () => void;
  onNavigateCompose: () => void;
  onNavigateMailDrafts: () => void;
  onNavigateActions: () => void;
  onNavigateWorkspace: () => void;
}

const SIDEBAR_SECONDARY_STORAGE_KEY = "zymail:sidebar:secondary-expanded";

function readSidebarSecondaryExpanded(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_SECONDARY_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function writeSidebarSecondaryExpanded(expanded: boolean): void {
  try {
    window.localStorage.setItem(SIDEBAR_SECONDARY_STORAGE_KEY, expanded ? "true" : "false");
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

function formatRelativeSyncAge(iso: string | null | undefined, nowMs = Date.now()): string | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  const diffMs = Math.max(0, nowMs - ts);
  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 60) return "刚刚";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return `${days} 天前`;
}

export function Sidebar({
  embedMode = "web",
  view,
  folder,
  triageFilter,
  dashboard,
  unverifiedDeliveriesCount = 0,
  health = null,
  systemOverall = null,
  error = null,
  syncRunning = false,
  isCollapsed = false,
  disableCollapse = false,
  onToggleCollapse,
  onSync,
  onOpenStatus,
  onOpenSettings,
  onNavigateHome,
  onOpenUpdate,
  updateBadge = null,
  updateOpen = false,
  desktopUpdateManaged = false,
  desktopUpdateReadyVersion = null,
  desktopUpdateRestarting = false,
  onRestartToUpdate,
  onNavigateToday,
  onNavigateMail,
  onNavigateSpam,
  onNavigateCompose,
  onNavigateMailDrafts,
  onNavigateActions,
  onNavigateWorkspace,
}: SidebarProps) {
  const byDirection = dashboard?.byDirection || [];
  const inboundItem = byDirection.find((item) => item.direction === "inbound");
  const outboundItem = byDirection.find((item) => item.direction === "outbound");
  const inboundUnread = inboundItem?.unread_cnt ?? (dashboard?.unreadTotal ?? 0);
  const outboundUnread = outboundItem?.unread_cnt ?? 0;
  const awaitingDrafts = dashboard?.awaitingDraftsCount ?? 0;
  const unverifiedDeliveries = Math.max(0, Number(unverifiedDeliveriesCount) || 0);
  const todayFocusCount = dashboard?.todayFocusCount ?? 0;
  const todayOverdueCount = dashboard?.todayOverdueCount ?? 0;
  // Dashboard draftsCount mixes only some proposal/session states. An explicitly
  // scoped approval badge is useful without presenting that partial sum as a total.
  const draftsLabelParts: string[] = [];
  if (awaitingDrafts > 0) draftsLabelParts.push(`${awaitingDrafts} 封待确认`);
  if (unverifiedDeliveries > 0) draftsLabelParts.push(`${unverifiedDeliveries} 封投递待核验`);
  const draftsLabel = draftsLabelParts.length > 0 ? `草稿箱，${draftsLabelParts.join("，")}` : "草稿箱";

  const isSpamActive = view === "mail" && folder === "inbound" && triageFilter === "spam";
  const isInboxActive = view === "mail" && folder === "inbound" && triageFilter !== "spam";

  const [userSecondaryExpanded, setUserSecondaryExpanded] = React.useState<boolean>(
    () => readSidebarSecondaryExpanded(),
  );
  const [collapsedWhileSpamActive, setCollapsedWhileSpamActive] = React.useState(false);

  React.useEffect(() => {
    if (!isSpamActive) setCollapsedWhileSpamActive(false);
  }, [isSpamActive]);

  const isSecondaryExpanded = userSecondaryExpanded || (isSpamActive && !collapsedWhileSpamActive);

  const handleToggleSecondary = (event: React.MouseEvent<HTMLButtonElement>) => {
    blurOnPointerClick(event);
    if (isSecondaryExpanded) {
      setUserSecondaryExpanded(false);
      writeSidebarSecondaryExpanded(false);
      if (isSpamActive) setCollapsedWhileSpamActive(true);
    } else {
      setUserSecondaryExpanded(true);
      writeSidebarSecondaryExpanded(true);
      setCollapsedWhileSpamActive(false);
    }
  };

  const inboundState = health?.sync?.inbound;
  const outboundState = health?.sync?.outbound;
  const mailboxSyncFailed = Boolean(inboundState?.failed || outboundState?.failed);
  const systemTone: "healthy" | "error" | "pending" =
    Boolean(error)
    || mailboxSyncFailed
    || health?.sessionState === "needs_action"
    || systemOverall === "needs_action"
    || systemOverall === "failed"
      ? "error"
      : syncRunning
        || !health
        || health?.sessionState === "stale"
        || health?.sessionState === "failed"
        || systemOverall === "stale"
        ? "pending"
        : "healthy";
  const systemStatusSummary =
    systemTone === "healthy"
      ? "服务正常"
      : error
        ? error
        : mailboxSyncFailed
          ? "同步异常"
          : health?.sessionState === "needs_action" || systemOverall === "needs_action"
            ? "需要重新登录"
            : systemOverall === "failed"
              ? "部分同步或服务异常"
              : systemOverall === "stale"
                ? "部分任务或索引待更新"
                : syncRunning
                  ? "同步中…"
                  : "连接中";
  const latestSyncAt =
    inboundState?.last_success_at ||
    inboundState?.last_sync_at ||
    outboundState?.last_success_at ||
    outboundState?.last_sync_at ||
    null;
  const relativeSyncAge = formatRelativeSyncAge(latestSyncAt);
  const showSystemIndicator = Boolean(onOpenStatus || onSync);
  const footerStatusText = syncRunning
    ? "同步中…"
    : health?.sessionState === "needs_action" || systemOverall === "needs_action"
      ? "会话待重登"
      : systemTone === "error"
        ? mailboxSyncFailed
          ? "同步异常"
          : "服务异常"
        : systemOverall === "stale"
          ? "部分待更新"
          : health && systemTone === "healthy"
            ? relativeSyncAge
              ? `已同步 · ${relativeSyncAge}`
              : "已同步"
            : showSystemIndicator
              ? "连接中"
              : "账户与同步";
  const blurOnPointerClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (event.detail > 0) event.currentTarget.blur();
  };

  const getItemClassName = (active: boolean) =>
    `sidebar-nav__item${active ? " sidebar-nav__item--active" : ""}${isCollapsed ? " sidebar-nav__item--collapsed" : ""}`;

  const navItems: Array<{
    id: string;
    label: string;
    active: boolean;
    onClick: () => void;
    testId?: string;
    expandedAriaLabel?: string;
    expandedTitle?: string;
    collapsedLabel: string;
    collapsedTitle: string;
    icon: React.ReactNode;
    expandedBadge?: React.ReactNode;
    collapsedIndicator?: React.ReactNode;
  }> = [
    {
      id: "today",
      label: "今日",
      active: view === "today",
      onClick: onNavigateToday,
      collapsedLabel: `今日工作台${todayFocusCount > 0 ? ` (${todayFocusCount})` : ""}`,
      collapsedTitle: `今日工作台${todayFocusCount > 0 ? ` (${todayFocusCount})` : ""}`,
      icon: (
        <>
          <rect x="3" y="4" width="18" height="18" rx="3" />
          <line x1="16" y1="2" x2="16" y2="6" />
          <line x1="8" y1="2" x2="8" y2="6" />
          <line x1="3" y1="10" x2="21" y2="10" />
          <circle cx="12" cy="15" r="2" fill="currentColor" />
        </>
      ),
      expandedBadge: todayFocusCount > 0 ? (
        <span className={`sidebar-nav__badge${todayOverdueCount > 0 ? " sidebar-nav__badge--alert" : ""}`}>
          {todayFocusCount}
        </span>
      ) : null,
      collapsedIndicator: todayFocusCount > 0 ? (
        <span
          className={`sidebar-nav__unread-indicator ${todayOverdueCount > 0 ? "sidebar-nav__unread-indicator--drafts" : "sidebar-nav__unread-indicator--inbound"}`}
          aria-hidden="true"
          title={`今日待关注 ${todayFocusCount} 项`}
        />
      ) : null,
    },
    {
      id: "inbox",
      label: "收件箱",
      active: isInboxActive,
      onClick: () => onNavigateMail("inbound"),
      collapsedLabel: `收件箱${inboundUnread > 0 ? ` (${inboundUnread} 未读)` : ""}`,
      collapsedTitle: `收件箱${inboundUnread > 0 ? ` (${inboundUnread} 未读)` : ""}`,
      icon: (
        <>
          <path d="M22 12h-6l-2 3h-4l-2-3H2" />
          <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
        </>
      ),
      expandedBadge: inboundUnread > 0 ? (
        <span className="sidebar-nav__badge sidebar-nav__badge--unread">{inboundUnread}</span>
      ) : null,
      collapsedIndicator: inboundUnread > 0 ? (
        <span className="sidebar-nav__unread-indicator sidebar-nav__unread-indicator--inbound" aria-hidden="true" title={`未读 ${inboundUnread} 封`} />
      ) : null,
    },
    {
      id: "outbound",
      label: "发件箱",
      active: view === "mail" && folder === "outbound",
      onClick: () => onNavigateMail("outbound"),
      collapsedLabel: `发件箱${outboundUnread > 0 ? ` (${outboundUnread} 未读)` : ""}`,
      collapsedTitle: `发件箱${outboundUnread > 0 ? ` (${outboundUnread} 未读)` : ""}`,
      icon: (
        <>
          <line x1="22" y1="2" x2="11" y2="13" />
          <polygon points="22 2 15 22 11 13 2 9 22 2" />
        </>
      ),
      collapsedIndicator: outboundUnread > 0 ? (
        <span className="sidebar-nav__unread-indicator sidebar-nav__unread-indicator--outbound" aria-hidden="true" title={`未读 ${outboundUnread} 封`} />
      ) : null,
    },
    {
      id: "drafts",
      label: "草稿箱",
      active: view === "mail-drafts",
      onClick: onNavigateMailDrafts,
      expandedAriaLabel: draftsLabel,
      expandedTitle: draftsLabel,
      collapsedLabel: draftsLabel,
      collapsedTitle: draftsLabel,
      icon: (
        <>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <polyline points="14 2 14 8 20 8" />
          <line x1="9" y1="13" x2="15" y2="13" />
          <line x1="9" y1="17" x2="13" y2="17" />
        </>
      ),
      expandedBadge: awaitingDrafts > 0 || unverifiedDeliveries > 0 ? (
        <span className="sidebar-nav__drafts-indicators">
          {unverifiedDeliveries > 0 && (
            <span
              className="sidebar-nav__unverified-dot"
              aria-hidden="true"
              title={`含 ${unverifiedDeliveries} 封投递待核验/失败草稿`}
            />
          )}
          {awaitingDrafts > 0 && (
            <span className="sidebar-nav__badge sidebar-nav__badge--awaiting" title={`${awaitingDrafts} 封草稿待审查放行`}>{awaitingDrafts} 待确认</span>
          )}
        </span>
      ) : null,
      collapsedIndicator: awaitingDrafts > 0 || unverifiedDeliveries > 0 ? (
        <span
          className={awaitingDrafts > 0 ? "sidebar-nav__unread-indicator sidebar-nav__unread-indicator--drafts" : "sidebar-nav__unverified-dot sidebar-nav__unverified-dot--collapsed"}
          aria-hidden="true"
          title={draftsLabel}
        />
      ) : null,
    },
    {
      id: "actions",
      label: "行动项",
      active: view === "actions",
      onClick: onNavigateActions,
      collapsedLabel: "行动项",
      collapsedTitle: "行动项",
      icon: (
        <>
          <path d="m9 11 3 3L22 4" />
          <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
        </>
      ),
    },
    {
      id: "knowledge",
      label: "知识",
      active: view === "knowledge-workbench",
      onClick: onNavigateWorkspace,
      collapsedLabel: "知识",
      collapsedTitle: "知识",
      icon: (
        <>
          <path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z" />
          <path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z" />
        </>
      ),
    },
  ];

  const spamIcon = (
    <>
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      <line x1="9.5" y1="9.5" x2="14.5" y2="14.5" />
      <line x1="14.5" y1="9.5" x2="9.5" y2="14.5" />
    </>
  );

  const isDesktop = embedMode === "desktop";
  const desktopPlatform = isDesktop ? resolveDesktopPlatform() : "other";
  const isMacDesktop = isDesktop && desktopPlatform === "macos";
  const isComposeActive = view === "compose";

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

  const showPulse = !desktopUpdateManaged && Boolean(attentionId && pulseCandidate === attentionId);
  const hasUpdateAttention = !desktopUpdateManaged && Boolean(
    updateBadge && (updateBadge.kind === "available" || updateBadge.kind === "ready" || updateBadge.kind === "resumable" || updateBadge.kind === "migration" || updateBadge.kind === "needs_support"),
  );
  const readyUpdateVersion = desktopUpdateReadyVersion ? formatDisplayVersion(desktopUpdateReadyVersion) : null;
  const collapsedAlertParts: string[] = [];
  if (showSystemIndicator && systemTone !== "healthy") {
    collapsedAlertParts.push(systemStatusSummary);
  }
  if (hasUpdateAttention) {
    collapsedAlertParts.push(updateDetail || "有可用更新");
  }
  if (collapsedAlertParts.length === 0 && showSystemIndicator) {
    collapsedAlertParts.push(systemStatusSummary);
  }
  const collapsedAlertSummary = collapsedAlertParts.join(" · ");
  const isSessionNeedsAction = health?.sessionState === "needs_action";
  const showCollapseInSidebar = Boolean(onToggleCollapse) && !(isMacDesktop && isCollapsed);
  const showComposeInTopbar = !isCollapsed && !isMacDesktop;

  const handleTopbarDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!isDesktop) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, a, input, select, textarea")) return;
    const win = getTauriCurrentWindow();
    if (win?.toggleMaximize) {
      void win.toggleMaximize().catch(() => {});
    }
  };

  const composeButton = (inTopbar = false) => (
    <button
      type="button"
      data-testid="sidebar-compose"
      aria-label={isComposeActive ? "新建一封" : "写邮件"}
      aria-current={isComposeActive ? "page" : undefined}
      title={isComposeActive ? "新建一封 (⌘N)" : "写邮件 (⌘N)"}
      onClick={(event) => {
        blurOnPointerClick(event);
        onNavigateCompose();
      }}
      className={`btn btn-secondary ${inTopbar ? "btn-sm" : "btn-md"} sidebar-compose-cta${isCollapsed ? " sidebar-compose-cta--collapsed" : ""}${inTopbar ? " sidebar-compose-cta--topbar" : ""}${isComposeActive ? " sidebar-compose-cta--muted" : ""}`}
    >
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {isComposeActive ? (
          <>
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
          </>
        ) : (
          <>
            <path d="M12 20h9" />
            <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
          </>
        )}
      </svg>
      <span className={isCollapsed ? "sr-only" : undefined}>{isComposeActive ? "新建一封" : "写邮件"}</span>
    </button>
  );

  return (
    <nav
      className="workspace-sidebar-nav"
      aria-label="主导航"
      data-collapsed={isCollapsed ? "true" : "false"}
    >
      <div className="sidebar-nav__top">
        {/* Topbar (52px): quiet native desktop action row aligned with right workspace header (no top-left brand or version) */}
        <div
          className={`sidebar-nav__topbar${showComposeInTopbar ? " sidebar-nav__topbar--with-compose" : ""}`}
          data-window-drag={isDesktop ? "true" : undefined}
          data-tauri-drag-region={isDesktop ? "" : undefined}
          onDoubleClick={handleTopbarDoubleClick}
        >
          {showComposeInTopbar && composeButton(true)}
          {showCollapseInSidebar && onToggleCollapse && (
            <button
              type="button"
              disabled={disableCollapse}
              onClick={onToggleCollapse}
              aria-expanded={!isCollapsed}
              aria-label={isCollapsed ? "展开导航" : "折叠导航"}
              title={isCollapsed ? "展开导航 (⌘\\)" : "折叠导航 (⌘\\)"}
              className="btn btn-ghost sidebar-nav__collapse"
            >
              {isCollapsed ? (
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect width="18" height="18" x="3" y="3" rx="3" />
                  <path d="M9 3v18" />
                  <path d="m14 9 3 3-3 3" />
                </svg>
              ) : (
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect width="18" height="18" x="3" y="3" rx="3" />
                  <path d="M9 3v18" />
                  <path d="m16 15-3-3 3-3" />
                </svg>
              )}
            </button>
          )}
        </div>

        <div className="sidebar-nav__body">
        {!showComposeInTopbar && (
          <>
            {composeButton(false)}
            <div className="sidebar-destination-divider" aria-hidden="true" />
          </>
        )}

        {/* === Primary flat destination list (6 core items) === */}
        <ul className="sidebar-nav__list">
          {navItems.map((item) => (
            <li key={item.id} className="sidebar-nav__list-item">
              <button
                type="button"
                data-testid={item.testId}
                onClick={(event) => {
                  blurOnPointerClick(event);
                  item.onClick();
                }}
                className={getItemClassName(item.active)}
                aria-current={item.active ? "page" : undefined}
                aria-label={isCollapsed ? item.collapsedLabel : item.expandedAriaLabel}
                title={isCollapsed ? item.collapsedTitle : item.expandedTitle}
              >
                <div className="sidebar-nav__item-content">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    {item.icon}
                  </svg>
                  {!isCollapsed && <span>{item.label}</span>}
                  {isCollapsed && item.collapsedIndicator}
                </div>
                {!isCollapsed && item.expandedBadge}
              </button>
            </li>
          ))}
        </ul>

        <div className="sidebar-nav__secondary">
          <button
            type="button"
            data-testid="sidebar-secondary-toggle"
            className={`sidebar-nav__secondary-toggle${isCollapsed ? " sidebar-nav__secondary-toggle--collapsed" : ""}`}
            aria-expanded={isSecondaryExpanded}
            aria-controls={isSecondaryExpanded ? "sidebar-secondary-nav" : undefined}
            aria-label={isCollapsed ? (isSecondaryExpanded ? "收起更多导航" : "展开更多导航（垃圾邮件）") : undefined}
            title={isCollapsed ? (isSecondaryExpanded ? "收起更多" : "更多（垃圾邮件）") : undefined}
            onClick={handleToggleSecondary}
          >
            <svg
              width={isCollapsed ? "14" : "12"}
              height={isCollapsed ? "14" : "12"}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className={`sidebar-nav__secondary-chevron${isSecondaryExpanded ? " sidebar-nav__secondary-chevron--open" : ""}`}
              aria-hidden="true"
            >
              <polyline points="9 18 15 12 9 6" />
            </svg>
            {!isCollapsed && <span>更多</span>}
          </button>
          {isSecondaryExpanded && (
            <ul id="sidebar-secondary-nav" className="sidebar-nav__list sidebar-nav__secondary-list">
              <li className="sidebar-nav__list-item">
                <button
                  type="button"
                  data-testid="sidebar-spam-item"
                  onClick={(event) => {
                    blurOnPointerClick(event);
                    onNavigateSpam?.();
                  }}
                  className={`${getItemClassName(isSpamActive)}${isSpamActive ? "" : " sidebar-nav__item--muted"}`}
                  aria-current={isSpamActive ? "page" : undefined}
                  aria-label={isCollapsed ? "垃圾邮件" : undefined}
                  title={isCollapsed ? "垃圾邮件" : undefined}
                >
                  <div className="sidebar-nav__item-content">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      {spamIcon}
                    </svg>
                    {!isCollapsed && <span>垃圾邮件</span>}
                  </div>
                </button>
              </li>
            </ul>
          )}
        </div>
        </div>
      </div>

      {/* === Bottom Footer: Single unified Preferences entry + direct sync status === */}
      <div className="sidebar-nav__footer">
        <div className="sidebar-destination-divider sidebar-nav__divider" aria-hidden="true" />
        {readyUpdateVersion && onRestartToUpdate && (
          <button
            type="button"
            data-testid="sidebar-update-ready-pill"
            disabled={desktopUpdateRestarting}
            className={`sidebar-update-ready${isCollapsed ? " sidebar-update-ready--collapsed" : ""}`}
            aria-label={
              desktopUpdateRestarting
                ? "正在重启并应用更新"
                : `${readyUpdateVersion} 已就绪，点击重启升级`
            }
            title={
              desktopUpdateRestarting
                ? "正在重启并应用更新…"
                : `${readyUpdateVersion} 已就绪，点击重启升级（下次退出也会自动升级）`
            }
            onClick={(event) => {
              blurOnPointerClick(event);
              onRestartToUpdate();
            }}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 19V5" />
              <path d="m5 12 7-7 7 7" />
            </svg>
            {!isCollapsed && (
              <span className="sidebar-update-ready__label">
                {desktopUpdateRestarting ? "正在重启升级…" : `${readyUpdateVersion} 已就绪 · 重启升级`}
              </span>
            )}
          </button>
        )}
        <div className={`sidebar-hub sidebar-bottom-dock${isCollapsed ? " sidebar-hub--collapsed" : ""}`}>
          {isCollapsed ? (
            (onOpenSettings || onOpenStatus) && (
              <button
                type="button"
                data-testid="sidebar-settings-trigger"
                aria-label={`偏好设置${collapsedAlertSummary ? ` · ${collapsedAlertSummary}` : ""}`}
                aria-current={view === "settings" ? "page" : undefined}
                title={`偏好设置 (⌘,)${collapsedAlertSummary ? ` · ${collapsedAlertSummary}` : ""}`}
                onClick={(event) => {
                  blurOnPointerClick(event);
                  (onOpenSettings ?? onOpenStatus)?.();
                }}
                className={`sidebar-hub__settings-trigger sidebar-hub__settings-trigger--collapsed${view === "settings" ? " sidebar-hub__settings-trigger--active" : ""}`}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="3" />
                  <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
                </svg>
                {(showSystemIndicator || hasUpdateAttention) && (systemTone !== "healthy" || hasUpdateAttention) && (
                  <span
                    className={`sidebar-hub__status-dot sidebar-hub__status-dot--${hasUpdateAttention && systemTone === "healthy" ? "pending" : systemTone} sidebar-hub__status-dot--collapsed`}
                    aria-hidden="true"
                  />
                )}
              </button>
            )
          ) : (
            <>
              <div className="sidebar-hub__bar">
                <button
                  type="button"
                  data-testid="sidebar-sync-status"
                  aria-label={`账户与同步 · ${footerStatusText}`}
                  title={isSessionNeedsAction
                    ? "邮箱会话已过期，点击前往偏好设置 → 账户与同步重新登录（离线缓存邮件仍可只读浏览）"
                    : `${systemStatusSummary} · 点击前往偏好设置 → 账户与同步`}
                  onClick={(event) => {
                    blurOnPointerClick(event);
                    (onOpenStatus ?? onOpenSettings)?.();
                  }}
                  className={`sidebar-hub__status-trigger${isSessionNeedsAction ? " sidebar-hub__status-trigger--danger" : ""}`}
                >
                  <span
                    className={`sidebar-hub__status-dot sidebar-hub__status-dot--${systemTone}`}
                    aria-hidden="true"
                  />
                  <span className="sidebar-bottom-toggle__title">{footerStatusText}</span>
                </button>
                {onOpenSettings && (
                  <button
                    type="button"
                    data-testid="sidebar-settings-trigger"
                    aria-label="偏好设置"
                    aria-current={view === "settings" ? "page" : undefined}
                    title={isDesktop && hasUpdateAttention ? `偏好设置 (⌘,) · ${updateDetail || "有可用更新"}` : "偏好设置 (⌘,)"}
                    onClick={(event) => {
                      blurOnPointerClick(event);
                      onOpenSettings();
                    }}
                    className={`sidebar-hub__settings-trigger${view === "settings" ? " sidebar-hub__settings-trigger--active" : ""}`}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <circle cx="12" cy="12" r="3" />
                      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
                    </svg>
                    {isDesktop && hasUpdateAttention && (
                      <span className="sidebar-hub__update-dot" aria-hidden="true" title={updateDetail || "有可用更新"} />
                    )}
                  </button>
                )}
              </div>
              {embedMode !== "desktop" && onOpenUpdate && (
                <div className="sidebar-hub__meta-footer">
                  <span className="sidebar-hub__meta-brand">{BRAND_DISPLAY_NAME}</span>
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
                </div>
              )}
              <span className="sr-only" role="status" aria-live="polite">
                {desktopUpdateManaged
                  ? (readyUpdateVersion ? `新版本 ${readyUpdateVersion} 已就绪，可随时点击重启升级` : "")
                  : (showPulse ? `软件更新，${updateDetail}` : "")}
              </span>
            </>
          )}
        </div>
      </div>
    </nav>
  );
}
