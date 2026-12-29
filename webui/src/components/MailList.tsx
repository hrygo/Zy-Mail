import React from "react";
import { isSpamEmail, Mail } from "../types";
import { PriorityBadge } from "./Badge";
import { cleanSnippet, formatThreadTimestamp } from "../thread-view";
import { UiIcon } from "./ui/SvgIcon";

interface MailListProps {
  folder: "inbound" | "outbound" | "all";
  mails: Mail[];
  selectedId?: number;
  selectedIds?: ReadonlySet<number>;
  ariaLabel?: string;
  isSpamView?: boolean;
  onSelect: (mail: Mail) => void;
  onToggleSelect?: (mail: Mail, shiftKey: boolean) => void;
  onToggleRead?: (mail: Mail, isRead: boolean) => void;
  onToggleTriage?: (mail: Mail, state: "open" | "handled") => void;
  onOpenAttachmentMatch?: (mail: Mail) => void;
}

function parseAddressList(value: string | string[] | undefined): string[] {
  if (Array.isArray(value)) return value.map(String).map((item) => item.trim()).filter(Boolean);
  const text = String(value || "").trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed.map(String).map((item) => item.trim()).filter(Boolean);
  } catch {}
  return [text];
}

function matchSnippetNode(mail: Mail) {
  const excerpt = mail.match_excerpt;
  if (
    !excerpt
    || !excerpt.text
    || excerpt.highlight_start < 0
    || excerpt.highlight_end <= excerpt.highlight_start
    || excerpt.highlight_end > excerpt.text.length
  ) {
    return cleanSnippet(mail.snippet);
  }
  return (
    <>
      {excerpt.text.slice(0, excerpt.highlight_start)}
      <mark className="mail-row__match-highlight">
        {excerpt.text.slice(excerpt.highlight_start, excerpt.highlight_end)}
      </mark>
      {excerpt.text.slice(excerpt.highlight_end)}
    </>
  );
}

