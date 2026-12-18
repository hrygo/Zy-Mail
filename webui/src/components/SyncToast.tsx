import React from "react";

export interface SyncToastInfo {
  id: string;
  message: string;
  detail?: string;
  type: "running" | "success" | "error";
  syncKind?: "fetch" | "fetchSent";
  actionLabel?: string;
  onAction?: () => void;
}

interface SyncToastProps {
  toast: SyncToastInfo | null;
  onClose: () => void;
  onOpenJobs: () => void;
}

export function SyncToast({ toast, onClose, onOpenJobs }: SyncToastProps) {
  if (!toast) return null;

  const isRunning = toast.type === "running";
  const isSuccess = toast.type === "success";
  const isError = toast.type === "error";

  return (
    <div className="sync-toast-container">
      <div
        className={`sync-toast sync-toast--${toast.type}`}
        role={isError ? "alert" : "status"}
        aria-live={isError ? "assertive" : "polite"}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10, flex: 1, minWidth: 0 }}>
          {isRunning ? (
            <svg
              className="spin-icon"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              style={{ flexShrink: 0 }}
              aria-hidden="true"
            >
              <path d="M21 12a9 9 0 1 1-6.219-8.56" />
            </svg>
          ) : isSuccess ? (
            <div
              aria-hidden="true"
              style={{
                width: 20,
                height: 20,
                borderRadius: "var(--radius-full)",
                background: "var(--status-success-fg)",
                color: "var(--color-white)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: "var(--font-sm)",
                fontWeight: "var(--weight-bold)",
                flexShrink: 0,
              }}
            >
              ✓
            </div>
          ) : (
            <div
              aria-hidden="true"
              style={{
                width: 20,
                height: 20,
                borderRadius: "var(--radius-full)",
                background: "var(--toast-danger-bg)",
                color: "var(--color-white)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: "var(--font-sm)",
                fontWeight: "var(--weight-bold)",
                flexShrink: 0,
              }}
            >
              ✕
            </div>
          )}

          <div style={{ display: "flex", flexDirection: "column", gap: 1, minWidth: 0, overflow: "hidden" }}>
            <span className="sync-toast__title" title={toast.message}>
              {toast.message}
            </span>
            <span className="sync-toast__detail">
              {toast.detail ?? (isRunning
                ? "后台正在抓取增量邮件，不会修改已读状态"
                : isSuccess
                ? "已成功同步并更新数据列表"
                : "请查看详细日志排查原因")}
            </span>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <button
            type="button"
            onClick={toast.onAction ?? onOpenJobs}
            style={{
              padding: "3px 8px",
              borderRadius: "var(--radius-sm)",
              border: `1px solid ${
                isRunning ? "var(--status-info-border)" : isSuccess ? "var(--status-success-border)" : "var(--status-danger-border)"
              }`,
              background: "var(--surface-default)",
              color: isRunning ? "var(--status-info-fg)" : isSuccess ? "var(--status-success-fg)" : "var(--status-danger-fg)",
              fontSize: "var(--font-xs)",
              fontWeight: "var(--weight-bold)",
              cursor: "pointer",
            }}
          >
            {toast.actionLabel ?? "查看日志"}
          </button>
          <button
            type="button"
            className="sync-toast__close"
            onClick={onClose}
            aria-label="关闭同步提示"
            title="关闭提示"
          >
            ✕
          </button>
        </div>
      </div>
    </div>
  );
}
