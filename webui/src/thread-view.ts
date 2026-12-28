import { normalizePlainTextSnippet } from "../../src/text.js";

const DATE_PARTS = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/;
const HAS_TIMEZONE_SUFFIX = /(?:Z|[+-]\d{2}:?\d{2})$/i;
const BEIJING_PARTS_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function parseBeijingParts(value: string): { month: number; day: number; hour?: string; minute?: string } | null {
  const raw = String(value);
  if (HAS_TIMEZONE_SUFFIX.test(raw.trim())) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) {
      const parts = BEIJING_PARTS_FORMATTER.formatToParts(new Date(ms));
      const get = (type: string) => parts.find((p) => p.type === type)?.value;
      const month = Number(get("month"));
      const day = Number(get("day"));
      const hourRaw = get("hour");
      const hour = hourRaw === "24" ? "00" : hourRaw;
      const minute = get("minute");
      if (Number.isFinite(month) && Number.isFinite(day)) {
        return { month, day, ...(hour && minute ? { hour, minute } : {}) };
      }
    }
  }
  const match = raw.match(DATE_PARTS);
  if (!match) return null;
  return {
    month: Number(match[2]),
    day: Number(match[3]),
    ...(match[4] && match[5] ? { hour: match[4], minute: match[5] } : {}),
  };
}

export function formatThreadDate(value?: string): string {
  if (!value) return "日期未知";
  const parts = parseBeijingParts(value);
  if (!parts) return String(value);
  return `${parts.month}月${parts.day}日`;
}

export function formatThreadTimestamp(value?: string): string {
  if (!value) return "时间未知";
  const parts = parseBeijingParts(value);
  if (!parts) return String(value);
  const timeStr = parts.hour && parts.minute ? ` ${parts.hour}:${parts.minute}` : "";
  return `${parts.month}月${parts.day}日${timeStr}`;
}

export function formatFullChineseDateTime(value?: string): string {
  if (!value) return "";
  const match = String(value).match(DATE_PARTS);
  if (!match) return String(value);
  const year = match[1];
  const month = Number(match[2]);
  const day = Number(match[3]);
  const timeStr = match[4] ? ` ${match[4]}:${match[5]}` : "";
  return `${year}年${month}月${day}日${timeStr}`;
}

export function participantSummary(participants: Array<{ name?: string; email?: string }>, count: number): string {
  const names = participants.slice(0, 2).map((item) => item.name || item.email).filter(Boolean);
  if (!names.length) return "暂无参与人";
  return count > names.length ? `${names.join("、")}等 ${count} 人` : names.join("、");
}

export function cleanSnippet(text?: string): string {
  return normalizePlainTextSnippet(text, 160);
}
