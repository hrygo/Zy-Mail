import { normalizePlainTextSnippet } from "../../src/text.js";

const DATE_PARTS = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/;

export function formatThreadDate(value?: string): string {
  if (!value) return "日期未知";
  const match = String(value).match(DATE_PARTS);
  if (!match) return String(value);
  return `${Number(match[2])}月${Number(match[3])}日`;
}

export function formatThreadTimestamp(value?: string): string {
  if (!value) return "时间未知";
  const match = String(value).match(DATE_PARTS);
  if (!match) return String(value);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const timeStr = match[4] ? ` ${match[4]}:${match[5]}` : "";
  return `${month}月${day}日${timeStr}`;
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
