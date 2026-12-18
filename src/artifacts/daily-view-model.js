import { briefingCounts, briefingEmailMap } from "./briefing.js";

export const LEVEL_RANK = Object.freeze({ P0: 0, P1: 1, P2: 2 });
export const DISPOSITION_RANK = Object.freeze({ create: 0, relate: 1, suggest: 2, needs_evidence: 3 });
export const PRIORITY_RANK_V2 = Object.freeze({ high: 0, normal: 1, medium: 1, low: 2 });

export const DEADLINE_ROLES = Object.freeze({
  internal_collection: "内部收集",
  self_review: "本人审核",
  department_submit: "部门提交",
  external_final: "对外截止",
});

export const FEISHU_DISCARD_RANK = Object.freeze({
  ACTION_CONFLICT_CREATE: 0,
  P0_RISK: 3,
  ACTION_HIGH_CREATE_RELATE: 5,
  ACTION_P2_PROMOTED_RISK: 8,
  P0_GAP_OR_UNKNOWN: 12,
  ACTION_OTHER_CREATE_RELATE: 15,
  P0_NORMAL: 20,
  P1_GAP_OR_UNKNOWN: 25,
  P2_GAP_OR_UNKNOWN: 30,
  ACTION_SUGGEST_OR_NEEDS_EVIDENCE: 35,
  P1_NORMAL: 40,
  CONNECTION: 50,
  P2_NORMAL: 60,
});

const SHANGHAI_DATE_FMT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function hasNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function mapLookup(container, key) {
  if (!container || key == null) return undefined;
  if (container instanceof Map) return container.get(key);
  return Object.hasOwn(container, key) ? container[key] : undefined;
}

/**
 * Resolve effective presentation version without silently upgrading legacy slots or patrol.
 */
export function resolvePresentationVersion({
  pipeline,
  dailyWorkflowPresentation = false,
  presentationVersion,
} = {}) {
  if (pipeline !== "daily") return 0;
  if (presentationVersion === 2) return 2;
  if (presentationVersion === 1) return 1;
  if (dailyWorkflowPresentation === true) return 1;
  return 0;
}

/**
 * Strictly validate calendar YYYY-MM-DD or normalize an ISO-8601 timestamp to Asia/Shanghai YYYY-MM-DD.
 */
export function normalizeDeadlineDate(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const utc = new Date(Date.UTC(year, month - 1, day));
    if (
      utc.getUTCFullYear() === year
      && utc.getUTCMonth() === month - 1
      && utc.getUTCDate() === day
    ) {
      return trimmed;
    }
    return null;
  }
  if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
    const ts = Date.parse(trimmed);
    if (!Number.isFinite(ts)) return null;
    const formatted = SHANGHAI_DATE_FMT.format(new Date(ts));
    return /^\d{4}-\d{2}-\d{2}$/.test(formatted) ? formatted : null;
  }
  return null;
}

export function attentionRank(message) {
  if (hasNonEmptyString(message?.risk)) return 0;
  return (Array.isArray(message?.evidence_gaps) && message.evidence_gaps.length > 0)
    || message?.action_state === "unknown"
    ? 1
    : 2;
}

export function dailyMessageFlags(message, format = (v) => String(v ?? ""), maxGaps = 8, maxChars = 1000) {
  const bounded = (value) => {
    const chars = Array.from(String(value ?? ""));
    return `${format(chars.slice(0, maxChars).join(""), Number.MAX_SAFE_INTEGER)}${chars.length > maxChars ? "…（详见本机日报）" : ""}`;
  };
  const flags = [];
  if (hasNonEmptyString(message?.risk)) flags.push(`风险 ${bounded(message.risk)}`);
  const gaps = Array.isArray(message?.evidence_gaps) ? message.evidence_gaps : [];
  if (gaps.length > 0) {
    const more = gaps.length - maxGaps;
    flags.push(`证据待核 ${gaps.slice(0, maxGaps).map(bounded).join("、")}${more > 0 ? `，另 ${more} 项见本机日报` : ""}`);
  } else if (message?.action_state === "unknown") {
    flags.push("行动待核实");
  }
  return flags;
}

/**
 * Resolve deadline and detect multi-source conflicts strictly within a single action's deadline_sources.
 */
