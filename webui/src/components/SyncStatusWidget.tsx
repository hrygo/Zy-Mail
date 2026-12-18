import React, { useEffect, useRef, useState } from "react";
import { Health } from "../types";
import { UiIcon } from "./ui/SvgIcon";

interface SyncStatusWidgetProps {
  health: Health | null;
  syncRunning: boolean;
  activeJobType: "fetch" | "fetchSent" | null;
  onSync: (type: "fetch" | "fetchSent") => void;
  onOpenJobs: () => void;
  onOpenStatus?: () => void;
  compact?: boolean;
  variant?: "pill" | "dock" | "inline";
  popoverPlacement?: "bottom-end" | "top-start" | "right-end";
}

const SESSION_STATUS = {
  healthy: { label: "保活正常", tone: "healthy" },
  unknown: { label: "等待验证", tone: "neutral" },
  stale: { label: "保活待验证", tone: "warning" },
  failed: { label: "连接待重试", tone: "warning" },
  needs_action: { label: "需要重新登录", tone: "error" },
} as const;

function relativeTimeDisplay(isoString?: string | null, now = Date.now()) {
  if (!isoString) return { text: "未同步", nextAt: null };
  const timestamp = Date.parse(isoString);
  if (!Number.isFinite(timestamp)) return { text: "未知时间", nextAt: null };
  const elapsed = now - timestamp;
  const second = 1000;
  const minute = 60 * second;
  const hour = 60 * minute;
  if (elapsed < 15 * second) return { text: "刚刚", nextAt: timestamp + 15 * second };
  if (elapsed < 24 * hour) {
    const unit = elapsed < minute ? second : elapsed < hour ? minute : hour;
    const suffix = unit === second ? "秒" : unit === minute ? "分钟" : "小时";
    const count = Math.floor(elapsed / unit);
    return { text: `${count}${suffix}前`, nextAt: timestamp + (count + 1) * unit };
  }
  const d = new Date(timestamp);
  const month = (d.getMonth() + 1).toString().padStart(2, "0");
  const day = d.getDate().toString().padStart(2, "0");
  const hours = d.getHours().toString().padStart(2, "0");
  const mins = d.getMinutes().toString().padStart(2, "0");
  return { text: `${month}-${day} ${hours}:${mins}`, nextAt: null };
}

export function formatRelativeTime(isoString?: string | null): string {
  return relativeTimeDisplay(isoString).text;
}

export function RelativeTime({ isoString }: { isoString?: string | null }) {
  const [, refresh] = useState(0);
  const { text, nextAt } = relativeTimeDisplay(isoString);
  useEffect(() => {
    if (nextAt === null) return;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const delay = Math.min(2_147_483_647, Math.max(0, nextAt - Date.now()));
      timer = setTimeout(() => {
        if (Date.now() < nextAt) schedule();
        else refresh((revision) => revision + 1);
      }, delay);
    };
    schedule();
    return () => clearTimeout(timer);
  }, [nextAt]);
  return text;
}

