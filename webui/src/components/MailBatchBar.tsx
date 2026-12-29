import React from "react";
import { UiIcon } from "./ui/SvgIcon";

export type MailBatchAction = "read" | "unread" | "handled" | "spam" | "open";

interface MailBatchBarProps {
  selectedCount: number;
  pageCount: number;
  allPageSelected: boolean;
  busy?: boolean;
  isSpamView?: boolean;
  showSelectionControls?: boolean;
  onToggleSelectAllPage: () => void;
  onClearSelection: () => void;
  onBatchAction: (action: MailBatchAction) => void;
}

export function MailBatchBar({
  selectedCount,
  pageCount,
  allPageSelected,
  busy = false,
  isSpamView = false,
  showSelectionControls = true,
  onToggleSelectAllPage,
  onClearSelection,
  onBatchAction,
}: MailBatchBarProps) {
  if (selectedCount <= 0) return null;

  return (
    <div className="mail-batch-bar" role="region" aria-label="批量操作栏">
      {showSelectionControls ? (
        <div className="mail-batch-bar__summary">
          <strong className="mail-batch-bar__count">已选 {selectedCount} 封</strong>
          <div className="mail-batch-bar__summary-controls">
            {pageCount > 0 && (
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                disabled={busy}
                onClick={onToggleSelectAllPage}
              >
                {allPageSelected ? "取消全选" : "全选本页"}
              </button>
            )}
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              disabled={busy}
              onClick={onClearSelection}
            >
              清空
            </button>
          </div>
        </div>
      ) : (
        <span className="mail-batch-bar__count sr-only">已选 {selectedCount} 封</span>
      )}

      <div className="mail-batch-bar__actions">
        <button
          type="button"
          className="btn btn-secondary btn-xs"
          disabled={busy}
          title="标为已读"
          aria-label="标为已读"
          onClick={() => onBatchAction("read")}
        >
          <UiIcon name="mail-open" size={12} />
          <span>已读</span>
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-xs"
          disabled={busy}
          title="标为未读"
          aria-label="标为未读"
          onClick={() => onBatchAction("unread")}
        >
          <UiIcon name="mail" size={12} />
          <span>未读</span>
        </button>
        {isSpamView ? (
          <button
            type="button"
            className="btn btn-primary btn-xs"
            disabled={busy}
            title="移出垃圾邮件并恢复至收件箱"
            aria-label="移出垃圾邮件"
            onClick={() => onBatchAction("open")}
          >
            <UiIcon name="inbox" size={12} />
            <span>移出垃圾</span>
          </button>
        ) : (
          <>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              disabled={busy}
              title="标为已处理"
              aria-label="标为已处理"
              onClick={() => onBatchAction("handled")}
            >
              <UiIcon name="check-circle" size={12} />
              <span>已处理</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              disabled={busy}
              title="标为垃圾邮件"
              aria-label="标为垃圾邮件"
              onClick={() => onBatchAction("spam")}
            >
              <UiIcon name="ban" size={12} />
              <span>垃圾</span>
            </button>
          </>
        )}
      </div>
    </div>
  );
}
