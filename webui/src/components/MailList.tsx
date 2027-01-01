import React, { useEffect, useMemo, useRef, useState } from "react";
import { isSpamEmail, Mail } from "../types";
import { PriorityBadge } from "./Badge";
import { cleanSnippet, formatThreadTimestamp } from "../thread-view";
import { RowContextMenu, type RowContextMenuItem } from "./ui/RowContextMenu";
import { UiIcon } from "./ui/SvgIcon";
import { normalizePriorityCode } from "../utils/priority-labels";

interface MailListProps {
  folder: "inbound" | "outbound" | "all";
  mails: Mail[];
  selectedId?: number;
  selectedIds?: ReadonlySet<number>;
  ariaLabel?: string;
  isSpamView?: boolean;
  sessionReadOnly?: boolean;
  batchModeActive?: boolean;
  onSelect: (mail: Mail) => void;
  onToggleSelect?: (mail: Mail, shiftKey: boolean) => void;
  onToggleRead?: (mail: Mail, isRead: boolean) => void;
  onToggleTriage?: (mail: Mail, state: "open" | "handled") => void;
  onOpenAttachmentMatch?: (mail: Mail) => void;
  onReply?: (mail: Mail, scope: "sender" | "all") => void;
  onForward?: (mail: Mail) => void;
  onMoveToSpam?: (mail: Mail) => void;
  onRestoreFromSpam?: (mail: Mail) => void;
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
  sessionReadOnly = false,
  batchModeActive = false,
  onToggleSelect,
  onToggleRead,
  onToggleTriage,
  onOpenAttachmentMatch,
  onReply,
  onForward,
  onMoveToSpam,
  onRestoreFromSpam,
}: MailListProps) {
  const listRef = useRef<HTMLUListElement>(null);
  const [contextMenu, setContextMenu] = useState<{
    mail: Mail;
    x: number;
    y: number;
    triggerEl: HTMLElement | null;
  } | null>(null);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const active = document.activeElement;
    if (!(active instanceof HTMLInputElement) || !active.classList.contains("mail-row__checkbox")) return;
    if (!listRef.current?.contains(active)) return;
    if (active.getAttribute("aria-hidden") === "true") {
      const rowSelect = active.closest("li.mail-row")?.querySelector<HTMLButtonElement>(".mail-row__select");
      if (rowSelect) rowSelect.focus();
      else active.blur();
    }
  }, [batchModeActive, selectedIds]);

  const contextMenuItems = useMemo<RowContextMenuItem[]>(() => {
    if (!contextMenu) return [];
    const targetMail = contextMenu.mail;
    const isOutbound = folder === "outbound" || (folder === "all" && targetMail.direction === "outbound");
    const targetIsSpam = isSpamView || isSpamEmail(targetMail);
    const items: RowContextMenuItem[] = [];

    const copySubject = () => {
      const text = targetMail.subject || "(无主题)";
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(text).catch(() => {});
      }
    };

    if (targetIsSpam) {
      if (onRestoreFromSpam) {
        items.push({
          id: "restore-spam",
          label: "移出垃圾邮件",
          icon: "reply",
          onSelect: () => onRestoreFromSpam(targetMail),
        });
      }
      if (!isOutbound && onToggleRead) {
        items.push({
          id: "toggle-read",
          label: targetMail.is_read === 0 ? "标为已读" : "标为未读",
          icon: targetMail.is_read === 0 ? "mail-open" : "mail",
          onSelect: () => onToggleRead(targetMail, targetMail.is_read === 0),
        });
      }
      items.push({
        id: "copy-subject",
        label: "复制主题",
        icon: "clipboard",
        dividerBefore: items.length > 0,
        onSelect: copySubject,
      });
      return items;
    }

    if (onReply) {
      items.push(
        {
          id: "reply",
          label: "回复",
          icon: "reply",
          onSelect: () => onReply(targetMail, "sender"),
        },
        {
          id: "reply-all",
          label: "回复全部",
          icon: "reply-all",
          onSelect: () => onReply(targetMail, "all"),
        },
      );
    }
    if (onForward) {
      items.push({
        id: "forward",
        label: "转发",
        icon: "forward",
        onSelect: () => onForward(targetMail),
      });
    }

    let addedStateGroup = false;
    const ensureStateDivider = () => {
      if (!addedStateGroup && items.length > 0) {
        addedStateGroup = true;
        return true;
      }
      addedStateGroup = true;
      return false;
    };

    if (!isOutbound && onToggleRead) {
      items.push({
        id: "toggle-read",
        label: targetMail.is_read === 0 ? "标为已读" : "标为未读",
        icon: targetMail.is_read === 0 ? "mail-open" : "mail",
        dividerBefore: ensureStateDivider(),
        onSelect: () => onToggleRead(targetMail, targetMail.is_read === 0),
      });
    }
    if (!isOutbound && onToggleTriage) {
      const handled = targetMail.triage_state === "handled";
      items.push({
        id: "toggle-triage",
        label: handled ? "恢复待处理" : "标为已处理",
        icon: "check-circle",
        dividerBefore: ensureStateDivider(),
        onSelect: () => onToggleTriage(targetMail, handled ? "open" : "handled"),
      });
    }
    if (!isOutbound && onMoveToSpam) {
      items.push({
        id: "move-spam",
        label: "移至垃圾邮件",
        icon: "ban",
        danger: true,
        dividerBefore: ensureStateDivider(),
        onSelect: () => onMoveToSpam(targetMail),
      });
    }

    items.push({
      id: "copy-subject",
      label: "复制主题",
      icon: "clipboard",
      dividerBefore: items.length > 0,
      onSelect: copySubject,
    });
    return items;
  }, [contextMenu, folder, isSpamView, onForward, onMoveToSpam, onReply, onRestoreFromSpam, onToggleRead, onToggleTriage]);

  return (
    <>
    <ul ref={listRef} className={batchModeActive ? "mail-list mail-list--batch-active" : "mail-list"} role="list" aria-label={ariaLabel}>
      {mails.map((mail) => {
        const isSelected = selectedId === mail.id;
        const isChecked = Boolean(selectedIds?.has(mail.id));
        const isOutbound = folder === "outbound" || (folder === "all" && mail.direction === "outbound");
        const hasSelectControl = Boolean(onToggleSelect) && !isOutbound;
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

        const showPriorityBadge = Boolean(mail.level && normalizePriorityCode(mail.level) !== "P2");
        const checkboxInteractive = batchModeActive || isChecked;
        const hasGutter = hasReadControl || (hasSelectControl && checkboxInteractive);

        const rowClassName = [
          "mail-row",
          isSelected ? "mail-row--selected" : "",
          isUnread ? "mail-row--unread" : "",
          hasSelectControl ? "mail-row--selectable" : "",
          hasGutter ? "mail-row--has-gutter" : "",
          isChecked ? "mail-row--checked" : "",
        ].filter(Boolean).join(" ");

        return (
          <li
            key={mail.id}
            className={rowClassName}
            aria-current={isSelected ? "true" : undefined}
            onContextMenu={(event) => {
              if (event.shiftKey) return;
              event.preventDefault();
              event.stopPropagation();
              const triggerEl = event.currentTarget.querySelector<HTMLElement>(".mail-row__select");
              setContextMenu({
                mail,
                x: event.clientX,
                y: event.clientY,
                triggerEl,
              });
            }}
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
                  tabIndex={checkboxInteractive ? 0 : -1}
                  aria-hidden={!checkboxInteractive || undefined}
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

              <span className="mail-row__topline">
                <span className="mail-row__subject-group">
                  <span className={isUnread ? "mail-row__subject mail-row__subject--unread" : "mail-row__subject"}>
                    {mail.subject || "(无主题)"}
                  </span>
                </span>
                {showPriorityBadge && <PriorityBadge level={mail.level} />}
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
              {sessionReadOnly && (
                <span className="mail-row__cached-badge" data-testid="mail-row-cached-badge" title="Coremail 会话已过期，当前显示离线缓存（只读）">
                  已缓存 · 只读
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
    <RowContextMenu
      open={contextMenu !== null}
      anchorPoint={contextMenu ? { x: contextMenu.x, y: contextMenu.y } : null}
      ariaLabel={contextMenu ? `邮件操作：${contextMenu.mail.subject || "(无主题)"}` : "邮件操作"}
      items={contextMenuItems}
      restoreFocusTo={contextMenu?.triggerEl}
      onClose={() => setContextMenu(null)}
    />
    </>
  );
}
