import type { FocusCard, FocusReason } from "../types";

export const focusReasonLabels: Record<FocusReason, string> = {
  overdue: "已逾期",
  due_today: "今日截止",
  follow_up: "今日跟进",
  reminder: "提醒到期",
  upcoming: "即将截止",
  planned: "今日计划",
  new_mail: "关联邮件有更新",
  direct_mail: "直接发给我的邮件",
  today_p1: "今日未读",
  invalid_date: "日期需确认",
  waiting: "等待中",
  snoozed: "已暂缓",
  tracking: "持续跟踪",
};

export const focusReasonCompactLabels: Record<FocusReason, string> = {
  overdue: "已逾期",
  due_today: "今日截止",
  follow_up: "今日跟进",
  reminder: "提醒到期",
  upcoming: "即将截止",
  planned: "今日计划",
  new_mail: "邮件更新",
  direct_mail: "直接来信",
  today_p1: "今日未读",
  invalid_date: "日期确认",
  waiting: "等待中",
  snoozed: "已暂缓",
  tracking: "持续跟踪",
};

const reasonOrder: FocusReason[] = [
  "overdue",
  "due_today",
  "follow_up",
  "reminder",
  "upcoming",
  "planned",
  "invalid_date",
  "new_mail",
  "direct_mail",
  "today_p1",
  "waiting",
  "snoozed",
  "tracking",
];

export function primaryFocusReason(card: FocusCard): FocusReason {
  return (
    reasonOrder.find((reason) => card.reasons.includes(reason)) || "tracking"
  );
}

/**
 * 保证「今天要做」分区的逾期条目始终排在今日截止/计划之前，
 * 让列表展示顺序与 j/k 键盘遍历顺序严格一致。
 */
export function orderSectionItems(section: FocusCard["section"], items: FocusCard[]): FocusCard[] {
  if (section !== "today" || items.length < 2) return items;
  const overdue: FocusCard[] = [];
  const rest: FocusCard[] = [];
  for (const item of items) {
    if (item.reasons.includes("overdue")) overdue.push(item);
    else rest.push(item);
  }
  if (overdue.length === 0 || rest.length === 0) return items;
  return [...overdue, ...rest];
}

function getCstParts(now: Date): { year: number; month: number; day: number; hour: number; minute: number; weekday: number } {
  const cstMs = now.getTime() + 8 * 3600 * 1000;
  const cst = new Date(cstMs);
  return {
    year: cst.getUTCFullYear(),
    month: cst.getUTCMonth() + 1,
    day: cst.getUTCDate(),
    hour: cst.getUTCHours(),
    minute: cst.getUTCMinutes(),
    weekday: cst.getUTCDay(), // 0 = Sun, 1 = Mon, ...
  };
}

export function getCstTodayDateStr(now: Date = new Date()): string {
  const { year, month, day } = getCstParts(now);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function toCstDateStr(value: string): string | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return null;
  return getCstTodayDateStr(parsed);
}

function diffCstDays(targetDateStr: string, refDateStr: string): number {
  const [ty, tm, td] = targetDateStr.split("-").map(Number);
  const [ry, rm, rd] = refDateStr.split("-").map(Number);
  const tUtc = Date.UTC(ty, tm - 1, td);
  const rUtc = Date.UTC(ry, rm - 1, rd);
  return Math.round((tUtc - rUtc) / 86_400_000);
}

export function formatFocusDate(
  value?: string | null,
  dateOnly = false,
): string {
  if (!value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "日期需确认";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "long",
    day: "numeric",
    ...(dateOnly || /^\d{4}-\d{2}-\d{2}$/.test(value)
      ? {}
      : { hour: "2-digit", minute: "2-digit", hour12: false }),
  }).format(date);
}

export function formatFocusHeaderDate(value?: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "long",
    day: "numeric",
    weekday: "short",
  }).format(date);
}

