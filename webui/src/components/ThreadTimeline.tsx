import React, { useCallback, useEffect, useRef, useState } from "react";
import { isSpamEmail, MailDetailData, MailDetailTab, ThreadData, ThreadMail } from "../types";
import { PriorityBadge } from "./Badge";
import { RichEmailBody } from "./RichEmailBody";
import { MailComposeActions } from "./MailComposeActions";
import { UiIcon } from "./ui/SvgIcon";
import type { HumanComposeLaunch } from "./ComposeMailView";

export type ThreadTimelineProps = {
  data: ThreadData;
  focusId: number;
  onOpenMail: (id: number, tab: MailDetailTab) => void;
  onOpenHumanCompose?: (launch: HumanComposeLaunch) => void;
  hideMessageComposeActions?: boolean;
  loadMailDetail?: MailDetailLoader;
  initialMailDetail?: MailDetailData;
  markRead?: (ids: number[], isRead: boolean, signal?: AbortSignal) => Promise<unknown>;
  onReadChange?: (emailId: number, isRead: boolean) => void;
};

export type MailDetailLoader = (id: number, signal: AbortSignal) => Promise<MailDetailData>;

export async function fetchMailDetail(id: number, signal: AbortSignal): Promise<MailDetailData> {
  const response = await fetch(`/api/emails/${id}`, { signal });
  let result: unknown;
  try {
    result = await response.json();
  } catch {
    throw new Error("无法加载邮件详情");
  }
  if (!response.ok) {
    const message = result && typeof result === "object" && typeof (result as { message?: unknown }).message === "string"
      ? (result as { message: string }).message
      : "无法加载邮件详情";
    throw new Error(message);
  }
  if (!result || typeof result !== "object" || !(result as { email?: unknown }).email) {
    throw new Error("无法加载邮件详情");
  }
  return result as MailDetailData;
}

type MailBodyState = {
  status: "loading" | "ready" | "error";
  detail?: MailDetailData;
  error?: string;
  readState?: "saving" | "saved" | "error";
  readError?: string;
};

function rawDate(date: string): string {
  return date.slice(0, 10);
}

function formatDate(date: string): string {
  const value = rawDate(date);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return value;
  return `${Number(match[2])}月${Number(match[3])}日`;
}

function senderName(mail: ThreadMail): string {
  return mail.from_name?.trim() || mail.from_addr?.trim() || "未知发件人";
}

function collapsedSummary(body: string | undefined): string {
  const raw = body || "";
  const stripped = raw
    .split(/\r?\n?(?:[-_]{2,}\s*(?:原始邮件|Original Message)\s*[-_]{2,}|发件人[:：]\s*.*?(?:发送日期|时间|Date)[:：]|From:\s*.*?(?:Sent|Date):)/i)[0]
    .replace(/\s+/g, " ")
    .trim();
  const normalized = stripped || raw.replace(/\s+/g, " ").trim();
  if (normalized.length <= 120) return normalized;
  return `${normalized.slice(0, 120).trimEnd()}…`;
}

function compareMailDates(left: string | undefined, right: string | undefined): number {
  const leftTime = Date.parse(String(left || ""));
  const rightTime = Date.parse(String(right || ""));
  if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) return leftTime - rightTime;
  if (Number.isFinite(leftTime) && !Number.isFinite(rightTime)) return 1;
  if (!Number.isFinite(leftTime) && Number.isFinite(rightTime)) return -1;
  return String(left || "").localeCompare(String(right || ""));
}

export function compareThreadMailNewestFirst(left: ThreadMail, right: ThreadMail): number {
  const dateCompare = compareMailDates(right.date, left.date);
  return dateCompare || (Number(right.id) || 0) - (Number(left.id) || 0);
}

/** Calendar day in the reader's zone: the same instant can arrive as `.000Z` or `+08:00`. */
function groupDay(date: string | undefined): string {
  const raw = rawDate(String(date || ""));
  const time = Date.parse(String(date || ""));
  if (!Number.isFinite(time)) return raw;
  const local = new Date(time);
  return `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, "0")}-${String(local.getDate()).padStart(2, "0")}`;
}

function groupConsecutiveByDate(emails: ThreadMail[]): Array<{ date: string; mail: ThreadMail } | { date: string }> {
  const result: Array<{ date: string; mail?: ThreadMail }> = [];
  let lastDate: string | undefined;
  emails.forEach((mail) => {
    const date = groupDay(mail.date);
    if (date !== lastDate) {
      result.push({ date });
      lastDate = date;
    }
    result.push({ date, mail });
  });
  return result as Array<{ date: string; mail: ThreadMail } | { date: string }>;
}

