import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { buildThreadAgentPrompt } from "../agent-prompts";
import { formatThreadDate } from "../thread-view";
import { isSpamEmail, MailDetailTab, ThreadData } from "../types";
import { persistLocalReadState } from "../read-state";
import { AgentPromptAction } from "./AgentPromptAction";
import { MailDetail, PromptUnavailable } from "./MailDetail";
import { compareThreadMailNewestFirst, fetchMailDetail, ThreadTimeline } from "./ThreadTimeline";
import type { HumanComposeLaunch } from "./ComposeMailView";
import { MailComposeActions } from "./MailComposeActions";
import { UiIcon } from "./ui/SvgIcon";

export interface ThreadDetailProps {
  anchorEmailId: number;
  version?: number;
  onBackToList?: () => void;
  onReadChange?: (emailId: number, isRead: boolean) => void;
  onReadChanges?: (changes: Array<{ emailId: number; isRead: boolean }>) => void;
  onTriageChange?: (emailId: number, state: "open" | "handled" | "snoozed" | "spam") => void;
  onTriageChanges?: (emailIds: number[], state: "open" | "handled" | "snoozed" | "spam") => void;
  onClassificationChange?: (emailId: number, level: "P0" | "P1" | "P2" | null) => void;
  onOpenHumanCompose?: (launch: HumanComposeLaunch) => void;
  onOpenActions?: (sourceEmailId: number) => void;
  onThreadLoaded?: (threadId: string | null) => void;
}

/** Zero-allocation structural equality for ThreadDetail silent refreshes. */
function isSameThreadData(prev: ThreadData, next: ThreadData): boolean {
  if (prev === next) return true;
  if (prev.thread_id !== next.thread_id || prev.count !== next.count) return false;
  const ps = prev.summary;
  const ns = next.summary;
  if (
    ps?.subject !== ns?.subject
    || ps?.highest_level !== ns?.highest_level
    || ps?.participant_count !== ns?.participant_count
    || ps?.attachment_count !== ns?.attachment_count
    || ps?.pending_action_count !== ns?.pending_action_count
    || ps?.first_date !== ns?.first_date
    || ps?.latest_date !== ns?.latest_date
  ) {
    return false;
  }
  const pe = prev.emails ?? [];
  const ne = next.emails ?? [];
  if (pe.length !== ne.length) return false;
  for (let i = 0; i < pe.length; i += 1) {
    const a = pe[i];
    const b = ne[i];
    if (
      a.id !== b.id
      || a.is_read !== b.is_read
      || a.triage_state !== b.triage_state
      || a.level !== b.level
      || a.intent !== b.intent
      || a.attachment_count !== b.attachment_count
      || a.action_count !== b.action_count
      || a.date !== b.date
      || a.subject !== b.subject
      || a.text_body !== b.text_body
    ) {
      return false;
    }
  }
  return true;
}

async function readThreadResponse(response: Response): Promise<ThreadData> {
  let result: unknown;
  try {
    result = await response.json();
  } catch {
    throw new Error("无法加载会话线程");
  }
  if (!response.ok) {
    const message = result && typeof result === "object" && typeof (result as { message?: unknown }).message === "string"
      ? (result as { message: string }).message
      : "无法加载会话线程";
    throw new Error(message);
  }
  return result as ThreadData;
}

function NarrowBackAction({ onBackToList }: Pick<ThreadDetailProps, "onBackToList">) {
  if (!onBackToList) return null;
  return (
    <button type="button" className="btn btn-sm btn-secondary narrow-back" onClick={onBackToList}>返回会话列表</button>
  );
}

