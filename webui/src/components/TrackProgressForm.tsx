import { useEffect, useState } from "react";
import { getCstTodayDateStr } from "./today-presentation";

export const MAX_TRACK_FIELD_LENGTH = 255;

export function stripMailSubjectPrefix(subject: string): string {
  const cleaned = (subject || "")
    .replace(/^(?:\s*(?:Re|Fw|Fwd|回复|转发)\s*[：:]\s*)+/iu, "")
    .trim();
  return cleaned || "跟进回复进展";
}

export function normalizeTrackTitle(rawTitle: string): string {
  return stripMailSubjectPrefix(rawTitle).slice(0, MAX_TRACK_FIELD_LENGTH).trim() || "跟进回复进展";
}

export function formatDefaultWaitingOn(raw: string): string {
  const parts = String(raw || "")
    .split(/[;,]/)
    .map((item) => item.trim())
    .filter(Boolean);
  if (parts.length === 0) return "";
  const formatted =
    parts.length > 2
      ? `${parts[0]}, ${parts[1]} 等 ${parts.length} 人`
      : parts.join(", ");
  return formatted.slice(0, MAX_TRACK_FIELD_LENGTH).trim();
}

function shiftCstDateStr(baseDateStr: string, calendarDays: number): string {
  const [y, m, d] = baseDateStr.split("-").map(Number);
  const shifted = new Date(Date.UTC(y, m - 1, d + calendarDays));
  const yy = shifted.getUTCFullYear();
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(shifted.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

export function computeFollowUpDateOffset(
  steps: number,
  mode: "calendar" | "business" = "calendar",
  baseDate = getCstTodayDateStr(),
): string {
  if (mode === "calendar") {
    return shiftCstDateStr(baseDate, steps);
  }
  let current = baseDate;
  let remaining = Math.max(0, steps);
  while (remaining > 0) {
    current = shiftCstDateStr(current, 1);
    const [y, m, d] = current.split("-").map(Number);
    const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    if (weekday !== 0 && weekday !== 6) {
      remaining -= 1;
    }
  }
  return current;
}

export function computeNextMondayDateStr(baseDate = getCstTodayDateStr()): string {
  const [y, m, d] = baseDate.split("-").map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const delta = weekday === 1 ? 7 : ((8 - weekday) % 7 || 7);
  return shiftCstDateStr(baseDate, delta);
}

export function toCstMorningIso(dateStr: string): string {
  return new Date(`${dateStr}T09:00:00+08:00`).toISOString();
}

export interface TrackProgressPayload {
  title: string;
  waiting_on: string;
  next_follow_up_at: string | null;
  priority: "P0" | "P1" | "P2";
  email_ids: number[];
  thread_ids: string[];
  existingSituation?: { situation_id: string; version: number } | null;
}

export interface TrackProgressFormProps {
  defaultTitle: string;
  defaultWaitingOn?: string;
  defaultPriority?: "P0" | "P1" | "P2";
  emailIds?: number[];
  threadIds?: string[];
  existingSituation?: {
    situation_id: string;
    version: number;
    title: string;
    waiting_on?: string | null;
    next_follow_up_at?: string | null;
  } | null;
  submitting?: boolean;
  onSubmit: (payload: TrackProgressPayload) => Promise<void> | void;
  onCancel: () => void;
}

export function TrackProgressForm({
  defaultTitle,
  defaultWaitingOn = "",
  defaultPriority = "P1",
  emailIds = [],
  threadIds = [],
  existingSituation = null,
  submitting = false,
  onSubmit,
  onCancel,
}: TrackProgressFormProps) {
  const [waitingOn, setWaitingOn] = useState(
    () => formatDefaultWaitingOn(existingSituation?.waiting_on || defaultWaitingOn),
  );
  const [followUpDate, setFollowUpDate] = useState(() =>
    existingSituation?.next_follow_up_at
      ? existingSituation.next_follow_up_at.slice(0, 10)
      : computeFollowUpDateOffset(2, "business"),
  );
  const [title, setTitle] = useState(
    () => normalizeTrackTitle(existingSituation?.title || defaultTitle),
  );
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    setWaitingOn(formatDefaultWaitingOn(existingSituation?.waiting_on || defaultWaitingOn));
    setFollowUpDate(
      existingSituation?.next_follow_up_at
        ? existingSituation.next_follow_up_at.slice(0, 10)
        : computeFollowUpDateOffset(2, "business"),
    );
    setTitle(normalizeTrackTitle(existingSituation?.title || defaultTitle));
    setLocalError(null);
  }, [
    defaultTitle,
    defaultWaitingOn,
    existingSituation?.next_follow_up_at,
    existingSituation?.situation_id,
    existingSituation?.title,
    existingSituation?.waiting_on,
  ]);

  const tomorrowDate = computeFollowUpDateOffset(1, "calendar");
  const twoBizDate = computeFollowUpDateOffset(2, "business");
  const nextMondayDate = computeNextMondayDateStr();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedWaiting = waitingOn.trim().slice(0, MAX_TRACK_FIELD_LENGTH).trim();
    const trimmedTitle = title.trim().slice(0, MAX_TRACK_FIELD_LENGTH).trim();
    if (!trimmedWaiting) {
      setLocalError("请填写等待回复的对象。");
      return;
    }
    if (!trimmedTitle) {
      setLocalError("请填写跟踪事项标题。");
      return;
    }
    setLocalError(null);
    await onSubmit({
      title: trimmedTitle,
      waiting_on: trimmedWaiting,
      next_follow_up_at: followUpDate.trim() ? toCstMorningIso(followUpDate.trim()) : null,
      priority: defaultPriority,
      email_ids: emailIds.filter((id) => Number.isSafeInteger(id) && id > 0),
      thread_ids: threadIds.map((t) => t.trim()).filter(Boolean),
      existingSituation: existingSituation
        ? { situation_id: existingSituation.situation_id, version: existingSituation.version }
        : null,
    });
  };

  return (
    <form className="track-progress-form" onSubmit={(e) => void handleSubmit(e)}>
      <div className="track-progress-form__header">
        <strong>{existingSituation ? "更新进展跟踪" : "跟踪对方回复"}</strong>
        <span className="today-muted">对方回信将自动浮出到「新进展」，逾期未回将在跟进日提醒</span>
      </div>

      {existingSituation && (
        <p className="track-progress-form__note" role="status">
          已存在关联跟踪「{existingSituation.title}」，保存将更新等待对象与跟进日。
        </p>
      )}

      {localError && (
        <p className="track-progress-form__error" role="alert">
          {localError}
        </p>
      )}

      <div className="track-progress-form__grid">
        <div>
          <label htmlFor="track-progress-waiting-on">等待对象</label>
          <input
            id="track-progress-waiting-on"
            type="text"
            value={waitingOn}
            onChange={(e) => setWaitingOn(e.target.value)}
            maxLength={MAX_TRACK_FIELD_LENGTH}
            placeholder="例如：张三 / ops@example.com"
            disabled={submitting}
            required
          />
        </div>
        <div>
          <label htmlFor="track-progress-follow-up">跟进提醒日</label>
          <input
            id="track-progress-follow-up"
            type="date"
            value={followUpDate}
            onChange={(e) => setFollowUpDate(e.target.value)}
            disabled={submitting}
          />
        </div>
      </div>

      <div className="track-progress-form__chips" role="group" aria-label="快捷跟进时间">
        <button
          type="button"
          className="btn btn-xs btn-secondary"
          aria-pressed={followUpDate === tomorrowDate}
          disabled={submitting}
          onClick={() => setFollowUpDate(tomorrowDate)}
        >
          明天
        </button>
        <button
          type="button"
          className="btn btn-xs btn-secondary"
          aria-pressed={followUpDate === twoBizDate}
          disabled={submitting}
          onClick={() => setFollowUpDate(twoBizDate)}
        >
          2个工作日后
        </button>
        <button
          type="button"
          className="btn btn-xs btn-secondary"
          aria-pressed={followUpDate === nextMondayDate}
          disabled={submitting}
          onClick={() => setFollowUpDate(nextMondayDate)}
        >
          下周一
        </button>
      </div>

      <div className="track-progress-form__row">
        <label htmlFor="track-progress-title">跟踪事项</label>
        <input
          id="track-progress-title"
          type="text"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          maxLength={MAX_TRACK_FIELD_LENGTH}
          placeholder="简要描述期待的进展…"
          disabled={submitting}
          required
        />
      </div>

      <div className="track-progress-form__actions">
        <button type="submit" className="btn btn-primary btn-sm" disabled={submitting} aria-busy={submitting}>
          {submitting ? "保存中…" : existingSituation ? "更新跟踪" : "加入等待中"}
        </button>
        <button type="button" className="btn btn-ghost btn-sm" disabled={submitting} onClick={onCancel}>
          取消
        </button>
      </div>
    </form>
  );
}
