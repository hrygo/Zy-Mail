import type {
  MailSearchAttachmentFilter,
  MailSearchContext,
  MailSearchDirection,
  MailSearchFilters,
  MailSearchKeywordMode,
  MailSearchLevel,
  MailSearchQuery,
  MailSearchReadStatus,
  MailSearchRecord,
  MailSearchSort,
  MailSearchTriageState,
} from "./types";
import { formatPriorityLabel } from "./utils/priority-labels";

export const DEFAULT_MAIL_SEARCH_PAGE_SIZE = 30;
export const MAX_RECENT_SEARCHES = 6;
export const MAX_RECENT_SEARCH_LENGTH = 200;

const DIRECTIONS: MailSearchDirection[] = ["all", "inbound", "outbound"];
const LEVELS: MailSearchLevel[] = ["all", "P0", "P1", "P2"];
const READ_STATUSES: MailSearchReadStatus[] = ["all", "read", "unread"];
const TRIAGE_STATES: MailSearchTriageState[] = ["all", "open", "handled", "snoozed", "spam"];
const ATTACHMENT_FILTERS: MailSearchAttachmentFilter[] = ["all", "true", "false"];
const SORTS: MailSearchSort[] = ["relevance", "latest"];
const KEYWORD_MODES: MailSearchKeywordMode[] = ["phrase", "all_words"];

export const DEFAULT_MAIL_SEARCH_FILTERS: MailSearchFilters = Object.freeze({
  direction: "all",
  level: "all",
  readStatus: "all",
  triageState: "all",
  includeSpam: false,
  hasAttachment: "all",
  since: "",
  until: "",
  sender: "",
  recipient: "",
  cc: "",
});

function enumOrDefault<T extends string>(value: unknown, values: readonly T[], fallback: T): T {
  return typeof value === "string" && values.includes(value as T) ? value as T : fallback;
}

function normalizeText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function normalizeMailSearchFilters(value: Partial<MailSearchFilters> = {}): MailSearchFilters {
  return {
    direction: enumOrDefault(value.direction, DIRECTIONS, DEFAULT_MAIL_SEARCH_FILTERS.direction),
    level: enumOrDefault(value.level, LEVELS, DEFAULT_MAIL_SEARCH_FILTERS.level),
    readStatus: enumOrDefault(value.readStatus, READ_STATUSES, DEFAULT_MAIL_SEARCH_FILTERS.readStatus),
    triageState: enumOrDefault(value.triageState, TRIAGE_STATES, DEFAULT_MAIL_SEARCH_FILTERS.triageState),
    includeSpam: value.includeSpam === true,
    hasAttachment: enumOrDefault(value.hasAttachment, ATTACHMENT_FILTERS, DEFAULT_MAIL_SEARCH_FILTERS.hasAttachment),
    since: normalizeText(value.since),
    until: normalizeText(value.until),
    sender: normalizeText(value.sender),
    recipient: normalizeText(value.recipient),
    cc: normalizeText(value.cc),
  };
}

/**
 * Strips filter combinations that contradict backend search SQL:
 * - `triageState === "spam"` only exists on inbound mail and ignores `includeSpam`.
 * - `outbound` or any explicit `triageState !== "all"` ignores `includeSpam`.
 */
export function sanitizeEffectiveMailSearchFilters(value: Partial<MailSearchFilters> = {}): MailSearchFilters {
  const normalized = normalizeMailSearchFilters(value);
  if (normalized.triageState === "spam") {
    return { ...normalized, direction: "inbound", includeSpam: false };
  }
  if (normalized.direction === "outbound" || normalized.triageState !== "all") {
    return normalized.includeSpam ? { ...normalized, includeSpam: false } : normalized;
  }
  return normalized;
}

type MailSearchContextOverrides = Partial<Omit<MailSearchContext, "filters">> & {
  filters?: Partial<MailSearchFilters>;
};

export function createEmptyMailSearchContext(overrides: MailSearchContextOverrides = {}): MailSearchContext {
  const page = Number.isSafeInteger(overrides.page) && Number(overrides.page) > 0 ? Number(overrides.page) : 1;
  const pageSize = Number.isSafeInteger(overrides.pageSize) && Number(overrides.pageSize) > 0
    ? Math.min(Number(overrides.pageSize), 100)
    : DEFAULT_MAIL_SEARCH_PAGE_SIZE;
  const sort = enumOrDefault(overrides.sort, SORTS, "relevance");
  return {
    query: normalizeText(overrides.query),
    keywordMode: enumOrDefault(overrides.keywordMode, KEYWORD_MODES, "phrase"),
    filters: normalizeMailSearchFilters(overrides.filters),
    page,
    pageSize,
    sort,
    selectedEmailId: overrides.selectedEmailId ?? null,
    scrollTop: Number.isFinite(overrides.scrollTop) && Number(overrides.scrollTop) >= 0 ? Number(overrides.scrollTop) : 0,
    degraded: Boolean(overrides.degraded),
    requestId: typeof overrides.requestId === "string" && overrides.requestId.trim() ? overrides.requestId : null,
  };
}