export function formatRelativeDeadline(
  value?: string | null,
  asOf?: string | Date,
): string {
  if (!value) return "";
  const targetCst = toCstDateStr(value);
  if (!targetCst) return "日期需确认";
  const refDate = asOf instanceof Date ? asOf : asOf ? new Date(asOf) : new Date();
  const refCst = getCstTodayDateStr(Number.isFinite(refDate.getTime()) ? refDate : new Date());
  const delta = diffCstDays(targetCst, refCst);
  if (delta < 0) return `逾期 ${Math.abs(delta)} 天`;
  if (delta === 0) return "今日截止";
  if (delta === 1) return "明天截止";
  if (delta <= 7) return `${delta} 天后截止`;
  return `截止 ${formatFocusDate(value, true)}`;
}

export function formatRelativeMailAge(
  value?: string | null,
  asOf?: string | Date,
): string {
  if (!value) return "";
  const targetCst = toCstDateStr(value);
  if (!targetCst) return "";
  const refDate = asOf instanceof Date ? asOf : asOf ? new Date(asOf) : new Date();
  const refCst = getCstTodayDateStr(Number.isFinite(refDate.getTime()) ? refDate : new Date());
  const delta = diffCstDays(targetCst, refCst);
  if (delta === 0) return "今日";
  if (delta === -1) return "昨天";
  if (delta < -1 && delta >= -7) return `${Math.abs(delta)} 天前`;
  return formatFocusDate(value, true);
}

/**
 * 计算指定天数后早晨的目标时间（默认为 CST 上午 09:00），返回规范 ISO 字符串。
 * 例如在 2026-09-11 15:00 CST 推迟 1 天，目标时间为 2026-09-12 09:00:00 CST (2026-09-12T01:00:00.000Z)。
 */
export function computeNextMorningIso(
  days = 1,
  targetCstHour = 9,
  now = new Date(),
): string {
  const { year, month, day } = getCstParts(now);
  const targetUtcMs = Date.UTC(
    year,
    month - 1,
    day + days,
    targetCstHour - 8,
    0,
    0,
    0,
  );
  return new Date(targetUtcMs).toISOString();
}

/**
 * 计算「今天稍后」提醒时间：
 * - CST 13:00 前：今日 15:00
 * - CST 13:00–18:59：当前整点 +2 小时（最晚今日 21:00）
 * - CST 19:00 及以后：顺延至明天上午 09:00
 */
export function computeLaterTodayIso(now = new Date()): string {
  const { year, month, day, hour } = getCstParts(now);
  if (hour >= 19) {
    return computeNextMorningIso(1, 9, now);
  }
  const targetCstHour = hour < 13 ? 15 : Math.min(21, hour + 2);
  const targetUtcMs = Date.UTC(
    year,
    month - 1,
    day,
    targetCstHour - 8,
    0,
    0,
    0,
  );
  return new Date(targetUtcMs).toISOString();
}

/**
 * 计算「下周一上午 09:00 CST」的 ISO 时间字符串。
 */
export function computeNextMondayMorningIso(now = new Date()): string {
  const { weekday } = getCstParts(now);
  // weekday: 0=Sun -> +1, 1=Mon -> +7, 2=Tue -> +6, ..., 6=Sat -> +2
  const daysUntilNextMonday = weekday === 0 ? 1 : 8 - weekday;
  return computeNextMorningIso(daysUntilNextMonday, 9, now);
}

/**
 * 将 YYYY-MM-DD 转为中文可读日期与星期（无宿主 locale 差异），如 "2026年12月28日（周一）"。
 */
export function formatChineseDateWithWeekday(dateStr: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || "").trim());
  if (!m) return dateStr;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    !Number.isFinite(utc.getTime()) ||
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return dateStr;
  }
  const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  return `${year}年${month}月${day}日（${weekdays[utc.getUTCDay()]}）`;
}

/**
 * 将 YYYY-MM-DD 转为该日 CST 09:00 的规范 ISO 字符串。
 */
export function computeDateMorningIso(dateStr: string, targetCstHour = 9): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  if (!y || !m || !d) return computeNextMorningIso(1, targetCstHour);
  return new Date(Date.UTC(y, m - 1, d, targetCstHour - 8, 0, 0, 0)).toISOString();
}
