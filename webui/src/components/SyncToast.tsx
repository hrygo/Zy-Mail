import React from "react";
import { UiIcon } from "./ui/SvgIcon";

export interface SyncToastInfo {
  id: string;
  message: string;
  detail?: string;
  type: "running" | "success" | "error";
  syncKind?: "fetch" | "fetchSent";
  actionLabel?: string;
  onAction?: () => void;
  secondaryActionLabel?: string;
  onSecondaryAction?: () => void;
}

interface SyncToastProps {
  toast: SyncToastInfo | null;
  onClose: () => void;
  onOpenJobs: () => void;
  onPauseAutoDismiss?: () => void;
  onResumeAutoDismiss?: () => void;
}

export function SyncToast({
  toast,
  onClose,
  onOpenJobs,
  onPauseAutoDismiss,
  onResumeAutoDismiss,
}: SyncToastProps) {
  if (!toast) return null;

  const isRunning = toast.type === "running";
  const isSuccess = toast.type === "success";
  const isError = toast.type === "error";
  const detailText = toast.detail ?? (isRunning
    ? "后台正在抓取增量邮件，不会修改已读状态"
    : isSuccess
    ? "已成功同步并更新数据列表"
    : "请查看详细日志排查原因");
  const closeAriaLabel = toast.syncKind ? "关闭同步提示" : "关闭提示";

  return (
    <div className="sync-toast-container">
      <div
        className={`sync-toast sync-toast--${toast.type}`}
        onMouseEnter={onPauseAutoDismiss}
        onMouseLeave={onResumeAutoDismiss}
        onFocus={onPauseAutoDismiss}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
            onResumeAutoDismiss?.();
          }
        }}
      >
        <div
          className="sync-toast__lead"
          role={isError ? "alert" : "status"}
          aria-live={isError ? "assertive" : "polite"}
        >
          {isRunning ? (
            <svg
              className="spin-icon sync-toast__spinner"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              aria-hidden="true"
            >
              <path d="M21 12a9 9 0 1 1-6.219-8.56" />
            </svg>
          ) : isSuccess ? (
            <div className="sync-toast__badge sync-toast__badge--success" aria-hidden="true">
              ✓
            </div>
          ) : (
            <div className="sync-toast__badge sync-toast__badge--error" aria-hidden="true">
              ✕
            </div>
          )}

          <div className="sync-toast__copy">
            <span className="sync-toast__title" title={toast.message}>
              {toast.message}
            </span>
            <span className="sync-toast__detail" title={detailText}>
              {detailText}
            </span>
          </div>
        </div>

        <div className="sync-toast__actions">
          <button
            type="button"
            className={`sync-toast__action-btn sync-toast__action-btn--${toast.type}`}
            onClick={toast.onAction ?? onOpenJobs}
          >
            {toast.actionLabel ?? "前往账户与同步"}
          </button>
          {toast.secondaryActionLabel && toast.onSecondaryAction && (
            <button
              type="button"
              className="sync-toast__action-btn sync-toast__action-btn--secondary"
              onClick={toast.onSecondaryAction}
            >
              {toast.secondaryActionLabel}
            </button>
          )}
          <button
            type="button"
            className="btn btn-icon btn-xs btn-ghost sync-toast__close"
            onClick={onClose}
            aria-label={closeAriaLabel}
            title="关闭提示"
          >
            <UiIcon name="x" size={12} />
          </button>
        </div>
      </div>
    </div>
  );
}