export function toMailSearchQuery(context: MailSearchContext): MailSearchQuery {
  const filters = normalizeMailSearchFilters(context.filters);
  const keyword = normalizeText(context.query);
  const query: MailSearchQuery = {
    direction: filters.direction,
    page: Math.max(1, Math.floor(context.page) || 1),
    limit: Math.min(100, Math.max(1, Math.floor(context.pageSize) || DEFAULT_MAIL_SEARCH_PAGE_SIZE)),
    sort: keyword ? enumOrDefault(context.sort, SORTS, "relevance") : "latest",
  };
  if (keyword) query.keyword = keyword;
  if (keyword && context.keywordMode === "all_words") query.keyword_mode = "all_words";
  if (filters.level !== "all") query.level = filters.level;
  if (filters.readStatus !== "all") query.read_status = filters.readStatus;
  if (filters.triageState !== "all") query.triage_state = filters.triageState;
  if (filters.includeSpam) query.include_spam = true;
  if (filters.hasAttachment !== "all") query.has_attachment = filters.hasAttachment;
  if (filters.since) query.since = filters.since;
  if (filters.until) query.until = filters.until;
  if (filters.sender) query.sender = filters.sender;
  if (filters.recipient) query.recipient = filters.recipient;
  if (filters.cc) query.cc = filters.cc;
  return query;
}

export function isMailSearchContextEffective(context: MailSearchContext): boolean {
  if (normalizeText(context.query)) return true;
  const filters = normalizeMailSearchFilters(context.filters);
  return filters.level !== "all"
    || filters.readStatus !== "all"
    || filters.triageState !== "all"
    || filters.hasAttachment !== "all"
    || Boolean(filters.since)
    || Boolean(filters.until)
    || Boolean(filters.sender)
    || Boolean(filters.recipient)
    || Boolean(filters.cc);
}

export function mailSearchFilterEntries(
  filters: MailSearchFilters,
): Array<{ key: keyof MailSearchFilters; label: string }> {
  const normalized = normalizeMailSearchFilters(filters);
  const entries: Array<{ key: keyof MailSearchFilters; label: string }> = [];
  if (normalized.level !== "all") entries.push({ key: "level", label: `优先级 ${formatPriorityLabel(normalized.level)}` });
  if (normalized.readStatus !== "all") entries.push({ key: "readStatus", label: normalized.readStatus === "unread" ? "未读" : "已读" });
  if (normalized.triageState !== "all") {
    entries.push({
      key: "triageState",
      label: { open: "待处理", handled: "已处理", snoozed: "已暂缓", spam: "垃圾邮件" }[normalized.triageState],
    });
  }
  if (normalized.includeSpam) entries.push({ key: "includeSpam", label: "包含垃圾邮件" });
  if (normalized.hasAttachment !== "all") entries.push({ key: "hasAttachment", label: normalized.hasAttachment === "true" ? "有附件" : "无附件" });
  if (normalized.since) entries.push({ key: "since", label: `开始日期 ${normalized.since}` });
  if (normalized.until) entries.push({ key: "until", label: `结束日期 ${normalized.until}` });
  if (normalized.sender) entries.push({ key: "sender", label: `发件人 ${normalized.sender}` });
  if (normalized.recipient) entries.push({ key: "recipient", label: `收件人 ${normalized.recipient}` });
  if (normalized.cc) entries.push({ key: "cc", label: `抄送 ${normalized.cc}` });
  return entries;
}

function searchRecordKey(record: Omit<MailSearchRecord, "id">): string {
  return JSON.stringify([record.query, record.keywordMode, normalizeMailSearchFilters(record.filters), record.sort]);
}

export function describeMailSearchRecord(
  record: Pick<MailSearchRecord, "query" | "filters"> & Partial<Pick<MailSearchRecord, "keywordMode">>,
): string {
  const parts = mailSearchFilterEntries(record.filters).map((entry) => entry.label);
  const direction = record.filters.direction === "inbound" ? "收件" : record.filters.direction === "outbound" ? "发件" : "全部邮件";
  const mode = record.keywordMode === "all_words" ? "全部词" : null;
  return [record.query.trim() || direction, mode, ...parts].filter(Boolean).join(" · ");
}

export function recordRecentMailSearch(
  recent: readonly MailSearchRecord[],
  context: Pick<MailSearchContext, "query" | "keywordMode" | "filters" | "sort">,
  limit = MAX_RECENT_SEARCHES,
): MailSearchRecord[] {
  const candidate: Omit<MailSearchRecord, "id"> = {
    query: normalizeText(context.query),
    keywordMode: enumOrDefault(context.keywordMode, KEYWORD_MODES, "phrase"),
    filters: normalizeMailSearchFilters(context.filters),
    sort: context.sort,
  };
  if (!isMailSearchContextEffective({ ...createEmptyMailSearchContext(), ...candidate })) {
    return recent.slice(0, Math.max(0, limit));
  }
  const key = searchRecordKey(candidate);
  return [
    { ...candidate, id: key },
    ...recent.filter((item) => searchRecordKey(item) !== key),
  ].slice(0, Math.max(0, limit));
}

export function recordRecentSearch(recent: readonly string[], query: string, limit = MAX_RECENT_SEARCHES): string[] {
  const normalized = Array.from(normalizeText(query)).slice(0, MAX_RECENT_SEARCH_LENGTH).join("");
  if (!normalized) return recent.slice(0, Math.max(0, limit));
  const deduped = recent.filter((item) => normalizeText(item).toLocaleLowerCase() !== normalized.toLocaleLowerCase());
  return [normalized, ...deduped].slice(0, Math.max(0, limit));
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tagName = target.tagName.toLowerCase();
  return tagName === "input" || tagName === "textarea" || target.isContentEditable;
}

export function isGlobalSearchShortcut(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "target">): boolean {
  const withModifier = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
  if (!withModifier) return false;
  if (event.key === "/") {
    return true;
  }
  return event.key.toLowerCase() === "k" && !isEditableTarget(event.target);
}