export function resolveDeadlineDisplay(action, { format = (v) => String(v ?? ""), compact = false } = {}) {
  const sources = Array.isArray(action?.deadline_sources) ? action.deadline_sources : [];
  const scopes = new Map();
  const validSources = [];
  for (const source of sources) {
    if (!source || typeof source !== "object") continue;
    const date = normalizeDeadlineDate(source.date);
    if (!date) continue;
    const normalized = { ...source, date };
    validSources.push(normalized);
    const hasRole = hasNonEmptyString(source.role);
    const hasScope = hasNonEmptyString(source.applies_to);
    if (!hasRole && !hasScope) continue;
    const key = JSON.stringify([hasRole ? source.role.trim() : "", hasScope ? source.applies_to.trim() : ""]);
    const prior = scopes.get(key) ?? [];
    prior.push(normalized);
    scopes.set(key, prior);
  }

  const conflicts = [...scopes.values()]
    .filter((matches) => new Set(matches.map((item) => item.date)).size > 1)
    .flat();
  const conflictDates = [...new Set(conflicts.map((item) => item.date))].sort();
  const hasConflict = conflictDates.length > 1;
  const deadline = normalizeDeadlineDate(action?.deadline);
  const summary = deadline
    ? `截止 ${deadline}`
    : hasConflict
      ? `期限冲突，建议先按 ${conflictDates[0]} 准备并确认`
      : "期限待确认";

  const ordered = [...new Set([...conflicts, ...validSources])];
  const limit = compact ? 3 : ordered.length;
  const details = ordered.slice(0, limit).map((source) => {
    const roleLabel = DEADLINE_ROLES[source.role] || format(source.role || "截止", 40);
    const scopeLabel = format(source.applies_to || "", compact ? 50 : 300);
    const refLabel = format(source.ref_id || "", 80);
    const paren = [scopeLabel, refLabel].filter(Boolean).join(" · ");
    return `${source.date} ${roleLabel}${paren ? `（${paren}）` : ""}`;
  });
  if (ordered.length > limit) {
    details.push(`另 ${ordered.length - limit} 个期限来源见本机日报`);
  }
  return {
    deadline,
    hasConflict,
    conflictDates,
    summary,
    details,
    parts: [summary, ...details],
  };
}

/**
 * Pure briefing-free signal aggregation shared across View-Model, report hints, and WebUI hydration.
 */
export function computeReportSignals({ messages = [], actions = [] } = {}) {
  let riskCount = 0;
  let gapCount = 0;
  for (const message of Array.isArray(messages) ? messages : []) {
    if (hasNonEmptyString(message?.risk)) riskCount += 1;
    if (Array.isArray(message?.evidence_gaps) && message.evidence_gaps.length > 0) gapCount += 1;
  }

  let createCount = 0;
  let relateCount = 0;
  let suggestCount = 0;
  let needsEvidenceCount = 0;
  for (const action of Array.isArray(actions) ? actions : []) {
    const disposition = action?.disposition || "create";
    if (disposition === "create") createCount += 1;
    else if (disposition === "relate") relateCount += 1;
    else if (disposition === "needs_evidence") needsEvidenceCount += 1;
    else suggestCount += 1;
  }

  return {
    risk_count: riskCount,
    action_create_count: createCount,
    action_relate_count: relateCount,
    action_suggest_count: suggestCount,
    action_needs_evidence_count: needsEvidenceCount,
    gap_count: gapCount,
  };
}

/**
 * Pure 6-level deterministic action comparator. Returns a new shallow-copied array without mutating inputs.
 */
export function sortDailyActions(actions = [], { levelByMessageId = new Map() } = {}) {
  const list = Array.isArray(actions) ? actions : [];
  return list
    .map((action, originalIndex) => {
      const level = mapLookup(levelByMessageId, action?.message_id)
        ?? action?.level
        ?? action?.email_live?.level
        ?? "P2";
      const disposition = action?.disposition || "create";
      const deadline = normalizeDeadlineDate(action?.deadline);
      const rawMailIndex = Number(action?.mail_index);
      const mailIndex = Number.isSafeInteger(rawMailIndex) && rawMailIndex > 0
        ? rawMailIndex
        : Number.MAX_SAFE_INTEGER;
      return {
        action,
        originalIndex,
        levelRank: LEVEL_RANK[level] ?? 9,
        dispositionRank: DISPOSITION_RANK[disposition] ?? 9,
        priorityRank: PRIORITY_RANK_V2[action?.priority] ?? 9,
        deadline,
        mailIndex,
      };
    })
    .sort((left, right) => {
      if (left.levelRank !== right.levelRank) return left.levelRank - right.levelRank;
      if (left.dispositionRank !== right.dispositionRank) return left.dispositionRank - right.dispositionRank;
      if (left.priorityRank !== right.priorityRank) return left.priorityRank - right.priorityRank;
      if (left.deadline !== right.deadline) {
        if (left.deadline === null) return 1;
        if (right.deadline === null) return -1;
        return left.deadline.localeCompare(right.deadline);
      }
      if (left.mailIndex !== right.mailIndex) return left.mailIndex - right.mailIndex;
      return left.originalIndex - right.originalIndex;
    })
    .map((entry) => entry.action);
}

