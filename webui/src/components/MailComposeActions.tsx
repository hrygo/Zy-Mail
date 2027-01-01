import React, { useEffect, useId, useRef, useState } from "react";
import { isSpamEmail, type Mail } from "../types";
import type { HumanComposeLaunch } from "./ComposeMailView";
import { UiIcon } from "./ui/SvgIcon";

type ComposeSource = Pick<Mail, "id" | "subject" | "from_name" | "from_addr" | "direction" | "triage_state" | "intent"> & { date?: string };

export interface MailComposeActionsProps {
  mail: ComposeSource;
  onOpenHumanCompose?: (launch: HumanComposeLaunch) => void;
  compact?: boolean;
  latest?: boolean;
  merged?: boolean;
  blockedReason?: string;
  /** Reply and forward carry the original attachments; the label must say so. */
  attachmentCount?: number;
  /** Suppress the inline unavailable-reason paragraph inside fixed-height toolbars. */
  hideHint?: boolean;
}

/** All reading surfaces hand the same source ID and explicit intent to compose.
 * Recipient expansion and Coremail thread identity remain server-owned. */
export function MailComposeActions({
  mail,
  onOpenHumanCompose,
  compact = false,
  latest = false,
  merged = false,
  blockedReason,
  attachmentCount = 0,
  hideHint = false,
}: MailComposeActionsProps) {
  const hintId = useId();
  const [menuOpen, setMenuOpen] = useState(false);
  const splitRef = useRef<HTMLDivElement>(null);
  const toggleBtnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const outbound = mail.direction === "outbound";
  const subject = mail.subject || "无主题";
  const target = outbound ? "原收件人" : (mail.from_name?.trim() || mail.from_addr?.trim() || "原发件人");
  const unavailableReason = blockedReason
    || (isSpamEmail(mail) ? "垃圾邮件已禁用回复与转发，请先确认邮件并移出垃圾。" : "")
    || (!Number.isSafeInteger(mail.id) || mail.id < 1 ? "原邮件定位信息不可用，无法回复或转发。" : "")
    || (!onOpenHumanCompose ? "当前视图无法打开写邮件，请返回邮箱后重试。" : "");
  const attachmentNote = attachmentCount > 0 ? `；将一并带入原信 ${attachmentCount} 个附件` : "";
  const hint = unavailableReason;
  const showHint = Boolean(unavailableReason) && !hideHint;
  const replyLabel = merged
    ? (outbound ? (latest ? "跟进最新" : "跟进") : (latest ? "回复最新" : "回复"))
    : (outbound ? (latest ? "继续跟进最新" : "继续跟进") : (latest ? "回复最新" : "回复发件人"));
  const open = (mode: "reply" | "forward", replyScope?: "sender" | "all") => {
    if (unavailableReason) return;
    setMenuOpen(false);
    onOpenHumanCompose?.({
      mode,
      sourceEmailId: mail.id,
      ...(replyScope ? { replyScope } : {}),
    });
  };

  useEffect(() => {
    setMenuOpen(false);
  }, [mail.id, unavailableReason]);

  useEffect(() => {
    if (!menuOpen) return;
    const frame = requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    });
    const handlePointerDown = (event: MouseEvent) => {
      if (splitRef.current && !splitRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(false);
        toggleBtnRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [menuOpen]);

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!menuOpen) return;
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') || []);
    if (items.length === 0) return;
    const currentIdx = items.findIndex((item) => item === document.activeElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(currentIdx + 1) % items.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(currentIdx <= 0 ? items.length - 1 : currentIdx - 1)]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  return (
    <div className={`mail-compose-actions${compact ? " mail-compose-actions--compact" : ""}${unavailableReason ? " mail-compose-actions--unavailable" : ""}`}>
      <div className="mail-compose-actions__buttons" role="group" aria-label={`针对“${subject}”${mail.date ? `（${mail.date}）` : ""}撰写邮件`} aria-describedby={showHint ? hintId : undefined}>
        {merged ? (
          <div
            className={`mail-compose-split ${compact ? "mail-compose-split--secondary" : "mail-compose-split--primary"}${unavailableReason ? " mail-compose-split--disabled" : ""}${menuOpen ? " mail-compose-split--open" : ""}`}
            ref={splitRef}
            onKeyDown={(event) => {
              if (event.key === "Escape" && menuOpen) {
                event.preventDefault();
                event.stopPropagation();
                setMenuOpen(false);
                toggleBtnRef.current?.focus();
              }
            }}
          >
            <button
              type="button"
              className={`btn btn-sm ${compact ? "btn-secondary" : "btn-primary"} mail-compose-split__main`}
              disabled={Boolean(unavailableReason)}
              aria-describedby={showHint ? hintId : undefined}
              title={unavailableReason || `${outbound ? "继续发给原收件人" : `回复发件人 ${target}`}（引用“${subject}”${attachmentNote}）`}
              onClick={() => open("reply", "sender")}
            >
              <UiIcon name="reply" size={13} /> {replyLabel}
            </button>
            <button
              ref={toggleBtnRef}
              type="button"
              className={`btn btn-sm ${compact ? "btn-secondary" : "btn-primary"} mail-compose-split__toggle`}
              disabled={Boolean(unavailableReason)}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-label="更多回复与转发选项"
              aria-describedby={showHint ? hintId : undefined}
              title={unavailableReason || undefined}
              onClick={() => setMenuOpen((prev) => !prev)}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown" && !menuOpen) {
                  event.preventDefault();
                  setMenuOpen(true);
                }
              }}
            >
              <UiIcon name="chevron-down" size={12} className="mail-compose-split__caret" />
            </button>
            {menuOpen && !unavailableReason && (
              <div
                ref={menuRef}
                className="mail-compose-split__menu"
                role="menu"
                aria-label="更多回复与转发选项"
                onKeyDown={handleMenuKeyDown}
              >
                <button
                  type="button"
                  role="menuitem"
                  className="mail-compose-split__item"
                  title={`回复“${subject}”的${outbound ? "原收件人与抄送人" : "发件人、其他原收件人与抄送人"}；发送前可调整${attachmentNote}`}
                  onClick={() => open("reply", "all")}
                >
                  <UiIcon name="reply-all" size={13} /> 回复全部
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="mail-compose-split__item"
                  title={`转发“${subject}”；在撰写页选择收件人并检查原信引用与附件${attachmentNote}`}
                  onClick={() => open("forward")}
                >
                  <UiIcon name="forward" size={13} /> 转发
                </button>
              </div>
            )}
          </div>
        ) : (
          <>
            <button
              type="button"
              className={`btn btn-sm ${compact ? "btn-secondary" : "btn-primary"}`}
              disabled={Boolean(unavailableReason)}
              aria-describedby={showHint ? hintId : undefined}
              title={unavailableReason || `${outbound ? "继续发给原收件人" : `回复发件人 ${target}`}（引用“${subject}”${attachmentNote}）`}
              onClick={() => open("reply", "sender")}
            >
              <UiIcon name="reply" size={13} /> {replyLabel}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              disabled={Boolean(unavailableReason)}
              aria-describedby={showHint ? hintId : undefined}
              title={unavailableReason || `回复“${subject}”的${outbound ? "原收件人与抄送人" : "发件人、其他原收件人与抄送人"}；发送前可调整${attachmentNote}`}
              onClick={() => open("reply", "all")}
            >
              <UiIcon name="reply-all" size={13} /> 回复全部
            </button>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              disabled={Boolean(unavailableReason)}
              aria-describedby={showHint ? hintId : undefined}
              title={unavailableReason || `转发“${subject}”；在撰写页选择收件人并检查原信引用与附件${attachmentNote}`}
              onClick={() => open("forward")}
            >
              <UiIcon name="forward" size={13} /> 转发
            </button>
          </>
        )}
      </div>
      {showHint && <p id={hintId} className="mail-compose-actions__hint">{hint}</p>}
    </div>
  );
}