function senderInitial(name: string): string {
  const trimmed = name.trim();
  return trimmed ? trimmed.charAt(0).toUpperCase() : "?";
}

function latestIdFor(list: ThreadMail[] | undefined): number | null {
  if (!list || list.length === 0) return null;
  const sorted = [...list].sort(compareThreadMailNewestFirst);
  return sorted[0]?.id ?? null;
}

export function ThreadTimeline({
  data,
  focusId,
  onOpenMail,
  onOpenHumanCompose,
  hideMessageComposeActions = false,
  loadMailDetail,
  initialMailDetail,
  markRead,
  onReadChange,
}: ThreadTimelineProps) {
  const [expandedIds, setExpandedIds] = useState<Set<number>>(() => {
    const id = latestIdFor(data.emails);
    return id !== null ? new Set([id]) : new Set();
  });
  const [bodyStates, setBodyStates] = useState<Map<number, MailBodyState>>(() => new Map());
  const messageRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const bodyControllers = useRef<Map<number, AbortController>>(new Map());
  const loadedDetails = useRef<Map<number, MailDetailData>>(new Map());
  const loaderRef = useRef<MailDetailLoader | undefined>(loadMailDetail);
  loaderRef.current = loadMailDetail;
  const markReadRef = useRef(markRead);
  markReadRef.current = markRead;
  const onReadChangeRef = useRef(onReadChange);
  onReadChangeRef.current = onReadChange;
  const emailsRef = useRef(data.emails || []);
  emailsRef.current = data.emails || [];
  const readAttemptedRef = useRef<Set<number>>(new Set());

  const markReadForMessage = useCallback((id: number, detail?: MailDetailData, signal?: AbortSignal) => {
    const summaryMail = emailsRef.current.find((mail) => mail.id === id);
    const mail = detail?.email || summaryMail;
    if (!mail || (detail?.email.direction ?? summaryMail?.direction) === "outbound") return;
    const currentReadState = detail?.email?.is_read ?? summaryMail?.is_read;
    const marker = markReadRef.current;
    if (currentReadState !== 0 || !marker || readAttemptedRef.current.has(id)) return;

    readAttemptedRef.current.add(id);
    setBodyStates((previous) => {
      const state = previous.get(id);
      if (!state) return previous;
      const next = new Map(previous);
      next.set(id, { ...state, readState: "saving", readError: undefined });
      return next;
    });

    marker([id], true, signal)
      .then(() => {
        onReadChangeRef.current?.(id, true);
        setBodyStates((previous) => {
          const state = previous.get(id);
          if (!state) return previous;
          const next = new Map(previous);
          const savedDetail = state.detail
            ? { ...state.detail, email: { ...state.detail.email, is_read: 1 } }
            : state.detail;
          next.set(id, { ...state, detail: savedDetail, readState: "saved", readError: undefined });
          return next;
        });
      })
      .catch((reason: unknown) => {
        readAttemptedRef.current.delete(id);
        if (signal?.aborted) return;
        setBodyStates((previous) => {
          const state = previous.get(id);
          if (!state) return previous;
          const next = new Map(previous);
          next.set(id, {
            ...state,
            readState: "error",
            readError: reason instanceof Error ? reason.message : "本地已读状态保存失败，请重试",
          });
          return next;
        });
      });
  }, []);

  const loadMailBody = useCallback((id: number) => {
    const loader = loaderRef.current;
    if (!loader || bodyControllers.current.has(id) || loadedDetails.current.has(id)) return;

    const controller = new AbortController();
    bodyControllers.current.set(id, controller);
    setBodyStates((previous) => {
      const next = new Map(previous);
      next.set(id, { status: "loading" });
      return next;
    });

    loader(id, controller.signal)
      .then((detail) => {
        if (controller.signal.aborted) return;
        loadedDetails.current.set(id, detail);
        setBodyStates((previous) => {
          const next = new Map(previous);
          next.set(id, { status: "ready", detail });
          return next;
        });
        markReadForMessage(id, detail, controller.signal);
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setBodyStates((previous) => {
          const next = new Map(previous);
          next.set(id, {
            status: "error",
            error: reason instanceof Error ? reason.message : "无法加载邮件正文",
          });
          return next;
        });
      })
      .finally(() => {
        if (bodyControllers.current.get(id) === controller) bodyControllers.current.delete(id);
      });
  }, []);

  const messageIdentity = (data.emails || []).map((mail) => mail.id).join(",");

  useEffect(() => {
    bodyControllers.current.forEach((controller) => controller.abort());
    bodyControllers.current.clear();
    loadedDetails.current.clear();
    readAttemptedRef.current.clear();
    const initialStates = new Map<number, MailBodyState>();
    if (initialMailDetail) {
      loadedDetails.current.set(initialMailDetail.email.id, initialMailDetail);
      initialStates.set(initialMailDetail.email.id, { status: "ready", detail: initialMailDetail });
    }
    setBodyStates(initialStates);
    const latestId = latestIdFor(emailsRef.current);
    setExpandedIds(latestId !== null ? new Set([latestId]) : new Set());
    if (latestId !== null && loaderRef.current && initialMailDetail?.email.id !== latestId) {
      loadMailBody(latestId);
    }

    return () => {
      bodyControllers.current.forEach((controller) => controller.abort());
      bodyControllers.current.clear();
    };
  }, [data.thread_id, messageIdentity, focusId, initialMailDetail?.email.id, loadMailBody]);

  const scrollToMessage = (id: number) => {
    const reduceMotion = typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const message = messageRefs.current.get(id);
    if (message && typeof message.scrollIntoView === "function") {
      message.scrollIntoView({
        block: "center",
        behavior: reduceMotion ? "auto" : "smooth",
      });
    }
  };

  useEffect(() => {
    scrollToMessage(focusId);
  }, [data.thread_id, focusId, messageIdentity]);

  const emails = [...(data.emails || [])].sort(compareThreadMailNewestFirst);
  const latestMail = emails[0] || null;
  const groupedItems = groupConsecutiveByDate(emails);

  const updateExpanded = (id: number) => {
    const wasExpanded = expandedIds.has(id);
    setExpandedIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) {
        next.delete(id);
      } else next.add(id);
      return next;
    });
    if (!wasExpanded) loadMailBody(id);
  };

  const expandAll = () => {
    setExpandedIds(new Set(emails.map((mail) => mail.id)));
    emails.forEach((mail) => loadMailBody(mail.id));
  };

  const collapseAll = () => {
    setExpandedIds(new Set());
  };

  const locateLatest = () => {
    if (!latestMail) return;
    setExpandedIds((previous) => {
      const next = new Set(previous);
      next.add(latestMail.id);
      return next;
    });
    loadMailBody(latestMail.id);
    scrollToMessage(latestMail.id);
  };

  return (
    <section className="thread-timeline-panel" aria-label="会话通信轨迹">
      <div className="thread-toolbar">
        <span className="thread-toolbar__count">共 {emails.length} 封邮件</span>
        {emails.length > 1 && (
          <div className="thread-toolbar__actions">
            <button type="button" className="segmented-btn" onClick={expandAll}>全部展开</button>
            <button type="button" className="segmented-btn" onClick={collapseAll}>全部收起</button>
            <button type="button" className="segmented-btn" onClick={locateLatest}>定位最新</button>
          </div>
        )}
      </div>
      <ol className="thread-timeline">
        {groupedItems.map((item, index) => {
          if (!("mail" in item) || !item.mail) {
            return (
              <li className="thread-date-divider" key={`date-${item.date}-${index}`}>
                <span>{formatDate(item.date)}</span>
              </li>
            );
          }
          const mail = item.mail;
          const expanded = expandedIds.has(mail.id);
          const bodyId = `thread-message-body-${mail.id}`;
          const bodyState = bodyStates.get(mail.id);
          const bodyText = bodyState?.detail?.email.text_body || mail.text_body;
          const inbound = mail.direction !== "outbound";
          const direction = inbound ? "收件" : "发件";
          const isLatest = latestMail?.id === mail.id;
          const isCurrent = mail.id === focusId;
          const isMessageSpam = isSpamEmail(mail) || (bodyState?.detail?.email ? isSpamEmail(bodyState.detail.email) : false);
          const isHistoricalReadCollapsed = !expanded && !isLatest && !isCurrent && mail.is_read !== 0;
          const summarySnippet = mail.text_body ? collapsedSummary(mail.text_body) : "";
          return (
            <li className="thread-message-row" key={mail.id}>
              <div
                className={`thread-message ${inbound ? "thread-message__node--inbound" : "thread-message__node--outbound"} ${isCurrent ? "thread-message--current" : ""} ${expanded ? "thread-message--expanded" : ""} ${isHistoricalReadCollapsed ? "thread-message--compact" : ""}`}
                data-compact={isHistoricalReadCollapsed ? "true" : "false"}
                ref={(element) => {
                  if (element) messageRefs.current.set(mail.id, element);
                  else messageRefs.current.delete(mail.id);
                }}
              >
                <button
                  type="button"
                  className="thread-message__header"
                  aria-expanded={expanded}
                  aria-controls={bodyId}
                  onClick={() => updateExpanded(mail.id)}
                >
                  <div className="thread-message__avatar" aria-hidden="true">
                    {senderInitial(senderName(mail))}
                  </div>
                  <span className="thread-message__identity">
                    <span className="thread-message__sender">{senderName(mail)}</span>
                    <span className="thread-message__subject">
                      {mail.subject || "(无主题)"}
                    </span>
                    {isHistoricalReadCollapsed && summarySnippet && (
                      <span className="thread-message__inline-summary">{summarySnippet}</span>
                    )}
                  </span>
                  <span className="thread-message__meta">
                    {isCurrent && <span className="thread-message__current">当前邮件</span>}
                    {isLatest && <span className="thread-message__latest">最新</span>}
                    <span className={`thread-message__direction ${inbound ? "thread-message__direction--inbound" : "thread-message__direction--outbound"}`}>{direction}</span>
                    {inbound && mail.is_read === 0 && (
                      <span className="thread-message__unread-flag">未读</span>
                    )}
                    {isMessageSpam && (
                      <span className="thread-message__spam-flag">
                        <UiIcon name="ban" size={11} /> 垃圾邮件
                      </span>
                    )}
                    <PriorityBadge level={mail.level} />
                    <time dateTime={mail.date}>{formatDate(mail.date)}</time>
                    <svg
                      className={`thread-message__chevron ${expanded ? "thread-message__chevron--expanded" : ""}`}
                      width="16"
                      height="16"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <polyline points="6 9 12 15 18 9" />
                    </svg>
                  </span>
                </button>
                {!expanded && !isHistoricalReadCollapsed && summarySnippet && (
                  <div className="thread-message__summary" aria-hidden="true">{summarySnippet}</div>
                )}
                <div className={`thread-message__expansion ${expanded ? "thread-message__expansion--expanded" : "thread-message__expansion--collapsed"}`}>
                  <div id={bodyId} className="thread-message__body" hidden={!expanded}>
                    {isMessageSpam && (
                      <div className="thread-message__spam-alert" role="alert">
                        <UiIcon name="shield-alert" size={14} /> 安全拦截：此邮件已被识别或标记为垃圾邮件，已禁用正文链接与图片预览。
                      </div>
                    )}
                    {bodyState?.status === "loading" && (
                      <div className="thread-message__body-status" role="status">正在加载邮件正文…</div>
                    )}
                    {bodyState?.status === "error" && (
                      <div className="thread-message__body-error" role="alert">
                        <span>正文加载失败：{bodyState.error || "请稍后重试"}</span>
                        <button type="button" className="btn btn-xs btn-secondary" onClick={() => loadMailBody(mail.id)}>重试正文</button>
                      </div>
                    )}
                    {bodyState?.readState === "saving" && (
                      <div className="thread-message__body-status" role="status">正在保存本地已读状态…</div>
                    )}
                    {bodyState?.readState === "error" && (
                      <div className="thread-message__body-error" role="alert">
                        <span>已读状态保存失败：{bodyState.readError || "请稍后重试"}</span>
                        <button type="button" className="btn btn-xs btn-secondary" onClick={() => markReadForMessage(mail.id, bodyState.detail)}>重试标为已读</button>
                      </div>
                    )}
                    {bodyState?.detail ? (
                      <RichEmailBody
                        htmlBody={bodyState.detail.email.html_body}
                        textBody={bodyText}
                        isSpam={isMessageSpam}
                      />
                    ) : (
                      <div className="thread-message__plain-body">{bodyText || "(无正文内容)"}</div>
                    )}
                  </div>
                </div>
                <div className="thread-message__actions" aria-label={`${senderName(mail)}邮件操作`}>
                  <button type="button" className="btn btn-sm btn-secondary" onClick={() => onOpenMail(mail.id, "body")}>查看完整邮件</button>
                  {!hideMessageComposeActions && (
                    <MailComposeActions
                      mail={mail}
                      onOpenHumanCompose={onOpenHumanCompose}
                      compact
                      blockedReason={isMessageSpam ? "垃圾邮件已禁用回复与转发，请先确认邮件并移出垃圾。" : undefined}
                    />
                  )}
                  <button type="button" className="btn btn-sm btn-secondary" onClick={() => onOpenMail(mail.id, "attachments")}>附件 {mail.attachment_count || 0}</button>
                  <button type="button" className="btn btn-sm btn-secondary" onClick={() => onOpenMail(mail.id, "actions")}>行动项 {mail.action_count || 0}</button>
                </div>
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