/**
 * Extract P2 messages with explicit non-empty string risk for top-level escalation.
 * Never mutates counts or removes items from P2.
 */
export function extractPromotedP2Risks(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  return list
    .filter((message) => message?.level === "P2" && hasNonEmptyString(message?.risk))
    .slice()
    .sort((left, right) => {
      const a = Number.isSafeInteger(Number(left?.mail_index)) ? Number(left.mail_index) : Number.MAX_SAFE_INTEGER;
      const b = Number.isSafeInteger(Number(right?.mail_index)) ? Number(right.mail_index) : Number.MAX_SAFE_INTEGER;
      return a - b;
    });
}

function firstNonEmptyField(obj, keys) {
  for (const key of keys) {
    if (hasNonEmptyString(obj?.[key])) return obj[key].trim();
  }
  return "";
}

/**
 * Normalize open-schema connections into deterministic { topic, description, summary, mail_indexes } entries.
 */
export function normalizeConnections(connections = [], { mailIndexByMessageId = new Map() } = {}) {
  const list = Array.isArray(connections) ? connections : [];
  const normalized = [];
  for (const conn of list) {
    if (!conn || typeof conn !== "object") continue;
    const topic = firstNonEmptyField(conn, ["topic", "title", "theme", "label"]);
    const body = firstNonEmptyField(conn, ["description", "summary", "reason", "relation", "note", "detail", "insight"]);
    const indexes = new Set();
    for (const candidateList of [conn.mail_indexes, conn.email_ids, conn.mails, conn.emails, conn.message_ids]) {
      if (!Array.isArray(candidateList)) continue;
      for (const entry of candidateList) {
        if (typeof entry === "string") {
          const mapped = mapLookup(mailIndexByMessageId, entry);
          if (Number.isSafeInteger(mapped) && mapped > 0) {
            indexes.add(mapped);
            continue;
          }
        }
        const raw = entry && typeof entry === "object"
          ? (entry.mail_index ?? entry.email_id ?? entry.id ?? mapLookup(mailIndexByMessageId, entry.message_id))
          : entry;
        const id = Number(raw);
        if (Number.isSafeInteger(id) && id > 0) indexes.add(id);
      }
    }
    const mailIndexes = [...indexes].sort((a, b) => a - b);
    if (!topic && !body && mailIndexes.length === 0) continue;
    const summary = topic && body && topic !== body && !body.startsWith(topic)
      ? `${topic}：${body}`
      : (body || topic || "跨邮件上下文关联");
    normalized.push({
      topic: topic || null,
      description: body || null,
      summary,
      mail_indexes: mailIndexes,
    });
  }
  return normalized;
}

export function feishuMessageDiscardRank(level, message) {
  const rank = attentionRank(message);
  if (level === "P0") {
    if (rank === 0) return FEISHU_DISCARD_RANK.P0_RISK;
    if (rank === 1) return FEISHU_DISCARD_RANK.P0_GAP_OR_UNKNOWN;
    return FEISHU_DISCARD_RANK.P0_NORMAL;
  }
  if (level === "P1") {
    return rank <= 1 ? FEISHU_DISCARD_RANK.P1_GAP_OR_UNKNOWN : FEISHU_DISCARD_RANK.P1_NORMAL;
  }
  return rank <= 1 ? FEISHU_DISCARD_RANK.P2_GAP_OR_UNKNOWN : FEISHU_DISCARD_RANK.P2_NORMAL;
}

export function feishuActionDiscardRank(action, deadlineInfo = resolveDeadlineDisplay(action)) {
  const disposition = action?.disposition || "create";
  if (disposition === "create" && deadlineInfo.hasConflict) {
    return FEISHU_DISCARD_RANK.ACTION_CONFLICT_CREATE;
  }
  if (disposition === "create" || disposition === "relate") {
    return action?.priority === "high"
      ? FEISHU_DISCARD_RANK.ACTION_HIGH_CREATE_RELATE
      : FEISHU_DISCARD_RANK.ACTION_OTHER_CREATE_RELATE;
  }
  return FEISHU_DISCARD_RANK.ACTION_SUGGEST_OR_NEEDS_EVIDENCE;
}

function dateFromBriefing(briefing) {
  const candidate = briefing.meta?.date
    || briefing.generated_at?.slice(0, 10)
    || briefing.emails[0]?.date?.slice(0, 10)
    || "1970-01-01";
  return /^\d{4}-\d{2}-\d{2}$/.test(candidate) ? candidate : "1970-01-01";
}

/**
 * Build the Canonical Daily Report View-Model (presentation_version: 2).
 * Pure function with zero I/O; returns null on empty window.
 */
