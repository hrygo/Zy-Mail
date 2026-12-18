import React from "react";
import { ThreadSummary } from "../types";
import { formatThreadTimestamp, participantSummary } from "../thread-view";
import { PriorityBadge } from "./Badge";

export interface ThreadListProps {
  threads: ThreadSummary[];
  selectedAnchorId?: number;
  onSelect: (thread: ThreadSummary) => void;
}

function threadKey(thread: ThreadSummary): string {
  return thread.thread_id || `anchor-${thread.anchor_email_id}`;
}

export function ThreadList({ threads, selectedAnchorId, onSelect }: ThreadListProps) {
  return (
    <ul className="thread-list" role="list">
      {threads.map((thread) => {
        const selected = thread.anchor_email_id === selectedAnchorId;
        const sender = thread.latest_from_name || thread.latest_from_addr;
        return (
          <li key={threadKey(thread)}>
            <button
              type="button"
              className={selected ? "thread-row thread-row--selected" : "thread-row"}
              aria-current={selected ? "true" : undefined}
              onClick={() => onSelect(thread)}
            >
              <span className="thread-row__topline">
                <span className="thread-row__subject">{thread.subject || "(无主题)"}</span>
                {thread.highest_level && <PriorityBadge level={thread.highest_level} />}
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
  );
}
