import { WorkspaceError } from "./errors.js";

const DEFAULT_TIMEZONE = "Asia/Shanghai";
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 50;
const PRIORITY_ORDER = Object.freeze({ P0: 0, P1: 1, P2: 2 });
const ATTENTION_ORDER = Object.freeze({ overdue: 0, due: 1, new_mail: 2, open: 3 });
const EXPLICIT_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

function todayError(code, message, details) {
  return new WorkspaceError(code, message, { status: 400, details });
}

function parseExplicitTimestamp(value, field) {
  if (typeof value !== "string" || !EXPLICIT_TIMESTAMP.test(value)) {
    throw todayError("AS_OF_INVALID", `${field} must be an ISO-8601 timestamp with an explicit timezone offset`, { field });
  }
  const match = value.match(EXPLICIT_TIMESTAMP);
  const [, year, month, day, hour, minute, second] = match;
  const numeric = [year, month, day, hour, minute, second || "00"].map(Number);
  const leapYear = numeric[0] % 4 === 0 && (numeric[0] % 100 !== 0 || numeric[0] % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][numeric[1] - 1] || 0;
  if (numeric[1] < 1 || numeric[1] > 12 || numeric[2] < 1 || numeric[2] > daysInMonth
    || numeric[3] > 23 || numeric[4] > 59 || numeric[5] > 59) {
    throw todayError("AS_OF_INVALID", `${field} must be a valid ISO-8601 timestamp`, { field });
  }
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw todayError("AS_OF_INVALID", `${field} must be a valid ISO-8601 timestamp`, { field });
  }
  return parsed;
}

function normalizeAsOf(value, clock) {
  if (value !== undefined) return parseExplicitTimestamp(value, "as_of").toISOString();
  const clockValue = typeof clock === "function" ? clock() : clock;
  const date = clockValue instanceof Date
    ? new Date(clockValue.getTime())
    : typeof clockValue === "number"
      ? new Date(clockValue)
      : parseExplicitTimestamp(clockValue, "clock");
  if (!Number.isFinite(date.getTime())) throw todayError("AS_OF_INVALID", "clock must return a valid timestamp");
  return date.toISOString();
}

function validateTimezone(timezone) {
  if (typeof timezone !== "string" || timezone.trim() === "") {
    throw todayError("TIMEZONE_INVALID", "timezone must be a valid IANA timezone");
  }
  try {
    // Constructing the formatter is the runtime's strict IANA timezone check.
    return new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      calendar: "gregory",
      numberingSystem: "latn",
    });
  } catch {
    throw todayError("TIMEZONE_INVALID", "timezone must be a valid IANA timezone");
  }
}

function validateLimit(limit) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw todayError("LIMIT_INVALID", `limit must be an integer from 1 to ${MAX_LIMIT}`);
  }
  return limit;
}