export function ThreadDetail({
  anchorEmailId,
  version,
  onBackToList,
  onReadChange,
  onReadChanges,
  onTriageChange,
  onTriageChanges,
  onClassificationChange,
  onOpenHumanCompose,
  onOpenActions,
  onThreadLoaded,
}: ThreadDetailProps) {
  const onThreadLoadedRef = useRef(onThreadLoaded);
  onThreadLoadedRef.current = onThreadLoaded;
  const [data, setData] = useState<ThreadData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryVersion, setRetryVersion] = useState(0);
  const [openedMail, setOpenedMail] = useState<{
    id: number;
    tab: MailDetailTab;
  } | null>(null);
  const [readStateError, setReadStateError] = useState<string | null>(null);
  const [spamRestoreBusy, setSpamRestoreBusy] = useState(false);
  const [spamRestoreError, setSpamRestoreError] = useState<string | null>(null);
  const [quickReplyDraft, setQuickReplyDraft] = useState("");
  const timelineRef = useRef<HTMLDivElement>(null);
  const savedTimelineScrollTopRef = useRef<number | null>(null);
  const pendingTimelineScrollTopRef = useRef<number | null>(null);
  const savedTimelineFocusRef = useRef<HTMLElement | null>(null);
  const generationRef = useRef(0);
  const readMutationGenerationRef = useRef(0);
  const readRequestControllerRef = useRef<AbortController | null>(null);
  const autoReadAttemptedIdsRef = useRef<Set<number>>(new Set());
  const pendingReadIdsRef = useRef<Set<number>>(new Set());
  const loadedAnchorRef = useRef<number | null>(null);
  const loadedRetryRef = useRef(0);

  useEffect(() => () => {
    readRequestControllerRef.current?.abort();
    readRequestControllerRef.current = null;
    pendingReadIdsRef.current.clear();
  }, [anchorEmailId]);

  useEffect(() => {
    const controller = new AbortController();
    const generation = ++generationRef.current;
    const isHardLoad = loadedAnchorRef.current !== anchorEmailId || loadedRetryRef.current !== retryVersion;
    if (isHardLoad) {
      loadedAnchorRef.current = anchorEmailId;
      loadedRetryRef.current = retryVersion;
      setLoading(true);
      setError(null);
      setOpenedMail(null);
      setReadStateError(null);
      setQuickReplyDraft("");
      onThreadLoadedRef.current?.(null);
      readRequestControllerRef.current?.abort();
      readRequestControllerRef.current = null;
      readMutationGenerationRef.current += 1;
      autoReadAttemptedIdsRef.current.clear();
      pendingReadIdsRef.current.clear();
    }

    fetch(`/api/emails/${anchorEmailId}/thread`, { signal: controller.signal })
      .then(readThreadResponse)
      .then((result) => {
        if (controller.signal.aborted || generation !== generationRef.current) return;
        if (!result || !Array.isArray(result.emails)) {
          if (isHardLoad) {
            setData(null);
            setLoading(false);
            onThreadLoadedRef.current?.(null);
          }
          return;
        }
        const unreadIds = isHardLoad
          ? (result.emails || [])
            .filter((mail) => mail.direction !== "outbound" && mail.is_read === 0 && !autoReadAttemptedIdsRef.current.has(mail.id))
            .map((mail) => mail.id)
          : [];
        const optimisticReadIdSet = new Set<number>([...pendingReadIdsRef.current, ...unreadIds]);
        const normalizedEmails = optimisticReadIdSet.size === 0
          ? result.emails
          : result.emails.map((mail) => (optimisticReadIdSet.has(mail.id) ? { ...mail, is_read: 1 } : mail));
        const optimisticData: ThreadData = optimisticReadIdSet.size === 0
          ? result
          : {
            ...result,
            emails: normalizedEmails,
          };
        setData((prev) => (!isHardLoad && prev && isSameThreadData(prev, optimisticData) ? prev : optimisticData));
        setLoading(false);
        onThreadLoadedRef.current?.(optimisticData.thread_id || null);
        if (unreadIds.length === 0) return;

        for (const id of unreadIds) {
          autoReadAttemptedIdsRef.current.add(id);
          pendingReadIdsRef.current.add(id);
        }
        const readController = new AbortController();
        readRequestControllerRef.current = readController;
        const readGen = ++readMutationGenerationRef.current;
        persistLocalReadState(unreadIds, true, readController.signal)
          .then(() => {
            if (readController.signal.aborted || readGen !== readMutationGenerationRef.current) return;
            const changes = unreadIds.map((emailId) => ({ emailId, isRead: true }));
            if (onReadChanges) {
              onReadChanges(changes);
            } else {
              changes.forEach(({ emailId, isRead }) => onReadChange?.(emailId, isRead));
            }
          })
          .catch((reason: unknown) => {
            if (readController.signal.aborted || readGen !== readMutationGenerationRef.current) return;
            for (const id of unreadIds) autoReadAttemptedIdsRef.current.delete(id);
            setData(result);
            setReadStateError(reason instanceof Error ? reason.message : "本地已读状态保存失败，请重试");
          })
          .finally(() => {
            if (readRequestControllerRef.current === readController) {
              readRequestControllerRef.current = null;
              for (const id of unreadIds) pendingReadIdsRef.current.delete(id);
            }
          });
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted || generation !== generationRef.current) return;
        if (isHardLoad) {
          setData(null);
          setLoading(false);
          setError(reason instanceof Error ? reason.message : "无法加载会话线程");
          onThreadLoadedRef.current?.(null);
        }
      });

    return () => {
      controller.abort();
    };
  }, [anchorEmailId, version, retryVersion]);

  useLayoutEffect(() => {
    savedTimelineScrollTopRef.current = null;
    pendingTimelineScrollTopRef.current = null;
    savedTimelineFocusRef.current = null;
    if (timelineRef.current) timelineRef.current.scrollTop = 0;
  }, [anchorEmailId, retryVersion]);

  useLayoutEffect(() => {
    if (openedMail !== null) return;
    const pendingScrollTop = pendingTimelineScrollTopRef.current;
    if (pendingScrollTop === null || !timelineRef.current) return;
    timelineRef.current.scrollTop = pendingScrollTop;
    if (savedTimelineFocusRef.current?.isConnected) {
      savedTimelineFocusRef.current.focus({ preventScroll: true });
    }
    pendingTimelineScrollTopRef.current = null;
    savedTimelineScrollTopRef.current = null;
    savedTimelineFocusRef.current = null;
  }, [openedMail]);

  const openMail = (
    id: number,
    tab: MailDetailTab,
  ) => {
    savedTimelineScrollTopRef.current = timelineRef.current?.scrollTop ?? 0;
    savedTimelineFocusRef.current = document.activeElement instanceof HTMLElement
      && timelineRef.current?.contains(document.activeElement)
      ? document.activeElement
      : null;
    setOpenedMail({ id, tab });
  };

  const returnToTimeline = () => {
    const savedScrollTop = savedTimelineScrollTopRef.current;
    if (savedScrollTop !== null) pendingTimelineScrollTopRef.current = savedScrollTop;
    setOpenedMail(null);
  };

  if (loading) {
    return (
      <section className="thread-detail mailbox-state">
        <NarrowBackAction onBackToList={onBackToList} />
        <p>正在加载会话线程…</p>
      </section>
    );
  }

  if (error) {
    return (
      <section className="thread-detail mailbox-state mailbox-state--error" role="alert">
        <NarrowBackAction onBackToList={onBackToList} />
        <p>{error}</p>
        <button type="button" className="btn btn-sm btn-secondary" onClick={() => setRetryVersion((value) => value + 1)}>重新加载线程</button>
      </section>
    );
  }

  if (!data) {
    return (
      <section className="thread-detail mailbox-state">
        <NarrowBackAction onBackToList={onBackToList} />
        <p>未找到会话线程</p>
      </section>
    );
  }

  const prompt = (() => {
    try {
      return buildThreadAgentPrompt(anchorEmailId, data.summary);
    } catch {
      return null;
    }
  })();
  const participants = data.summary.participants || [];
  const latestMail = [...(data.emails || [])].sort(compareThreadMailNewestFirst)[0];
  const spamMails = (data.emails || []).filter((m) => isSpamEmail(m));
  const hasSpamInThread = spamMails.length > 0;
  const quickReplyTarget = latestMail?.from_name?.trim() || latestMail?.from_addr?.trim() || "发件人";

  const submitQuickReply = (replyScope: "sender" | "all") => {
    if (!latestMail || !onOpenHumanCompose || hasSpamInThread) return;
    const trimmed = quickReplyDraft.trim();
    setQuickReplyDraft("");
    onOpenHumanCompose({
      mode: "reply",
      sourceEmailId: latestMail.id,
      replyScope,
      ...(trimmed ? { initialBodyText: trimmed } : {}),
    });
  };

  const handleRestoreSpamThread = async () => {
    if (spamRestoreBusy || spamMails.length === 0) return;
    const ids = spamMails.map((m) => m.id);
    setSpamRestoreBusy(true);
    setSpamRestoreError(null);
    try {
      const res = await fetch("/api/emails/triage", {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-zymail-ui": "1" },
        body: JSON.stringify({ email_ids: ids, state: "open" }),
      });
      const result = await res.json().catch(() => null);
      if (!res.ok || !result?.success) {
        throw new Error(result?.message || "移出垃圾邮件失败，请重试");
      }
      const idSet = new Set(ids);
      setData((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          emails: (prev.emails || []).map((m) => (idSet.has(m.id) ? { ...m, triage_state: "open" } : m)),
        };
      });
      if (onTriageChanges) {
        onTriageChanges(ids, "open");
      } else {
        ids.forEach((id) => onTriageChange?.(id, "open"));
      }
    } catch (caught) {
      setSpamRestoreError(caught instanceof Error ? caught.message : "移出垃圾邮件失败，请重试");
    } finally {
      setSpamRestoreBusy(false);
    }
  };

  const handleInternalReadChange = (emailId: number, isRead: boolean) => {
    autoReadAttemptedIdsRef.current.add(emailId);
    pendingReadIdsRef.current.delete(emailId);
    setData((prev) => {
      if (!prev) return prev;
      const emails = prev.emails || [];
      const updatedEmails = emails.map((m) =>
        m.id === emailId ? { ...m, is_read: isRead ? 1 : 0 } : m
      );
      return {
        ...prev,
        emails: updatedEmails,
      };
    });
    if (isRead) setReadStateError(null);
    onReadChange?.(emailId, isRead);
  };

  const handleInternalTriageChange = (emailId: number, state: "open" | "handled" | "snoozed" | "spam") => {
    setData((prev) => {
      if (!prev) return prev;
      const emails = prev.emails || [];
      const updatedEmails = emails.map((m) =>
        m.id === emailId
          ? { ...m, triage_state: state, ...(state === "handled" || state === "spam" ? { is_read: 1 } : {}) }
          : m
      );
      return {
        ...prev,
        emails: updatedEmails,
      };
    });
    onTriageChange?.(emailId, state);
  };

  const handleInternalClassificationChange = (emailId: number, level: "P0" | "P1" | "P2" | null) => {
    setData((prev) => {
      if (!prev) return prev;
      const emails = prev.emails || [];
      const updatedEmails = emails.map((m) =>
        m.id === emailId ? { ...m, level: level ?? undefined } : m
      );
      return {
        ...prev,
        emails: updatedEmails,
      };
    });
    onClassificationChange?.(emailId, level);
  };

  return (
    <section className="thread-detail" aria-label="会话详情">
      <div className="thread-detail__topbar" role="toolbar" aria-label="会话操作">
        <div className="thread-detail__topbar-leading">
          <NarrowBackAction onBackToList={onBackToList} />
          {latestMail && openedMail === null && (
            <MailComposeActions
              mail={latestMail}
              onOpenHumanCompose={onOpenHumanCompose}
              latest
              attachmentCount={latestMail.attachment_count ?? 0}
              merged
              hideHint
            />
          )}
          {hasSpamInThread ? (
            <PromptUnavailable message="垃圾邮件已禁用会话提示词" />
          ) : prompt ? (
            <AgentPromptAction
              prompt={prompt}
              resetKey={`${data.thread_id || "thread"}:${latestMail?.id ?? anchorEmailId}`}
              compact
              align="start"
              sourceKind="thread"
              meta={{
                title: data.summary.subject || undefined,
                emailId: latestMail?.id ?? anchorEmailId,
                threadId: data.thread_id || undefined,
              }}
            />
          ) : null}
        </div>
        <span className="thread-summary__count">{data.summary.participant_count} 位参与人 · {data.count} 封邮件</span>
      </div>
      <header className="thread-summary">
        <div className="thread-summary__heading">
          <div className="thread-summary__title-group">
            <h2>{data.summary.subject || "(无主题)"}</h2>
          </div>
        </div>
        <div className="thread-summary__meta">
          <span>参与人：{participants.map((participant) => participant.name || participant.email).join("、") || "暂无参与人"}</span>
          <span>{formatThreadDate(data.summary.first_date)} 至 {formatThreadDate(data.summary.latest_date)}</span>
          <span>附件 {data.summary.attachment_count} · 待办 {data.summary.pending_action_count}</span>
        </div>
      </header>
      {hasSpamInThread && openedMail === null && (
        <div className="mail-detail__spam-banner thread-detail__spam-banner" role="alert">
          <div className="mail-detail__spam-banner-copy">
            <UiIcon name="shield-alert" size={16} />
            <div className="mail-detail__spam-banner-text">
              <span>
                <strong>安全拦截：</strong>此会话包含 {spamMails.length} 封垃圾邮件。已禁用正文链接、回复转发及会话提示词。
              </span>
              {spamRestoreError && (
                <span className="mail-detail__spam-banner-reason">{spamRestoreError}</span>
              )}
            </div>
          </div>
          <button
            type="button"
            className="btn btn-xs btn-secondary mail-detail__spam-banner-action"
            disabled={spamRestoreBusy}
            aria-busy={spamRestoreBusy}
            onClick={() => void handleRestoreSpamThread()}
            title="将此会话中的垃圾邮件移出并恢复至收件箱"
          >
            <UiIcon name="reply" size={12} /> {spamRestoreBusy ? "恢复中…" : "移出垃圾以恢复"}
          </button>
        </div>
      )}
      {readStateError && (
        <div className="thread-summary__read-error" role="alert">
          <span>{readStateError}</span>
          <button type="button" className="btn btn-xs btn-secondary" onClick={() => setRetryVersion((value) => value + 1)}>重试保存已读状态</button>
        </div>
      )}
      {data.count === 1 && <p className="thread-summary__singleton">当前仅有一封邮件</p>}
      <div ref={timelineRef} className="thread-detail__timeline" hidden={openedMail !== null}>
        <ThreadTimeline
          data={data}
          focusId={anchorEmailId}
          onOpenMail={openMail}
          onOpenHumanCompose={onOpenHumanCompose}
          hideMessageComposeActions={data.count === 1}
          loadMailDetail={fetchMailDetail}
          markRead={persistLocalReadState}
          onReadChange={handleInternalReadChange}
        />
      </div>
      {openedMail === null && !hasSpamInThread && latestMail && onOpenHumanCompose && (
        <form
          className="thread-quick-reply"
          data-testid="thread-quick-reply"
          aria-label="快速回复会话"
          onSubmit={(event) => {
            event.preventDefault();
            submitQuickReply("sender");
          }}
        >
          <input
            type="text"
            className="thread-quick-reply__input"
            aria-label="快速回复会话"
            placeholder={`快速回复 ${quickReplyTarget}…（回车进入写信确认）`}
            value={quickReplyDraft}
            onChange={(event) => setQuickReplyDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                submitQuickReply("sender");
              }
            }}
          />
          <div className="thread-quick-reply__actions">
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              data-testid="thread-quick-reply-expand"
              title="打开完整写信工作台（支持附件与富文本）"
              onClick={() => submitQuickReply("sender")}
            >
              完整撰写
            </button>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              onClick={() => submitQuickReply("all")}
            >
              回复全部
            </button>
            <button
              type="submit"
              className="btn btn-sm btn-primary"
            >
              回复
            </button>
          </div>
        </form>
      )}
      {openedMail && (
        <MailDetail
          id={openedMail.id}
          version={version}
          initialTab={openedMail.tab}
          onBack={returnToTimeline}
          backLabel="返回会话"
          onReadChange={handleInternalReadChange}
          onTriageChange={handleInternalTriageChange}
          onClassificationChange={handleInternalClassificationChange}
          onOpenHumanCompose={onOpenHumanCompose}
          onOpenActions={onOpenActions}
        />
      )}
    </section>
  );
}
