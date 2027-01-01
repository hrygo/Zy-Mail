import React, { useMemo, useState } from "react";
import { ThreadSummary } from "../types";
import { formatThreadTimestamp, participantSummary } from "../thread-view";
import { PriorityBadge } from "./Badge";
import { RowContextMenu, type RowContextMenuItem } from "./ui/RowContextMenu";
import { normalizePriorityCode } from "../utils/priority-labels";

export interface ThreadListProps {
  threads: ThreadSummary[];
  selectedAnchorId?: number;
  isSpamView?: boolean;
  onSelect: (thread: ThreadSummary) => void;
  onReplyLatest?: (thread: ThreadSummary, scope: "sender" | "all") => void;
  onForwardLatest?: (thread: ThreadSummary) => void;
}

function threadKey(thread: ThreadSummary): string {
  return thread.thread_id || `anchor-${thread.anchor_email_id}`;
}

export function ThreadList({
  threads,
  selectedAnchorId,
  isSpamView = false,
  onSelect,
  onReplyLatest,
  onForwardLatest,
}: ThreadListProps) {
  const [contextMenu, setContextMenu] = useState<{
    thread: ThreadSummary;
    anchorPoint: { x: number; y: number };
    triggerEl: HTMLElement | null;
  } | null>(null);

  const contextMenuItems = useMemo<RowContextMenuItem[]>(() => {
    if (!contextMenu) return [];
    const target = contextMenu.thread;
    const copySubject = () => {
      const text = target.subject || "(无主题)";
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(text).catch(() => {});
      }
    };

    if (isSpamView) {
      return [
        {
          id: "open-thread",
          label: "打开隔离会话",
          icon: "mail-open",
          onSelect: () => onSelect(target),
        },
        {
          id: "copy-subject",
          label: "复制主题",
          icon: "clipboard",
          dividerBefore: true,
          onSelect: copySubject,
        },
      ];
    }

    const items: RowContextMenuItem[] = [
      {
        id: "open-thread",
        label: "打开会话",
        icon: "mail-open",
        onSelect: () => onSelect(target),
      },
    ];
    if (onReplyLatest) {
      items.push(
        {
          id: "reply-latest",
          label: "回复最新邮件",
          icon: "reply",
          onSelect: () => onReplyLatest(target, "sender"),
        },
        {
          id: "reply-all",
          label: "回复全部",
          icon: "reply-all",
          onSelect: () => onReplyLatest(target, "all"),
        },
      );
    }
    if (onForwardLatest) {
      items.push({
        id: "forward-latest",
        label: "转发最新邮件",
        icon: "forward",
        onSelect: () => onForwardLatest(target),
      });
    }
    items.push({
      id: "copy-subject",
      label: "复制主题",
      icon: "clipboard",
      dividerBefore: true,
      onSelect: copySubject,
    });
    return items;
  }, [contextMenu, isSpamView, onForwardLatest, onReplyLatest, onSelect]);

  return (
    <>
      <ul className="thread-list" role="list">
        {threads.map((thread) => {
          const selected = thread.anchor_email_id === selectedAnchorId;
          const sender = thread.latest_from_name || thread.latest_from_addr;
          return (
            <li
              key={threadKey(thread)}
              onContextMenu={(event) => {
                if (event.shiftKey) return;
                event.preventDefault();
                event.stopPropagation();
                const triggerEl = event.currentTarget.querySelector<HTMLElement>(".thread-row");
                setContextMenu({
                  thread,
                  anchorPoint: { x: event.clientX, y: event.clientY },
                  triggerEl,
                });
              }}
            >
              <button
                type="button"
                className={selected ? "thread-row thread-row--selected" : "thread-row"}
                aria-current={selected ? "true" : undefined}
                onClick={() => onSelect(thread)}
              >
                <span className="thread-row__topline">
                  <span className="thread-row__subject">{thread.subject || "(无主题)"}</span>
                  {thread.highest_level && normalizePriorityCode(thread.highest_level) !== "P2" && <PriorityBadge level={thread.highest_level} />}
                  <time dateTime={thread.latest_date}>{formatThreadTimestamp(thread.latest_date)}</time>
                </span>
                <span className="thread-row__meta">
                  {sender && <span className="thread-row__sender">{sender}</span>}
                  <span className="thread-row__stats">
                    <span className="thread-row__count">{thread.message_count} 封</span>
                    <span className="thread-row__flow">{thread.inbound_count} 收 · {thread.outbound_count} 发</span>
                    <span className={`thread-row__direction ${thread.latest_direction === "inbound" ? "thread-row__direction--inbound" : "thread-row__direction--outbound"}`}>
                      {thread.latest_direction === "inbound" ? "最新收到" : "最新发出"}
                    </span>
                  </span>
                </span>
                <span className="thread-row__participants">{participantSummary(thread.participants, thread.participant_count)}</span>
                <span className="thread-row__snippet">{thread.latest_snippet || "暂无摘要"}</span>
                {(thread.unread_count > 0 || thread.attachment_count > 0 || thread.pending_action_count > 0) && (
                  <span className="thread-row__signals">
                    {thread.unread_count > 0 && <span className="thread-row__signal thread-row__signal--unread">{thread.unread_count} 未读</span>}
                    {thread.attachment_count > 0 && <span className="thread-row__signal">{thread.attachment_count} 附件</span>}
                    {thread.pending_action_count > 0 && <span className="thread-row__signal thread-row__signal--action">{thread.pending_action_count} 待办</span>}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
      <RowContextMenu
        open={Boolean(contextMenu)}
        anchorPoint={contextMenu?.anchorPoint ?? null}
        items={contextMenuItems}
        ariaLabel="会话操作菜单"
        onClose={() => setContextMenu(null)}
        restoreFocusTo={contextMenu?.triggerEl}
      />
    </>
  );
}