function localDate(formatter, date) {
  const parts = Object.fromEntries(formatter.formatToParts(date).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function parseStoredDate(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function situationDto(row) {
  return {
    schema_version: 1,
    situation_id: row.situation_id,
    version: row.version,
    title: row.title,
    description: row.description,
    priority: row.priority,
    status: row.status,
    deadline_at: row.deadline_at,
    next_follow_up_at: row.next_follow_up_at,
    waiting_on: row.waiting_on,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function compareIds(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sortLinks(rows) {
  return {
    email_ids: [...new Set(rows.emailIds)].sort((left, right) => left - right),
    thread_ids: [...new Set(rows.threadIds)].sort(compareIds),
  };
}

function linkEmailRows(db, emailIds, threadIds) {
  const clauses = [];
  const params = [];
  if (emailIds.length > 0) {
    clauses.push(`id IN (${emailIds.map(() => "?").join(", ")})`);
    params.push(...emailIds);
  }
  if (threadIds.length > 0) {
    clauses.push(`thread_id IN (${threadIds.map(() => "?").join(", ")})`);
    params.push(...threadIds);
  }
  if (clauses.length === 0) return [];
  return db.prepare(`SELECT id, date, direction FROM emails WHERE ${clauses.join(" OR ")}`).all(...params);
}

function linkedMailSummary(row, emailRows, asOfMs) {
  const updatedAt = parseStoredDate(row.updated_at)?.getTime();
  let latestInboundMs = -Infinity;
  let latestInboundAt = null;
  let hasNewLinkedMail = false;
  for (const email of emailRows) {
    if (email.direction !== "inbound") continue;
    const receivedAt = parseStoredDate(email.date);
    if (!receivedAt) continue;
    const receivedMs = receivedAt.getTime();
    if (receivedMs > asOfMs) continue;
    if (receivedMs > latestInboundMs) {
      latestInboundMs = receivedMs;
      latestInboundAt = receivedAt.toISOString();
    }
    if (Number.isFinite(updatedAt) && receivedMs > updatedAt) hasNewLinkedMail = true;
  }
  return { latestInboundMs, latestInboundAt, hasNewLinkedMail };
}

function attentionFor(row, emailSummary, asOfDate, asOfMs, formatter) {
  const deadline = parseStoredDate(row.deadline_at);
  const followUp = parseStoredDate(row.next_follow_up_at);
  const dates = [deadline, followUp].filter(Boolean);
  const overdue = dates.some((date) => date.getTime() < asOfMs);
  const due = !overdue && dates.some((date) => localDate(formatter, date) === asOfDate);
  const kind = overdue ? "overdue" : due ? "due" : emailSummary.hasNewLinkedMail ? "new_mail" : "open";
  return {
    kind,
    has_new_linked_mail: emailSummary.hasNewLinkedMail,
    latest_linked_inbound_at: emailSummary.latestInboundAt,
  };
}

function activityMs(row, emailSummary) {
  const updatedAt = parseStoredDate(row.updated_at)?.getTime() || 0;
  return Math.max(updatedAt, emailSummary.latestInboundMs === -Infinity ? 0 : emailSummary.latestInboundMs);
}

function compareTodayItems(left, right) {
  return ATTENTION_ORDER[left.attention.kind] - ATTENTION_ORDER[right.attention.kind]
    || (PRIORITY_ORDER[left.situation.priority] ?? 99) - (PRIORITY_ORDER[right.situation.priority] ?? 99)
    || right.activity_ms - left.activity_ms
    || compareIds(left.situation.situation_id, right.situation.situation_id);
}

const SITUATION_SELECT = `SELECT situation_id, version, title, description, priority, status,
  deadline_at, next_follow_up_at, waiting_on, created_at, updated_at
  FROM situations
  WHERE status IN ('active', 'waiting', 'snoozed')`;

export function createSituationTodayService({ db, clock = () => Date.now() } = {}) {
  if (!db || typeof db.prepare !== "function") throw new TypeError("Situation Today service requires db");

  function list(options = {}) {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      throw todayError("SITUATION_TODAY_INPUT_INVALID", "Situation Today input is invalid");
    }
    const unknown = Object.keys(options).filter((key) => !["as_of", "timezone", "limit"].includes(key));
    if (unknown.length > 0) {
      throw todayError("SITUATION_TODAY_INPUT_INVALID", "Situation Today input contains an unknown field", { fields: unknown });
    }
    const asOf = normalizeAsOf(options.as_of, clock);
    const timezone = options.timezone === undefined ? DEFAULT_TIMEZONE : options.timezone;
    const formatter = validateTimezone(timezone);
    const limit = options.limit === undefined ? DEFAULT_LIMIT : validateLimit(options.limit);
    const asOfDate = localDate(formatter, new Date(asOf));
    const asOfMs = new Date(asOf).getTime();

    const candidates = db.prepare(SITUATION_SELECT).all();
    const items = [];
    for (const row of candidates) {
      if (row.status === "snoozed") {
        const followUp = parseStoredDate(row.next_follow_up_at);
        if (!followUp || localDate(formatter, followUp) > asOfDate) continue;
      }
      const emailIds = db.prepare("SELECT email_id FROM situation_emails WHERE situation_id = ? ORDER BY email_id ASC").all(row.situation_id).map((item) => item.email_id);
      const threadIds = db.prepare("SELECT thread_id FROM situation_threads WHERE situation_id = ? ORDER BY thread_id ASC").all(row.situation_id).map((item) => item.thread_id);
      const emailRows = linkEmailRows(db, emailIds, threadIds);
      const emailSummary = linkedMailSummary(row, emailRows, asOfMs);
      const situation = situationDto(row);
      const attention = attentionFor(row, emailSummary, asOfDate, asOfMs, formatter);
      const links = sortLinks({ emailIds, threadIds });
      items.push({ situation, links, attention, activity_ms: activityMs(row, emailSummary) });
    }

    items.sort(compareTodayItems);
    return {
      schema_version: 1,
      as_of: asOf,
      timezone,
      total: items.length,
      items: items.slice(0, limit).map(({ activity_ms: _activityMs, ...item }) => item),
    };
  }

  return Object.freeze({ list });
}