export function buildDailyReportViewModel({
  briefing,
  analysis,
  context: _context,
  evidence: _evidence,
  batchSeq = 1,
} = {}) {
  if (!Array.isArray(briefing?.emails) || briefing.emails.length === 0) return null;

  const counts = briefingCounts(briefing);
  const emailMap = briefingEmailMap(briefing);
  const levelByMessageId = new Map();
  const mailIndexByMessageId = new Map();
  for (const email of briefing.emails) {
    levelByMessageId.set(email.message_id, email.level);
    mailIndexByMessageId.set(email.message_id, email.mail_index);
  }

  const normalizedBatchSeq = Number.isSafeInteger(Number(batchSeq)) && Number(batchSeq) >= 1
    ? Number(batchSeq)
    : 1;

  const enrichedMessages = (Array.isArray(analysis?.messages) ? analysis.messages : []).map((message) => {
    const email = emailMap.get(message.message_id);
    const level = email?.level || message.level || "P2";
    const mailIndex = email?.mail_index ?? message.mail_index;
    return {
      ...message,
      level,
      mail_index: mailIndex,
      subject: email?.subject || message.subject || "(无主题)",
      from: hasNonEmptyString(email?.from) ? email.from.trim() : "未知",
      date: email?.date || null,
    };
  });

  const groups = { P0: [], P1: [], P2: [] };
  for (const item of enrichedMessages) {
    (groups[item.level] || groups.P2).push(item);
  }
  for (const level of ["P0", "P1", "P2"]) {
    groups[level].sort((left, right) => {
      const rankDiff = attentionRank(left) - attentionRank(right);
      if (rankDiff !== 0) return rankDiff;
      return (left.mail_index ?? Number.MAX_SAFE_INTEGER) - (right.mail_index ?? Number.MAX_SAFE_INTEGER);
    });
  }

  const enrichedActions = (Array.isArray(analysis?.actions) ? analysis.actions : []).map((action) => {
    const email = emailMap.get(action.message_id);
    const deadlineInfo = resolveDeadlineDisplay(action);
    return {
      ...action,
      level: email?.level || "P2",
      mail_index: email?.mail_index ?? action.mail_index ?? null,
      subject: email?.subject || "",
      deadline_info: deadlineInfo,
    };
  });
  const sortedActions = sortDailyActions(enrichedActions, { levelByMessageId });

  const actionBuckets = { create: [], relate: [], suggest: [], needs_evidence: [] };
  for (const action of sortedActions) {
    const bucket = Object.hasOwn(actionBuckets, action.disposition) ? action.disposition : "suggest";
    actionBuckets[bucket].push(action);
  }

  const promotedP2 = extractPromotedP2Risks(enrichedMessages);
  const urgentRadar = [
    ...groups.P0.filter((item) => hasNonEmptyString(item.risk)).map((item) => ({
      mail_index: item.mail_index,
      level: item.level,
      subject: item.subject,
      from: item.from,
      risk: item.risk.trim(),
      interpretation: item.interpretation || "",
      promoted_from_p2: false,
    })),
    ...groups.P1.filter((item) => hasNonEmptyString(item.risk)).map((item) => ({
      mail_index: item.mail_index,
      level: item.level,
      subject: item.subject,
      from: item.from,
      risk: item.risk.trim(),
      interpretation: item.interpretation || "",
      promoted_from_p2: false,
    })),
    ...promotedP2.map((item) => ({
      mail_index: item.mail_index,
      level: "P2",
      subject: item.subject,
      from: item.from,
      risk: item.risk.trim(),
      interpretation: item.interpretation || "",
      promoted_from_p2: true,
    })),
  ];

  const evidenceGaps = enrichedMessages
    .filter((item) => Array.isArray(item.evidence_gaps) && item.evidence_gaps.length > 0)
    .map((item) => ({
      mail_index: item.mail_index,
      level: item.level,
      subject: item.subject,
      gaps: item.evidence_gaps,
    }));

  const connections = normalizeConnections(analysis?.connections, { mailIndexByMessageId });
  const signals = computeReportSignals({ messages: enrichedMessages, actions: sortedActions });

  return {
    presentation_version: 2,
    meta: {
      run_id: briefing.run_id,
      report_date: dateFromBriefing(briefing),
      batch_seq: normalizedBatchSeq,
      cursor: briefing.cursor,
      counts,
      signals,
    },
    headline: String(analysis?.summary ?? "").trim(),
    urgent_radar: urgentRadar,
    promoted_p2_risks: promotedP2,
    actions: {
      ...actionBuckets,
      sorted: sortedActions,
    },
    groups,
    connections,
    evidence_gaps: evidenceGaps,
  };
}