export function SyncStatusWidget({
  health,
  syncRunning,
  activeJobType,
  onSync,
  onOpenJobs,
  onOpenStatus,
  compact = false,
  variant = "pill",
  popoverPlacement = "bottom-end",
}: SyncStatusWidgetProps) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  const syncState = health?.sync;
  const inboundState = syncState?.inbound;
  const outboundState = syncState?.outbound;
  const session = SESSION_STATUS[health?.sessionState ?? "unknown"];

  const lastSuccess = [inboundState?.last_success_at, outboundState?.last_success_at]
    .filter(Boolean)
    .sort()
    .pop();

  const mailboxSyncFailed = inboundState?.failed || outboundState?.failed;
  const buttonTone = syncRunning ? "running" : mailboxSyncFailed ? "error" : session.tone;
  const compactStatusLabel = syncRunning
    ? activeJobType === "fetchSent"
      ? "同步发件中"
      : "同步收件中"
    : `同步: ${formatRelativeTime(lastSuccess)}`;

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setPopoverOpen(false);
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setPopoverOpen(false);
        containerRef.current?.querySelector<HTMLElement>("button")?.focus();
      }
    }
    function handleFocusOut(event: FocusEvent) {
      const nextTarget = event.relatedTarget as Node | null;
      if (nextTarget && containerRef.current?.contains(nextTarget)) {
        return;
      }
      if (nextTarget && containerRef.current && !containerRef.current.contains(nextTarget)) {
        setPopoverOpen(false);
      }
    }
    if (popoverOpen) {
      document.addEventListener("mousedown", handleClickOutside);
      document.addEventListener("keydown", handleKeyDown);
      const containerEl = containerRef.current;
      if (containerEl) {
        containerEl.addEventListener("focusout", handleFocusOut);
      }
      return () => {
        document.removeEventListener("mousedown", handleClickOutside);
        document.removeEventListener("keydown", handleKeyDown);
        if (containerEl) {
          containerEl.removeEventListener("focusout", handleFocusOut);
        }
      };
    }
  }, [popoverOpen]);

  return (
    <div className={`sync-status-widget${compact ? " sync-status-widget--compact" : ""}${variant !== "pill" ? ` sync-status-widget--${variant}` : ""}`} ref={containerRef}>
      <button
        type="button"
        onClick={() => setPopoverOpen((prev) => !prev)}
        className={`btn btn-sm${variant === "pill" ? " btn-pill" : ` sync-status-button--${variant}`} sync-status-button sync-status-button--${buttonTone}${compact ? " sync-status-button--compact" : ""}`}
        aria-expanded={popoverOpen}
        aria-haspopup="dialog"
        aria-label={compact ? `${compactStatusLabel}，点击查看收发同步详情` : undefined}
        title={compact ? `${compactStatusLabel} · 点击查看收发同步详情` : "点击查看收发同步详情"}
      >
        {syncRunning ? (
          <svg
            className="sync-status-button__icon spin-icon"
            width="11"
            height="11"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            aria-hidden="true"
          >
            <path d="M21 12a9 9 0 1 1-6.219-8.56" />
          </svg>
        ) : variant === "inline" ? null : (
          <span className="sync-status-button__dot" aria-hidden="true" />
        )}
        {!compact && (
          <>
            <span className="sync-status-button__text">
              {syncRunning
                ? variant === "inline"
                  ? "同步中…"
                  : activeJobType === "fetchSent"
                    ? "同步发件中…"
                    : "同步收件中…"
                : variant === "inline"
                  ? <RelativeTime isoString={lastSuccess} />
                  : <>同步: <RelativeTime isoString={lastSuccess} /></>}
            </span>
            <svg
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              className={popoverOpen ? "sync-status-button__chevron sync-status-button__chevron--open" : "sync-status-button__chevron"}
              aria-hidden="true"
            >
              <polyline points="6 9 12 15 18 9" />
            </svg>
          </>
        )}
      </button>

      {popoverOpen && (
        <div
          className={`sync-popover${popoverPlacement !== "bottom-end" ? ` sync-popover--${popoverPlacement}` : ""}`}
          role="dialog"
          aria-label="收发件同步状态"
        >
          <div className="sync-popover__header">
            <div className="sync-popover__title">
              收发件同步状态
            </div>
          </div>

          <div className="sync-popover__sections">
            {/* Session Status */}
            <div className="sync-popover__status-card">
              <span className="sync-popover__label">API Session</span>
              <span className={`sync-popover__value sync-popover__value--${session.tone}`}>
                {session.label}
              </span>
            </div>

            {/* Inbound Sync */}
            <div className="sync-popover__sync-card">
              <div className="sync-popover__card-header">
                <span className="sync-popover__card-title"><UiIcon name="inbox" size={13} /> 收件增量同步</span>
                <span className="sync-popover__time">
                  <RelativeTime isoString={inboundState?.last_sync_at} />
                </span>
              </div>
              {inboundState?.last_inserted_count !== undefined && (
                <span className="sync-popover__detail">
                  最近新增: {inboundState.last_inserted_count} 封邮件
                </span>
              )}
            </div>

            {/* Outbound Sync */}
            <div className="sync-popover__sync-card">
              <div className="sync-popover__card-header">
                <span className="sync-popover__card-title"><UiIcon name="send" size={13} /> 发件增量同步</span>
                <span className="sync-popover__time">
                  <RelativeTime isoString={outboundState?.last_sync_at} />
                </span>
              </div>
              {outboundState?.last_inserted_count !== undefined && (
                <span className="sync-popover__detail">
                  最近新增: {outboundState.last_inserted_count} 封已发
                </span>
              )}
            </div>
          </div>

          <div className="sync-popover__footer">
            <div className="sync-popover__footer-actions">
              <button
                type="button"
                onClick={() => {
                  setPopoverOpen(false);
                  onSync("fetch");
                }}
                disabled={syncRunning}
                className="btn btn-xs btn-secondary"
              >
                收件
              </button>
              <button
                type="button"
                onClick={() => {
                  setPopoverOpen(false);
                  onSync("fetchSent");
                }}
                disabled={syncRunning}
                className="btn btn-xs btn-secondary"
              >
                发件
              </button>
            </div>
            <button
              type="button"
              onClick={() => {
                setPopoverOpen(false);
                onOpenJobs();
              }}
              className="btn btn-xs btn-tint-blue"
            >
              详细日志
            </button>
          </div>

          {onOpenStatus && (
            <div className="sync-popover__disclosure">
              <button
                type="button"
                onClick={() => {
                  setPopoverOpen(false);
                  onOpenStatus();
                }}
                className="btn btn-xs btn-ghost sync-popover__disclosure-button"
              >
                <UiIcon name="search" size={13} /> 查看组件状态与隐私流转披露
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