export function MailList({ folder, mails, selectedId, selectedIds, onSelect,
  ariaLabel,
  isSpamView = false,
  onToggleSelect,
  onToggleRead,
  onToggleTriage,
  onOpenAttachmentMatch,
}: MailListProps) {
  return (
    <ul className="mail-list" role="list" aria-label={ariaLabel}>
      {mails.map((mail) => {
        const isSelected = selectedId === mail.id;
        const isChecked = Boolean(selectedIds?.has(mail.id));
        const hasSelectControl = Boolean(onToggleSelect);
        const isOutbound = folder === "outbound" || (folder === "all" && mail.direction === "outbound");
        const isSpamMail = isSpamEmail(mail);
        const recipientList = parseAddressList(mail.to_list);
        const primaryRecipient = (recipientList.length > 0 ? recipientList[0] : mail.to_addr) || "未知收件人";
        const fullRecipients = recipientList.length > 0
          ? [...recipientList, ...parseAddressList(mail.cc_list)].join(", ")
          : [mail.to_addr, mail.cc_addr].filter(Boolean).join(", ");
        const senderName = mail.from_name?.trim() || "";
        const senderAddr = mail.from_addr?.trim() || "";
        const inboundMetaText = isSpamView
          ? (senderName && senderAddr && senderName.toLowerCase() !== senderAddr.toLowerCase()
            ? `${senderName} <${senderAddr}>`
            : senderAddr || senderName || "未知发件人")
          : (senderName || senderAddr || "未知发件人");
        const metaText =
          !isOutbound
            ? inboundMetaText
            : primaryRecipient
            ? `发至: ${primaryRecipient}${recipientList.length > 1 ? ` 等 ${recipientList.length} 人` : ""}`
            : "未知收件人";

        const isUnread = mail.is_read === 0;
        const displaySnippet = cleanSnippet(mail.snippet);
        const displayMatchSnippet = matchSnippetNode(mail);
        const showReadToggle = !isOutbound;
        const hasReadControl = showReadToggle && (isUnread || Boolean(onToggleRead));
        const readControl = !showReadToggle ? null : isUnread ? (
          onToggleRead ? (
            <button
              type="button"
              className="mail-row__read-toggle"
              title="点击标记为已读"
              aria-label="标记为已读"
              onClick={() => onToggleRead(mail, true)}
            >
              <span className="mail-row__read-indicator mail-row__read-indicator--unread" />
            </button>
          ) : (
            <span className="mail-row__read-toggle mail-row__read-toggle--static" aria-hidden="true">
              <span className="mail-row__read-indicator mail-row__read-indicator--unread" />
            </span>
          )
        ) : onToggleRead ? (
          <button
            type="button"
            className="mail-row__read-toggle mail-row__read-toggle--read"
            title="点击标记为未读"
            aria-label="标记为未读"
            onClick={() => onToggleRead(mail, false)}
          >
            <span className="mail-row__read-indicator mail-row__read-indicator--read" />
          </button>
        ) : null;

        const rowClassName = [
          "mail-row",
          isSelected ? "mail-row--selected" : "",
          hasSelectControl ? "mail-row--selectable" : "",
          isChecked ? "mail-row--checked" : "",
        ].filter(Boolean).join(" ");

        return (
          <li
            key={mail.id}
            className={rowClassName}
            aria-current={isSelected ? "true" : undefined}
          >
            {hasSelectControl && (
              <label
                className="mail-row__checkbox-hit"
                onMouseDown={(event) => {
                  if (event.shiftKey) event.preventDefault();
                }}
                onClick={(event) => event.stopPropagation()}
              >
                <input
                  type="checkbox"
                  className="mail-row__checkbox"
                  checked={isChecked}
                  aria-label={`选择邮件：${mail.subject || "(无主题)"}`}
                  onChange={() => {}}
                  onClick={(event) => {
                    event.stopPropagation();
                    onToggleSelect?.(mail, event.shiftKey);
                  }}
                />
              </label>
            )}
            {readControl}
            <button
              type="button"
              className="mail-row__select"
              data-mail-id={mail.id}
              onMouseDown={(event) => {
                if (hasSelectControl && event.shiftKey) event.preventDefault();
              }}
              onClick={(event) => {
                if (hasSelectControl && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  onToggleSelect?.(mail, false);
                  return;
                }
                if (hasSelectControl && event.shiftKey) {
                  event.preventDefault();
                  onToggleSelect?.(mail, true);
                  return;
                }
                onSelect(mail);
              }}
            >
              <span className="mail-row__topline">
                <span className={hasReadControl ? "mail-row__subject-group mail-row__subject-group--with-read-control" : "mail-row__subject-group"}>
                  <span className={isUnread ? "mail-row__subject mail-row__subject--unread" : "mail-row__subject"}>
                    {mail.subject || "(无主题)"}
                  </span>
                </span>
                {mail.level && !(isSpamView && mail.level === "P2") && <PriorityBadge level={mail.level} />}
              </span>

              <span className="mail-row__meta">
                {folder === "all" && <span className={isOutbound ? "mail-row__direction mail-row__direction--outbound" : "mail-row__direction mail-row__direction--inbound"}>{isOutbound ? "发件" : "收件"}</span>}
                <span
                  className="mail-row__meta-info"
                  title={isOutbound
                    ? (fullRecipients || undefined)
                    : (isSpamView || isSpamMail) && senderAddr && senderName && senderName !== senderAddr
                      ? `${senderName} <${senderAddr}>`
                      : (mail.from_name || mail.from_addr)}
                >
                  {metaText}
                </span>
                <time dateTime={mail.date}>{formatThreadTimestamp(mail.date)}</time>
              </span>

              {(displaySnippet || mail.match_excerpt) && (
                <span className="mail-row__snippet">
                  {displayMatchSnippet}
                </span>
              )}
            </button>

            <span className="mail-row__signals">
              {mail.match_fields?.map((field) => (
                <span className="mail-row__match-field" key={field}>
                  {{ sender: "命中发件人", subject: "命中主题", body: "命中正文", attachment_name: "命中附件名称", attachment_summary: "命中附件摘要" }[field]}
                </span>
              ))}
              {mail.match_excerpt?.attachment_name && (
                onOpenAttachmentMatch ? (
                  <button
                    type="button"
                    className="mail-row__match-attachment mail-row__match-attachment--action"
                    aria-label={`打开命中附件：${mail.match_excerpt.attachment_name}`}
                    title="打开命中附件"
                    onClick={(event) => {
                      event.stopPropagation();
                      onOpenAttachmentMatch(mail);
                    }}
                  >
                    命中附件：{mail.match_excerpt.attachment_name}
                  </button>
                ) : (
                  <span className="mail-row__match-attachment">命中附件：{mail.match_excerpt.attachment_name}</span>
                )
              )}
              {!isSpamView && isSpamMail && (
                <span className="mail-row__spam-badge">
                  <UiIcon name="ban" size={11} /> 垃圾邮件
                </span>
              )}
              {mail.triage_state === "handled" && (
                <button
                  type="button"
                  className={onToggleTriage ? "mail-row__triage-toggle mail-row__triage-toggle--actionable" : "mail-row__triage-toggle"}
                  title="点击标记为未处理"
                  aria-label="标记为未处理"
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleTriage?.(mail, "open");
                  }}
                >
                  ✓ 已处理
                </button>
              )}

              {mail.reply_status === "replied" && (
                <span className="mail-row__reply-status">
                  <UiIcon name="reply" size={11} /> 已回复
                </span>
              )}

              {Boolean(mail.has_attachment) && (
                <span className="mail-row__attachment">
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                    <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                  </svg>
                  附件
                </span>
              )}
              {Boolean(mail.action_count && mail.action_count > 0) && (
                <span className="mail-row__action-count">
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                    <path d="M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10z" />
                    <path d="m9 12 2 2 4-4" />
                  </svg>
                  待办 ({mail.action_count})
                </span>
              )}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
