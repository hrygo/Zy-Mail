import { existsSync, readdirSync, readFileSync } from "node:fs";
import { bumpWebuiDataVersion, LEVEL_SUBQUERY } from "../../../db/index.js";
import {
  EFFECTIVE_TRIAGE_SQL,
  LEVEL_RANK_SQL,
  THREAD_KEY_SQL,
  THREAD_REPLIED_SQL,
} from "../../../services/mail-query-sql.js";
import { displayThreadSubject } from "../../../constants.js";
import { paths } from "../../../paths.js";
import { normalizePlainTextSnippet } from "../../../text.js";
import {
  buildKeywordSearchPlan,
  normalizeSearchKeyword,
  SEARCH_KEYWORD_MODES,
} from "../../../services/search-query.js";
import { cstDayBoundaryMs, isValidExplicitTimestamp } from "../../../util.js";
import { latestDeployCompletion } from "./status-service.js";
import { rewriteHtmlImages } from "./image-proxy.js";
import { getAttachmentMetaFromRow, getAttachmentRows } from "./attachment-reader.js";
import { compactSearchText, compactSearchTextWithMap, compactSqlExpression } from "../../../services/search-normalize.js";
import { DEFAULT_SEARCH_RANKING, recencySql, resolveSearchRanking } from "../../../services/search-ranking.js";
import { config } from "../../../config.js";
import { enrichParticipantFields } from "../../../services/participant-names.js";
import { trainSpam, trainHam, untrainSpam } from "../../../services/spam-bayes-store.js";
import { createMailDraftApprovalService } from "../../../services/mail-draft-approval.js";
import { createMailApprovalGrantsService } from "../../../services/mail-approval-grants.js";
import { getTodayFocus } from "../../../services/today-focus.js";
import {
  getLatestDailyReportSummary,
  getLatestEmailDailyInsight,
} from "../../../services/daily-report-store.js";

// Sent mail is stored with bare addresses; these are the fields the UI renders
// as people.  Display names are filled from local directories at read time only.
const PARTICIPANT_FIELDS = ["to_list", "cc_list", "to_addr", "cc_addr"];
export {
  buildKeywordSearchPlan,
  MAX_SEARCH_KEYWORD_LENGTH,
  normalizeSearchKeyword,
  SEARCH_KEYWORD_MODES,
} from "../../../services/search-query.js";

function parseAddressValue(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.map(String).map((item) => item.trim()).filter(Boolean);

  const text = String(value).trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed.map(String).map((item) => item.trim()).filter(Boolean);
    if (typeof parsed === "string" && parsed.trim()) return [parsed.trim()];
  } catch {}
  return text.split(/[,;]/).map((item) => item.trim()).filter(Boolean);
}

export function sanitizeSnippet(text) {
  return normalizePlainTextSnippet(text, 160);
}

function parseContactText(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  const match = text.match(/^\s*(?:"?([^"<]+?)"?\s*)?<([^>]+)>\s*$/);
  const email = (match?.[2] || (text.includes("@") ? text : "")).trim().toLowerCase();
  const name = (match?.[1] || (email ? email.split("@")[0] : text)).trim();
  return name || email ? { name, email } : null;
}

function participantKey(contact) {
  if (!contact) return "";
  return contact.email
    ? `email:${contact.email.toLowerCase()}`
    : contact.name
      ? `name:${contact.name.toLowerCase()}`
      : "";
}

function addParticipant(participants, contact) {
  if (!contact) return;
  const key = participantKey(contact);
  if (!key) return;

  const existing = participants.get(key);
  if (!existing) {
    participants.set(key, {
      name: contact.name || contact.email,
      email: contact.email || "",
    });
    return;
  }

  if (!existing.email && contact.email) existing.email = contact.email;
}

function senderContact(row) {
  const address = parseContactText(row.from_addr);
  const name = parseContactText(row.from_name);
  if (address) return { name: name?.name || address.name, email: address.email };
  return name;
}

function collectParticipants(rows) {
  const participants = new Map();
  for (const row of rows || []) {
    addParticipant(participants, senderContact(row));
    for (const field of [row.to_addr, row.cc_addr, row.to_list, row.cc_list]) {
      for (const value of parseAddressValue(field)) addParticipant(participants, parseContactText(value));
    }
  }
  return Array.from(participants.values());
}

function usableThreadId(value) {
  return String(value || "").trim() ? value : null;
}

function levelRank(level) {
  return { P0: 3, P1: 2, P2: 1 }[level] || 0;
}

function timestampMillis(value) {
  const parsed = Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? parsed : null;
}

const MATCH_FIELD_BY_PRIORITY = Object.freeze({
  1: "sender",
  2: "subject",
  3: "body",
  4: "attachment_name",
  5: "attachment_summary",
});
const MAX_SENDER_FILTER_LENGTH = 320;

function normalizeSenderFilter(value) {
  const sender = String(value ?? "").trim();
  if (Array.from(sender).length > MAX_SENDER_FILTER_LENGTH) {
    const err = new Error(`Sender filter must be at most ${MAX_SENDER_FILTER_LENGTH} characters`);
    err.statusCode = 400;
    err.code = "INVALID_SENDER_FILTER";
    throw err;
  }
  return sender;
}

function normalizeContactFilter(value, label = "Contact") {
  const contact = String(value ?? "").trim();
  if (Array.from(contact).length > MAX_SENDER_FILTER_LENGTH) {
    const err = new Error(`${label} filter must be at most ${MAX_SENDER_FILTER_LENGTH} characters`);
    err.statusCode = 400;
    err.code = "INVALID_CONTACT_FILTER";
    throw err;
  }
  return contact;
}

function addContactFilter(clauses, params, value, label, columns) {
  const contact = normalizeContactFilter(value, label);
  if (!contact) return;
  const pattern = `%${escapeLikePattern(compactSearchText(contact))}%`;
  clauses.push(`(${columns.map((column) => `${compactSqlExpression(column)} LIKE ? ESCAPE '\\'`).join(" OR ")})`);
  params.push(...columns.map(() => pattern));
}

function foldCompactText(value) {
  let folded = "";
  for (const char of value) {
    const lower = char.toLowerCase();
    folded += Array.from(lower).length === 1 ? lower : char;
  }
  return folded;
}

function buildFieldMatchExcerpt(db, row, field, keyword) {
  let source = "";
  let attachmentName = "";
  if (field === "sender") source = `${row.from_name || ""} ${row.from_addr || ""}`;
  if (field === "subject") source = row.subject || "";
  if (field === "body") source = row.search_body || "";
  if (field === "attachment_name" || field === "attachment_summary") {
    const attachments = db.prepare("SELECT filename, content_summary FROM attachments WHERE email_id = ? ORDER BY id").all(row.id);
    const target = field === "attachment_name" ? "filename" : "content_summary";
    const foldedKeyword = foldCompactText(compactSearchText(keyword));
    const attachment = attachments.find((item) => foldCompactText(compactSearchText(item[target] || "")).includes(foldedKeyword));
    if (!attachment) return null;
    source = attachment[target] || "";
    attachmentName = String(attachment.filename || "").trim();
  }
  source = String(source).replace(/[\r\n]+/g, " ").trim();
  if (!source) return null;
  const mapped = compactSearchTextWithMap(source);
  const foldedKeyword = foldCompactText(compactSearchText(keyword));
  const compactIndex = foldCompactText(mapped.compact).indexOf(foldedKeyword);
  if (compactIndex < 0) return null;
  const originalStart = mapped.originalStarts[compactIndex] ?? 0;
  const originalEnd = mapped.originalStarts[compactIndex + Math.max(0, foldedKeyword.length - 1)] + 1 || originalStart;
  const windowStart = Math.max(0, originalStart - 60);
  const windowEnd = Math.min(source.length, Math.max(originalEnd + 80, windowStart + 180));
  const text = source.slice(windowStart, windowEnd);
  return {
    field,
    text,
    highlight_start: Math.max(0, originalStart - windowStart),
    highlight_end: Math.max(0, Math.min(text.length, originalEnd - windowStart)),
    ...(attachmentName ? { attachment_name: attachmentName } : {}),
  };
}

function escapeLikePattern(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

/**
 * Ranking knobs for this query. Values come from the [search] section of
 * config.toml and fall back to the tuned defaults for anything omitted.
 * Both sources use the same raw, config-shaped keys; resolution happens here
 * and only here, so a caller can never hand in a half-resolved object.
 * `filters.ranking` exists so tests can pin the parameters and stay hermetic
 * regardless of what the developer's own config.toml contains.
 */
function rankingFor(filters) {
  return resolveSearchRanking(filters?.ranking ?? config.search);
}

function compareEmailChronology(left, right) {
  const leftTime = timestampMillis(left.date);
  const rightTime = timestampMillis(right.date);
  if (leftTime !== null && rightTime !== null && leftTime !== rightTime) return leftTime - rightTime;
  if (leftTime !== null && rightTime === null) return 1;
  if (leftTime === null && rightTime !== null) return -1;
  const dateCompare = String(left.date || "").localeCompare(String(right.date || ""));
  return dateCompare || Number(left.id || 0) - Number(right.id || 0);
}

function summarizeThreadEmails(db, emails) {
  const rows = [...(emails || [])].sort(compareEmailChronology);
  const first = rows[0] || null;
  const latest = rows[rows.length - 1] || null;
  const highestRank = rows.reduce((max, row) => Math.max(max, levelRank(row.level)), 0);
  const attachmentCount = rows.reduce((sum, row) => sum + (Number(row.attachment_count) || 0), 0);
  const pendingActionCount = rows.reduce((sum, row) => sum + (Number(row.pending_action_count) || 0), 0);
  const participants = collectParticipants(rows);
  const highestLevel = highestRank === 3 ? "P0" : highestRank === 2 ? "P1" : highestRank === 1 ? "P2" : null;

  return {
    thread_id: latest?.thread_id || first?.thread_id || null,
    subject: displayThreadSubject(latest?.subject) || "无主题会话",
    highest_level: highestLevel,
    participants,
    participant_count: participants.length,
    first_date: first?.date || null,
    latest_date: latest?.date || null,
    attachment_count: attachmentCount,
    pending_action_count: pendingActionCount,
  };
}

export function listEmails(db, filters = {}) {
  const clauses = [];
  const filterParams = [];
  const includeSpam = filters.include_spam === true || filters.include_spam === "true";
  const keyword = normalizeSearchKeyword(filters.keyword);
  const keywordMode = filters.keyword_mode || "phrase";
  if (!SEARCH_KEYWORD_MODES.includes(keywordMode)) {
    const error = new Error("Invalid keyword mode");
    error.statusCode = 400;
    error.code = "INVALID_SEARCH_QUERY";
    throw error;
  }
  const searchPlan = keyword
    ? buildKeywordSearchPlan(db, keyword, {
        forceLike: filters.forceLikeSearch === true,
        matchMode: keywordMode,
        ranking: rankingFor(filters),
      })
    : null;
  const searchWith = searchPlan ? `WITH ${searchPlan.ctes}` : "";
  const searchJoin = searchPlan?.join ?? "";

  if (filters.direction && filters.direction !== "all") {
    clauses.push("e.direction = ?");
    filterParams.push(filters.direction);
  }
  if (filters.level) {
    clauses.push("c.level = ?");
    filterParams.push(filters.level);
  }

  if (filters.read_status === "unread") {
    clauses.push("COALESCE(e.is_read, 0) = 0");
  } else if (filters.read_status === "read") {
    clauses.push("COALESCE(e.is_read, 0) = 1");
  }

  if (filters.has_attachment === "true" || filters.has_attachment === true) {
    clauses.push("e.has_attachment = 1");
  } else if (filters.has_attachment === "false" || filters.has_attachment === false) {
    clauses.push("(e.has_attachment = 0 OR e.has_attachment IS NULL)");
  }

  const sender = normalizeSenderFilter(filters.sender);
  if (sender) {
    const senderPattern = `%${escapeLikePattern(compactSearchText(sender))}%`;
    clauses.push(`(${compactSqlExpression("e.from_name")} LIKE ? ESCAPE '\\' OR ${compactSqlExpression("e.from_addr")} LIKE ? ESCAPE '\\')`);
    filterParams.push(senderPattern, senderPattern);
  }
  addContactFilter(clauses, filterParams, filters.recipient, "Recipient", ["e.to_addr", "e.to_list"]);
  addContactFilter(clauses, filterParams, filters.cc, "CC", ["e.cc_addr", "e.cc_list"]);

  if (filters.action_status === "pending") {
    clauses.push("(SELECT COUNT(*) FROM action_items ai WHERE ai.email_id = e.id AND ai.status = 'pending') > 0");
  } else if (filters.action_status === "none") {
    clauses.push("(SELECT COUNT(*) FROM action_items ai WHERE ai.email_id = e.id AND ai.status = 'pending') = 0");
  }

  if (filters.reply_status === "replied") {
    clauses.push(`e.direction = 'inbound' AND (${THREAD_REPLIED_SQL})`);
  } else if (filters.reply_status === "unreplied") {
    clauses.push(`e.direction = 'inbound' AND NOT (${THREAD_REPLIED_SQL})`);
  }

  // ISS-024: CST-calendar half-open interval [since 00:00+08, until+1day 00:00+08),
  // evaluated as epoch seconds so ISO/space/`.000Z` stored formats all compare correctly.
  // A supplied-but-unparseable bound must fail closed (400): silently skipping it
  // would widen the result set beyond what the caller asked for.
  if (filters.since) {
    const startMs = cstDayBoundaryMs(filters.since, "start");
    if (startMs === null) {
      const err = new Error("Invalid since date filter");
      err.statusCode = 400;
      err.code = "INVALID_DATE_FILTER";
      throw err;
    }
    clauses.push("CAST(strftime('%s', e.date) AS INTEGER) >= ?");
    filterParams.push(Math.floor(startMs / 1000));
  }
  if (filters.until) {
    const endMs = cstDayBoundaryMs(filters.until, "end");
    if (endMs === null) {
      const err = new Error("Invalid until date filter");
      err.statusCode = 400;
      err.code = "INVALID_DATE_FILTER";
      throw err;
    }
    clauses.push("CAST(strftime('%s', e.date) AS INTEGER) < ?");
    filterParams.push(Math.floor(endMs / 1000));
  }

  if (filters.triage_state && filters.triage_state !== "all") {
    clauses.push(`(${EFFECTIVE_TRIAGE_SQL}) = ?`);
    filterParams.push(filters.triage_state);
  } else if (!includeSpam && filters.triage_state !== "spam") {
    clauses.push(`COALESCE((${EFFECTIVE_TRIAGE_SQL}), '') != 'spam'`);
  }

  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const queryParams = [...(searchPlan?.params ?? []), ...filterParams];

  const relevanceOrder = searchPlan && filters.sort !== "latest" ? `${searchPlan.orderBy}, ` : "";
  const dateOrderDesc = "COALESCE(CAST(strftime('%s', e.date) AS INTEGER), 0) DESC, e.date DESC, e.id DESC";
  let orderBy = `ORDER BY ${relevanceOrder}${dateOrderDesc}`;
  if (filters.sort === "attention") {
    const actionableOrder = `(CASE WHEN (${EFFECTIVE_TRIAGE_SQL}) = 'open' THEN 2 WHEN COALESCE(e.is_read, 0) = 0 AND (${EFFECTIVE_TRIAGE_SQL}) IS NULL THEN 1 ELSE 0 END) DESC`;
    const attentionOrder = `${actionableOrder}, (CASE WHEN c.level='P0' THEN 3 WHEN c.level='P1' THEN 2 ELSE 1 END) DESC, (CASE WHEN COALESCE(e.is_read, 0) = 0 THEN 1 ELSE 0 END) DESC, pending_action_count DESC`;
    orderBy = `ORDER BY ${attentionOrder}, ${relevanceOrder}${dateOrderDesc}`;
  }

  const limit = Math.max(1, Math.min(Number(filters.limit) || 30, 500));
  const page = Math.max(1, Number(filters.page) || 1);
  const offset = (page - 1) * limit;

  const countSql = `
    ${searchWith}
    SELECT COUNT(*) cnt
    FROM emails e
    ${searchJoin}
    LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    LEFT JOIN email_triage et ON et.email_id = e.id
    ${where}
  `;
  let total;

  const searchMatchColumns = searchPlan
    ? `       ${searchPlan.prioritySql} AS match_priority,`
    : "";
  const selectSql = `
    ${searchWith}
    SELECT
      e.id,
      e.message_id,
      e.api_mid,
      e.subject,
      e.from_addr,
      e.from_name,
      e.to_addr,
      e.to_list,
      e.cc_addr,
      e.cc_list,
      e.date,
      e.thread_id,
      e.has_attachment,
      e.direction,
      COALESCE(e.is_read, 0) AS is_read,
      c.level,
      ${searchMatchColumns}
      e.text_body AS search_body,
      SUBSTR(REPLACE(REPLACE(COALESCE(e.text_body, ''), CHAR(10), ' '), CHAR(13), ' '), 1, 1000) AS snippet,
      CASE
        WHEN e.direction = 'outbound' THEN 'not_applicable'
        WHEN e.thread_id IS NULL OR TRIM(e.thread_id) = '' THEN 'unknown'
        WHEN (${THREAD_REPLIED_SQL}) THEN 'replied'
        ELSE 'unreplied'
      END AS reply_status,
      (${EFFECTIVE_TRIAGE_SQL}) AS triage_state,
      COALESCE(et.version, 0) AS triage_version,
      (SELECT COUNT(*) FROM action_items ai WHERE ai.email_id = e.id AND ai.status = 'pending') AS pending_action_count,
      (SELECT COUNT(*) FROM action_items ai WHERE ai.email_id = e.id) AS action_count
    FROM emails e
    ${searchJoin}
    LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    LEFT JOIN email_triage et ON et.email_id = e.id
    ${where}
    ${orderBy}
    LIMIT ? OFFSET ?
  `;

  let rawResults;
  try {
    total = db.prepare(countSql).get(...queryParams).cnt;
    rawResults = db.prepare(selectSql).all(...queryParams, limit, offset);
  } catch (error) {
    // A concurrent rebuild/disable may remove the derived table between plan
    // construction and execution. Retry this request through LIKE once.
    if (searchPlan?.mode === "fts" && filters.forceLikeSearch !== true) {
      return listEmails(db, { ...filters, forceLikeSearch: true });
    }
    throw error;
  }
  enrichParticipantFields(db, rawResults, PARTICIPANT_FIELDS);
  const results = rawResults.map((row) => {
    const matchPriority = Number(row.match_priority);
    const matchField = MATCH_FIELD_BY_PRIORITY[matchPriority] || null;
    const terms = searchPlan?.matchMode === "all_words" ? searchPlan.tokens : [keyword];
    const orderedFields = matchField
      ? [matchField, ...Object.values(MATCH_FIELD_BY_PRIORITY).filter((field) => field !== matchField)]
      : Object.values(MATCH_FIELD_BY_PRIORITY);
    const matchExcerpts = keyword
      ? orderedFields.flatMap((field) => terms.map((term) => buildFieldMatchExcerpt(db, row, field, term)).filter(Boolean)).slice(0, 5)
      : [];
    const matchFields = [...new Set(matchExcerpts.map((excerpt) => excerpt.field))];
    const matchExcerpt = matchExcerpts[0] || null;
    const {
      match_priority: _matchPriority,
      match_score: _MatchScore,
      search_body: _searchBody,
      ...result
    } = row;
    return {
      ...result,
      snippet: matchExcerpt ? matchExcerpt.text : sanitizeSnippet(row.snippet),
      ...(searchPlan
        ? { match_fields: matchFields, ...(matchExcerpt ? { match_excerpt: matchExcerpt } : {}) }
        : {}),
    };
  });

  return {
    count: results.length,
    total,
    page,
    pageCount: Math.ceil(total / limit) || 1,
    limit,
    results,
    ...(searchPlan ? { search: { mode: searchPlan.mode, degraded: Boolean(searchPlan.degraded), keyword_mode: searchPlan.matchMode } } : {}),
  };
}

function bumpDataVersionSafe(db) {
  try {
    bumpWebuiDataVersion(db);
  } catch {
    // Minimal test schemas without webui_meta can ignore version bumps.
  }
}

function validateBulkEmailIds(db, ids) {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500) {
    const err = new Error("Email IDs must be a non-empty array of at most 500 items");
    err.statusCode = 400;
    err.code = "INVALID_IDS";
    throw err;
  }

  const normalizedIds = [...new Set(ids.map((id) => Number(id)))];
  if (normalizedIds.some((id) => !Number.isSafeInteger(id) || id < 1)) {
    const err = new Error("Email IDs must be positive integers");
    err.statusCode = 400;
    err.code = "INVALID_IDS";
    throw err;
  }

  const placeholders = normalizedIds.map(() => "?").join(",");
  const existing = db.prepare(`SELECT id FROM emails WHERE id IN (${placeholders})`).all(...normalizedIds);
  const existingIds = new Set(existing.map((row) => Number(row.id)));
  const missingIds = normalizedIds.filter((id) => !existingIds.has(id));
  if (missingIds.length > 0) {
    const err = new Error("Email not found");
    err.statusCode = 404;
    err.code = "NOT_FOUND";
    err.details = { missing_ids: missingIds };
    throw err;
  }

  return { normalizedIds, placeholders };
}

function restoredFromSpam(state, previous) {
  if (state === "spam") return 0;
  return Number(previous?.effective_state === "spam" || previous?.restored_from_spam === 1);
}

export function setTriageState(db, { emailId, state, snoozedUntil = null, version = 0 }) {
  const id = Number(emailId);
  if (!Number.isSafeInteger(id) || id < 1) {
    const err = new Error("Invalid email ID");
    err.statusCode = 400;
    err.code = "INVALID_ID";
    throw err;
  }
  if (!["open", "handled", "snoozed", "spam"].includes(state)) {
    const err = new Error(`Invalid triage state: ${state}`);
    err.statusCode = 400;
    err.code = "INVALID_STATE";
    throw err;
  }
  const snoozeValue = snoozedUntil === undefined || snoozedUntil === "" ? null : snoozedUntil;
  if (state === "snoozed" && !snoozeValue) {
    const err = new Error("snoozed_until is required when state is snoozed");
    err.statusCode = 400;
    err.code = "INVALID_PARAMS";
    throw err;
  }
  // ISS-024: a timezone-less or unparseable bound would be read as UTC by SQLite
  // but as machine-local by JS — reject ambiguous snooze values at the write boundary.
  if (snoozeValue !== null && !isValidExplicitTimestamp(snoozeValue)) {
    const err = new Error("snoozed_until must be an ISO-8601 timestamp with an explicit timezone (Z or ±HH:MM)");
    err.statusCode = 400;
    err.code = "INVALID_SNOOZE_UNTIL";
    throw err;
  }

  return db.transaction(() => {
    const existing = db.prepare(`
      SELECT
        et.email_id,
        et.state,
        et.version,
        et.restored_from_spam,
        (${EFFECTIVE_TRIAGE_SQL}) AS effective_state
      FROM emails e
      LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
      LEFT JOIN email_triage et ON et.email_id = e.id
      WHERE e.id = ?
    `).get(id);

    if (existing?.email_id) {
      if (Number(existing.version) !== Number(version)) {
        const err = new Error("数据已被其他页面修改，请刷新后重试");
        err.statusCode = 409;
        err.code = "VERSION_CONFLICT";
        err.details = { current_version: existing.version };
        throw err;
      }
      db.prepare(`
        UPDATE email_triage
        SET state = ?, snoozed_until = ?, restored_from_spam = ?,
            version = version + 1, updated_at = datetime('now')
        WHERE email_id = ?
      `).run(state, snoozeValue, restoredFromSpam(state, existing), id);
    } else {
      if (Number(version) !== 0) {
        const err = new Error("数据已被其他页面修改，请刷新后重试");
        err.statusCode = 409;
        err.code = "VERSION_CONFLICT";
        err.details = { current_version: 0 };
        throw err;
      }
      db.prepare(`
        INSERT INTO email_triage (email_id, state, snoozed_until, restored_from_spam, version, created_at, updated_at)
        VALUES (?, ?, ?, ?, 1, datetime('now'), datetime('now'))
      `).run(id, state, snoozeValue, restoredFromSpam(state, existing));
    }

    if (state === "handled" || state === "spam") {
      db.prepare(`
        UPDATE emails
           SET is_read = 1, local_read_override = 1
         WHERE id = ? AND (is_read = 0 OR COALESCE(local_read_override, 0) = 0)
      `).run(id);
    }

    // Incremental Bayesian training feedback loop (uses effective prior state so rescuing
    // classifier-inferred spam also triggers untrainSpam / trainHam).
    const prevEffectiveState = existing?.effective_state || existing?.state || null;
    const mailRow = db.prepare("SELECT from_addr, subject, text_body FROM emails WHERE id = ?").get(id);
    if (mailRow) {
      const mailData = {
        from: mailRow.from_addr || "",
        subject: mailRow.subject || "",
        text: mailRow.text_body || "",
      };
      if (state === "spam" && prevEffectiveState !== "spam") {
        trainSpam(db, mailData);
      } else if (prevEffectiveState === "spam" && state !== "spam") {
        untrainSpam(db, mailData);
        if (state === "open" || state === "handled") {
          trainHam(db, mailData);
        }
      }
    }

    bumpDataVersionSafe(db);
    return db.prepare(`SELECT email_id, state, snoozed_until, version, created_at, updated_at
      FROM email_triage WHERE email_id = ?`).get(id);
  })();
}

/** Persist one local WebUI read decision; this function has no Coremail side effect. */
export function setEmailReadState(db, id, isRead = 1) {
  const numId = Number(id);
  if (!Number.isSafeInteger(numId) || numId < 1) {
    const err = new Error("Invalid email ID");
    err.statusCode = 400;
    err.code = "INVALID_ID";
    throw err;
  }
  const readVal = normalizeReadState(isRead);
  return db.transaction(() => {
    const existing = db.prepare("SELECT id, is_read FROM emails WHERE id = ?").get(numId);
    if (!existing) {
      const err = new Error("Email not found");
      err.statusCode = 404;
      err.code = "NOT_FOUND";
      throw err;
    }
    db.prepare("UPDATE emails SET is_read = ?, local_read_override = 1 WHERE id = ?").run(readVal, numId);
    bumpDataVersionSafe(db);
    return { id: numId, is_read: readVal };
  })();
}

function normalizeReadState(value) {
  if (value === true || value === 1 || value === "1") return 1;
  if (value === false || value === 0 || value === "0") return 0;
  const err = new Error("is_read must be 0 or 1");
  err.statusCode = 400;
  err.code = "INVALID_READ_STATE";
  throw err;
}

/**
 * Persist a conversation read decision in the local database atomically.
 * WebUI read actions intentionally never call Coremail; local_read_override
 * protects the decision from a later background capture using server flags.
 */
export function setEmailsReadState(db, ids, isRead = 1) {
  const { normalizedIds, placeholders } = validateBulkEmailIds(db, ids);
  const readVal = normalizeReadState(isRead);
  db.transaction(() => {
    db.prepare(`
      UPDATE emails
      SET is_read = ?, local_read_override = 1
      WHERE id IN (${placeholders})
    `).run(readVal, ...normalizedIds);
    bumpDataVersionSafe(db);
  })();
  return { ids: normalizedIds, is_read: readVal, count: normalizedIds.length };
}

/** Persist a batch local WebUI triage decision (`open` | `handled` | `snoozed` | `spam`) atomically. */
export function setEmailsTriageState(db, ids, state, { snoozedUntil = null } = {}) {
  if (!["open", "handled", "snoozed", "spam"].includes(state)) {
    const err = new Error(`Invalid batch triage state: ${state}`);
    err.statusCode = 400;
    err.code = "INVALID_STATE";
    throw err;
  }
  const snoozeValue = snoozedUntil === undefined || snoozedUntil === "" ? null : snoozedUntil;
  if (state === "snoozed" && !snoozeValue) {
    const err = new Error("snoozed_until is required when state is snoozed");
    err.statusCode = 400;
    err.code = "INVALID_PARAMS";
    throw err;
  }
  if (snoozeValue !== null && !isValidExplicitTimestamp(snoozeValue)) {
    const err = new Error("snoozed_until must be an ISO-8601 timestamp with an explicit timezone (Z or ±HH:MM)");
    err.statusCode = 400;
    err.code = "INVALID_SNOOZE_UNTIL";
    throw err;
  }
  const effectiveSnooze = state === "snoozed" ? snoozeValue : null;
  const { normalizedIds, placeholders } = validateBulkEmailIds(db, ids);

  db.transaction(() => {
    const existingRows = db.prepare(`
      SELECT
        e.id AS email_id,
        et.restored_from_spam,
        (${EFFECTIVE_TRIAGE_SQL}) AS effective_state
      FROM emails e
      LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
      LEFT JOIN email_triage et ON et.email_id = e.id
      WHERE e.id IN (${placeholders})
    `).all(...normalizedIds);
    const priorTriageById = new Map(existingRows.map((row) => [Number(row.email_id), row]));
    const mailRows = db.prepare(`SELECT id, from_addr, subject, text_body FROM emails WHERE id IN (${placeholders})`).all(...normalizedIds);
    const mailById = new Map(mailRows.map((row) => [Number(row.id), row]));

    // Keep all validated IDs even if a concurrent deletion makes one fail its foreign key.
    const requestedRows = normalizedIds.map(() => "(?, ?)").join(", ");
    const requestedValues = normalizedIds.flatMap((id) => [id, restoredFromSpam(state, priorTriageById.get(id))]);
    db.prepare(`
      WITH requested(email_id, restored_from_spam) AS (VALUES ${requestedRows})
      INSERT INTO email_triage (email_id, state, snoozed_until, restored_from_spam, version, created_at, updated_at)
      SELECT email_id, ?, ?, restored_from_spam, 1, datetime('now'), datetime('now')
      FROM requested WHERE true
      ON CONFLICT(email_id) DO UPDATE SET
        state = excluded.state,
        snoozed_until = excluded.snoozed_until,
        restored_from_spam = excluded.restored_from_spam,
        version = email_triage.version + 1,
        updated_at = excluded.updated_at
    `).run(...requestedValues, state, effectiveSnooze);

    if (state === "handled" || state === "spam") {
      db.prepare(`
        UPDATE emails
           SET is_read = 1, local_read_override = 1
         WHERE id IN (${placeholders}) AND (is_read = 0 OR COALESCE(local_read_override, 0) = 0)
      `).run(...normalizedIds);
    }

    for (const id of normalizedIds) {
      const prevState = priorTriageById.get(id)?.effective_state;
      const mailRow = mailById.get(id);
      if (!mailRow) continue;
      const mailData = {
        from: mailRow.from_addr || "",
        subject: mailRow.subject || "",
        text: mailRow.text_body || "",
      };
      if (state === "spam" && prevState !== "spam") {
        trainSpam(db, mailData);
      } else if (prevState === "spam" && state !== "spam") {
        untrainSpam(db, mailData);
        if (state === "open" || state === "handled") {
          trainHam(db, mailData);
        }
      }
    }

    bumpDataVersionSafe(db);
  })();

  return {
    ids: normalizedIds,
    state,
    ...(state === "snoozed" ? { snoozed_until: effectiveSnooze } : {}),
    count: normalizedIds.length,
  };
}

function findReportFileLocation(dateStr, { obsidianOut = paths.obsidianOut, obsidianArchive = paths.obsidianArchive } = {}) {
  const roots = [
    { root: "obsidian-output", dir: obsidianOut },
    { root: "obsidian-archive", dir: obsidianArchive },
  ];
  const candidates = [];
  for (const { root, dir } of roots) {
    if (!dir || !existsSync(dir)) continue;
    try {
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (entry.name.startsWith(".") || !/\.md$/i.test(entry.name)) continue;
        candidates.push({ root, name: entry.name });
      }
    } catch {
      // Ignore unreadable optional report directories.
    }
  }
  if (candidates.length === 0) return { file_root: null, file_path: null };
  if (dateStr) {
    const exactMatch = candidates.find((item) => item.name.includes(dateStr));
    if (exactMatch) return { file_root: exactMatch.root, file_path: exactMatch.name };
  }
  candidates.sort((a, b) => b.name.localeCompare(a.name));
  return { file_root: candidates[0].root, file_path: candidates[0].name };
}

function readLatestDeployReport({
  deployStatePath = paths.deployState,
  obsidianOut = paths.obsidianOut,
  obsidianArchive = paths.obsidianArchive,
} = {}) {
  if (!existsSync(deployStatePath)) return null;
  try {
    const deployData = JSON.parse(readFileSync(deployStatePath, "utf-8"));
    const completion = latestDeployCompletion(deployData);
    if (!completion) return null;
    const location = findReportFileLocation(completion.date || deployData.date || null, {
      obsidianOut,
      obsidianArchive,
    });
    return {
      title: deployData.title || (completion.date ? `${completion.date} 晨间日报` : "晨间日报"),
      date: completion.date || deployData.date || null,
      deployed_at: completion.completedAt,
      status: "deployed",
      file_root: location.file_root,
      file_path: location.file_path,
    };
  } catch {
    return null;
  }
}

// A failed or interrupted sync job stays actionable until a later job of the
// same type succeeds, or webui_sync_state records a newer successful cycle
// (e.g. the process exited after the sync completed but before the job row was
// finalized). History rows remain in webui_jobs for diagnosis, but the Today
// attention strip must clear once sync has recovered.
const UNRESOLVED_SYNC_FAILURE_SQL = `
  failed.status IN ('failed', 'interrupted')
  AND NOT EXISTS (
    SELECT 1
    FROM webui_jobs AS recovered
    WHERE recovered.type = failed.type
      AND recovered.status = 'succeeded'
      AND (
        COALESCE(julianday(recovered.started_at), 0) > COALESCE(julianday(failed.started_at), 0)
        OR (
          COALESCE(julianday(recovered.started_at), 0) = COALESCE(julianday(failed.started_at), 0)
          AND recovered.id > failed.id
        )
      )
  )
  AND NOT EXISTS (
    SELECT 1
    FROM webui_sync_state AS recovered_state
    WHERE recovered_state.kind = CASE failed.type
        WHEN 'fetchSent' THEN 'outbound'
        ELSE 'inbound'
      END
      AND COALESCE(julianday(recovered_state.last_success_at), 0) > COALESCE(julianday(failed.started_at), 0)
  )
`;

export function getTodayWorkAlerts(db, {
  deployStatePath = paths.deployState,
  obsidianOut = paths.obsidianOut,
  obsidianArchive = paths.obsidianArchive,
} = {}) {
  const approvalCounts = getDraftApprovalCounts(db);
  const failedJobTotal = Number(
    db.prepare(`
      SELECT COUNT(*) AS count FROM webui_jobs AS failed
      WHERE ${UNRESOLVED_SYNC_FAILURE_SQL}
    `).get()?.count || 0,
  );
  const latestReport = getLatestDailyReportSummary(db, {
    runtime: { ...paths, obsidianOut, obsidianArchive },
  }) || readLatestDeployReport({
    deployStatePath,
    obsidianOut,
    obsidianArchive,
  });
  return {
    awaiting_drafts_count: Number(approvalCounts.awaiting || 0),
    failed_jobs_count: failedJobTotal,
    latest_report: latestReport,
  };
}

export function getTodaySummary(db, {
  systemStatus = null,
  deployStatePath = paths.deployState,
  obsidianOut = paths.obsidianOut,
  obsidianArchive = paths.obsidianArchive,
} = {}) {
  const now = new Date().toISOString();

  // 1. Actions: pending, due <= today + 3 days (aligned with Today Focus upcoming D+1..D+3 window), excluding spam mail
  const actionItems = db.prepare(`
    SELECT
      ai.id, ai.email_id, ai.description, ai.deadline, ai.priority, ai.status, ai.version,
      e.subject, e.from_name, e.from_addr, e.date
    FROM action_items ai
    JOIN emails e ON e.id = ai.email_id
    LEFT JOIN email_triage et ON et.email_id = ai.email_id
    WHERE ai.status = 'pending'
      AND COALESCE(et.state, '') != 'spam'
      AND (ai.deadline IS NULL OR ai.deadline <= date('now', '+8 hours', '+3 days'))
    ORDER BY CASE WHEN ai.priority = 'high' THEN 0 ELSE 1 END, ai.deadline ASC, e.date DESC
  `).all();

  // 2. Open P0s (max 5)
  const openP0s = listEmails(db, {
    direction: "inbound",
    level: "P0",
    triage_state: "open",
    limit: 5,
    page: 1,
  });

  // 3. Unread threads (max 5)
  const unreadThreads = listThreads(db, {
    direction: "inbound",
    read_status: "unread",
    limit: 5,
    page: 1,
  });

  // 4. Failures
  const failedJobTotal = db.prepare(`
    SELECT COUNT(*) AS count FROM webui_jobs AS failed
    WHERE ${UNRESOLVED_SYNC_FAILURE_SQL}
  `).get().count;
  const failedJobs = db.prepare(`
    SELECT failed.id, failed.type, failed.status, failed.started_at, failed.error
    FROM webui_jobs AS failed
    WHERE ${UNRESOLVED_SYNC_FAILURE_SQL}
    ORDER BY julianday(failed.started_at) DESC, failed.id DESC LIMIT 5
  `).all().map((job) => ({
    id: job.id,
    component: job.type === "fetchSent" ? "sync.outbound" : "sync.inbound",
    status: job.status,
    occurred_at: job.started_at,
    message: job.error || "同步任务未成功完成",
  }));

  // 5. Latest report
  const latestReport = getLatestDailyReportSummary(db, {
    runtime: { ...paths, obsidianOut, obsidianArchive },
  }) || readLatestDeployReport({
    deployStatePath,
    obsidianOut,
    obsidianArchive,
  });

  return {
    generated_at: now,
    actions: {
      total: actionItems.length,
      items: actionItems.slice(0, 5),
    },
    open_p0: {
      total: openP0s.total,
      items: openP0s.results,
    },
    unread_threads: {
      total: unreadThreads.total,
      items: unreadThreads.results,
    },
    failures: {
      total: failedJobTotal,
      items: failedJobs,
    },
    system_status: systemStatus,
    latest_report: latestReport,
  };
}

export function listThreads(db, filters = {}) {
  const direction = filters.direction || "inbound";
  const isSpamView = filters.triage_state === "spam";
  const excludeSpam = !filters.include_spam && !isSpamView;

  const havingClauses = [
    excludeSpam
      ? "SUM(CASE WHEN direction=? AND COALESCE(triage_state, '') != 'spam' THEN 1 ELSE 0 END) > 0"
      : "SUM(CASE WHEN direction=? THEN 1 ELSE 0 END) > 0",
  ];
  const qualificationParams = [direction];
  const keyword = normalizeSearchKeyword(filters.keyword);
  const searchPlan = keyword
    ? buildKeywordSearchPlan(db, keyword, { forceLike: filters.forceLikeSearch === true, ranking: rankingFor(filters) })
    : null;
  const searchCtes = searchPlan ? `${searchPlan.ctes},` : "";
  const searchJoin = searchPlan?.leftJoin ?? "";
  const searchParams = searchPlan?.params ?? [];
  const searchMatchColumns = searchPlan
    ? `             ${searchPlan.prioritySql} AS match_priority,
             ${searchPlan.scoreSql} AS match_score,`
    : "";

  if (filters.level) {
    havingClauses.push("MAX(level_rank) = ?");
    qualificationParams.push({ P0: 3, P1: 2, P2: 1 }[filters.level]);
  }

  if (searchPlan) {
    havingClauses.push("SUM(CASE WHEN match_priority IS NOT NULL THEN 1 ELSE 0 END) > 0");
  }

  if (filters.read_status === "unread") {
    havingClauses.push(excludeSpam
      ? "SUM(CASE WHEN direction='inbound' AND COALESCE(is_read, 0)=0 AND COALESCE(triage_state, '') != 'spam' THEN 1 ELSE 0 END) > 0"
      : "SUM(CASE WHEN direction='inbound' AND COALESCE(is_read, 0)=0 THEN 1 ELSE 0 END) > 0");
  } else if (filters.read_status === "read") {
    havingClauses.push(excludeSpam
      ? "SUM(CASE WHEN direction='inbound' AND COALESCE(is_read, 0)=0 AND COALESCE(triage_state, '') != 'spam' THEN 1 ELSE 0 END) = 0"
      : "SUM(CASE WHEN direction='inbound' AND COALESCE(is_read, 0)=0 THEN 1 ELSE 0 END) = 0");
  }

  if (filters.triage_state) {
    havingClauses.push("MAX(CASE WHEN direction='inbound' AND triage_state=? THEN 1 ELSE 0 END) = 1");
    qualificationParams.push(filters.triage_state);
  }

  const havingSql = havingClauses.join(" AND ");
  const baseSql = `
    ${searchCtes}
    base AS (
      SELECT e.id, e.thread_id, e.subject, e.from_addr, e.from_name,
             e.to_addr, e.cc_addr, e.to_list, e.cc_list, e.date, e.text_body,
             e.direction, e.is_read, c.level,
${searchMatchColumns}
             (${EFFECTIVE_TRIAGE_SQL}) AS triage_state,
             ${THREAD_KEY_SQL} AS thread_key,
             ${LEVEL_RANK_SQL} AS level_rank,
             (SELECT COUNT(*) FROM attachments a WHERE a.email_id=e.id) AS attachment_count,
             (SELECT COUNT(*) FROM action_items ai WHERE ai.email_id=e.id AND ai.status='pending') AS pending_action_count
      FROM emails e
      ${searchJoin}
      LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id=e.id
      LEFT JOIN email_triage et ON et.email_id=e.id
    ), qualified AS (
      SELECT thread_key
      FROM base
      GROUP BY thread_key
      HAVING ${havingSql}
    )`;

  const threadMatchCtes = searchPlan ? `
    , thread_match_ranked AS (
        SELECT
          thread_key,
          match_priority,
          match_score,
          ROW_NUMBER() OVER (
            PARTITION BY thread_key
            ORDER BY match_score DESC, match_priority ASC
          ) AS match_row
        FROM base
        WHERE match_priority IS NOT NULL
      ),
      thread_matches AS (
        SELECT thread_key, match_priority, match_score
        FROM thread_match_ranked
        WHERE match_row = 1
      )
  ` : "";
  const threadMatchJoin = searchPlan
    ? "JOIN thread_matches ON thread_matches.thread_key = ranked.thread_key"
    : "";
  const threadMatchSelect = searchPlan
    ? ", MAX(thread_matches.match_priority) AS match_priority, MAX(thread_matches.match_score) AS match_score"
    : "";
  const queryParams = [...searchParams, ...qualificationParams];
  const limit = Math.max(1, Math.min(Number(filters.limit) || 30, 500));
  const page = Math.max(1, Number(filters.page) || 1);
  const offset = (page - 1) * limit;
  // A thread inherits the score of its best-matching message, damped by how
  // recent that thread's latest message is.
  const relevanceOrder = searchPlan && filters.sort !== "latest"
    ? `match_score * ${recencySql("latest_date", rankingFor(filters))} DESC, `
    : "";
  const latestDateOrderDesc = "COALESCE(CAST(strftime('%s', latest_date) AS INTEGER), 0) DESC, latest_date DESC";
  const orderSql = filters.sort === "attention"
    ? `CASE highest_level WHEN 'P0' THEN 3 WHEN 'P1' THEN 2 WHEN 'P2' THEN 1 ELSE 0 END DESC, unread_count DESC, pending_action_count DESC, ${relevanceOrder}${latestDateOrderDesc}, anchor_email_id DESC`
    : `${relevanceOrder}${latestDateOrderDesc}, anchor_email_id DESC`;
  const pageSql = `
    WITH ${baseSql}${threadMatchCtes},
    ranked AS (
      SELECT base.*,
             ROW_NUMBER() OVER (
               PARTITION BY base.thread_key
               ORDER BY ${excludeSpam ? "CASE WHEN COALESCE(triage_state, '') = 'spam' THEN 1 ELSE 0 END, " : ""}COALESCE(CAST(strftime('%s', base.date) AS INTEGER), 0) DESC, base.date DESC, base.id DESC
             ) AS recency
      FROM base JOIN qualified USING(thread_key)
    ), summaries AS (
      SELECT ranked.thread_key AS thread_key,
             MAX(CASE WHEN recency=1 THEN id END) AS anchor_email_id,
             MAX(CASE WHEN recency=1 THEN thread_id END) AS thread_id,
             MAX(CASE WHEN recency=1 THEN subject END) AS latest_subject,
             MIN(date) AS first_date,
             MAX(CASE WHEN recency=1 THEN date END) AS latest_date,
             MAX(CASE WHEN recency=1 THEN direction END) AS latest_direction,
             MAX(CASE WHEN recency=1 THEN from_name END) AS latest_from_name,
             MAX(CASE WHEN recency=1 THEN from_addr END) AS latest_from_addr,
             SUBSTR(MAX(CASE WHEN recency=1 THEN text_body END), 1, 220) AS latest_text,
             CASE MAX(level_rank) WHEN 3 THEN 'P0' WHEN 2 THEN 'P1' WHEN 1 THEN 'P2' ELSE NULL END AS highest_level,
             ${excludeSpam ? "SUM(CASE WHEN COALESCE(triage_state, '') != 'spam' THEN 1 ELSE 0 END)" : "COUNT(*)"} AS message_count,
             SUM(CASE WHEN direction='inbound'${excludeSpam ? " AND COALESCE(triage_state, '') != 'spam'" : ""} THEN 1 ELSE 0 END) AS inbound_count,
             SUM(CASE WHEN direction='outbound' THEN 1 ELSE 0 END) AS outbound_count,
             SUM(CASE WHEN direction='inbound' AND COALESCE(is_read, 0)=0${excludeSpam ? " AND COALESCE(triage_state, '') != 'spam'" : ""} THEN 1 ELSE 0 END) AS unread_count,
             SUM(attachment_count) AS attachment_count,
             SUM(pending_action_count) AS pending_action_count
             ${threadMatchSelect}
      FROM ranked
      ${threadMatchJoin}
      GROUP BY ranked.thread_key
    )
    SELECT * FROM summaries
    ORDER BY ${orderSql}
    LIMIT ? OFFSET ?`;
  let total;
  let summaryRows;
  try {
    total = db.prepare(`WITH ${baseSql} SELECT COUNT(*) AS cnt FROM qualified`).get(...queryParams).cnt;
    summaryRows = db.prepare(pageSql).all(...queryParams, limit, offset);
  } catch (error) {
    // A concurrent rebuild/disable may remove the derived table between plan
    // construction and execution. Retry this request through LIKE once.
    if (searchPlan?.mode === "fts" && filters.forceLikeSearch !== true) {
      return listThreads(db, { ...filters, forceLikeSearch: true });
    }
    throw error;
  }

  if (searchPlan) {
    for (const row of summaryRows) {
      delete row.match_priority;
      delete row.match_score;
    }
  }

  const threadKeys = summaryRows.map((row) => row.thread_key);
  const participantsByThread = new Map();
  if (threadKeys.length) {
    const placeholders = threadKeys.map(() => "?").join(",");
    const participantRows = db.prepare(`
      SELECT e.id, e.thread_id, e.from_name, e.from_addr, e.to_addr, e.cc_addr, e.to_list, e.cc_list,
             ${THREAD_KEY_SQL} AS thread_key
      FROM emails e
      WHERE ${THREAD_KEY_SQL} IN (${placeholders})
      ORDER BY e.date ASC, e.id ASC
    `).all(...threadKeys);
    enrichParticipantFields(db, participantRows, PARTICIPANT_FIELDS);
    const rowsByThread = new Map();
    for (const row of participantRows) {
      if (!rowsByThread.has(row.thread_key)) rowsByThread.set(row.thread_key, []);
      rowsByThread.get(row.thread_key).push(row);
    }
    for (const key of threadKeys) participantsByThread.set(key, collectParticipants(rowsByThread.get(key) || []));
  }

  const results = summaryRows.map((row) => {
    const participants = participantsByThread.get(row.thread_key) || [];
    return {
      thread_id: row.thread_id || null,
      anchor_email_id: row.anchor_email_id,
      subject: displayThreadSubject(row.latest_subject) || "无主题会话",
      latest_date: row.latest_date,
      latest_direction: row.latest_direction,
      latest_from_name: row.latest_from_name || null,
      latest_from_addr: row.latest_from_addr || null,
      latest_snippet: sanitizeSnippet(row.latest_text),
      highest_level: row.highest_level,
      participants,
      participant_count: participants.length,
      message_count: row.message_count,
      inbound_count: row.inbound_count,
      outbound_count: row.outbound_count,
      unread_count: row.unread_count,
      attachment_count: row.attachment_count,
      pending_action_count: row.pending_action_count,
    };
  });

  return {
    count: results.length,
    total,
    page,
    pageCount: Math.ceil(total / limit) || 1,
    limit,
    results,
  };
}

export function getEmail(db, id, { roots, root } = {}) {
  const email = db.prepare(`
    SELECT
      e.*,
      c.level,
      c.intent,
      c.classified_by,
      c.reason_code,
      c.reasoning,
      (${EFFECTIVE_TRIAGE_SQL}) AS triage_state,
      COALESCE(et.version, 0) AS triage_version,
      et.snoozed_until
    FROM emails e
    LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id=e.id
    LEFT JOIN email_triage et ON et.email_id=e.id
    WHERE e.id=?
  `).get(id);
  if (!email) return null;
  enrichParticipantFields(db, email, PARTICIPANT_FIELDS);
  const actions = db.prepare("SELECT * FROM action_items WHERE email_id=?").all(id);
  const internalAttachments = getAttachmentRows(db, id);
  const attachments = internalAttachments.map((attachment) => getAttachmentMetaFromRow(attachment, { roots, root }));
  const threadId = usableThreadId(email.thread_id);
  const threadMails = threadId ? db.prepare(`
    SELECT
      e.id,e.subject,e.from_addr,e.from_name,e.date,c.level,c.intent,
      (${EFFECTIVE_TRIAGE_SQL}) AS triage_state,
      COALESCE(et.version, 0) AS triage_version
    FROM emails e
    LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id=e.id
    LEFT JOIN email_triage et ON et.email_id=e.id
    WHERE e.thread_id=? AND e.id!=?
    ORDER BY COALESCE(CAST(strftime('%s', e.date) AS INTEGER), 0) ASC, e.date ASC, e.id ASC
  `).all(threadId,id) : [];

  if (email.html_body) {
    email.html_body = rewriteHtmlImages(email.html_body, id, internalAttachments, db);
  }
  const latest_daily_insight = getLatestEmailDailyInsight(db, id);

  return { email, actions, attachments, threadMails, latest_daily_insight };
}

export function getThread(db, id) {
  const source = db.prepare("SELECT thread_id FROM emails WHERE id=?").get(id);
  if (!source) return null;
  const threadId = usableThreadId(source.thread_id);
  const where = threadId ? "e.thread_id = ?" : "e.id = ?";
  const parameter = threadId || id;
  const emails = db.prepare(`
    SELECT
      e.id, e.message_id, e.subject, e.direction, e.from_addr, e.from_name,
      e.to_addr, e.cc_addr, e.to_list, e.cc_list, e.date, e.text_body, e.thread_id,
      e.is_read, c.level, c.intent,
      (${EFFECTIVE_TRIAGE_SQL}) AS triage_state,
      COALESCE(et.version, 0) AS triage_version,
      (SELECT COUNT(*) FROM attachments a WHERE a.email_id = e.id) AS attachment_count,
      (SELECT COUNT(*) FROM action_items ai WHERE ai.email_id = e.id) AS action_count,
      (SELECT COUNT(*) FROM action_items ai WHERE ai.email_id = e.id AND ai.status='pending') AS pending_action_count
    FROM emails e
    LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id=e.id
    LEFT JOIN email_triage et ON et.email_id=e.id
    WHERE ${where}
    ORDER BY e.id ASC
  `).all(parameter).sort((left, right) => compareEmailChronology(right, left));
  enrichParticipantFields(db, emails, PARTICIPANT_FIELDS);
  const summary = summarizeThreadEmails(db, emails);
  summary.thread_id = threadId;
  return { thread_id: threadId, count: emails.length, summary, emails };
}

function getDraftApprovalCounts(db) {
  const counts = { awaiting: 0, approved: 0 };
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mail_drafts'").get()) return counts;
    const drafts = db.prepare(`
      SELECT d.draft_id, d.current_revision_id, d.approved_content_hash, d.approval_confirmed_at,
        EXISTS (
          SELECT 1 FROM mail_approval_requests r
          WHERE r.draft_id = d.draft_id AND r.revision_id = d.current_revision_id
            AND r.content_hash = d.approved_content_hash
        ) AS has_current_request,
        EXISTS (
          SELECT 1 FROM mail_approval_requests r
          WHERE r.draft_id = d.draft_id AND r.revision_id = d.current_revision_id
            AND r.content_hash = d.approved_content_hash
            AND r.status = CASE WHEN d.approval_confirmed_at IS NULL THEN 'pending' ELSE 'approved' END
            AND julianday(r.expires_at) > julianday('now')
        ) AS has_live_request,
        e.actor AS latest_actor,
        CASE
          WHEN json_extract(e.payload_json, '$.preview_mode') = 'direct' THEN 0
          WHEN json_extract(e.payload_json, '$.approval_request_id') IS NOT NULL THEN EXISTS (
            SELECT 1 FROM mail_approval_requests r
            WHERE r.request_id = json_extract(e.payload_json, '$.approval_request_id')
              AND r.draft_id = d.draft_id
              AND r.revision_id = e.revision_id
          )
          ELSE EXISTS (
            SELECT 1 FROM mail_approval_requests r
            WHERE r.draft_id = d.draft_id AND r.revision_id = e.revision_id
              AND r.requested_actor = e.actor AND r.created_at = e.created_at
              AND NOT EXISTS (
                SELECT 1 FROM mail_draft_events prev
                WHERE prev.draft_id = d.draft_id AND prev.revision_id = e.revision_id
                  AND prev.event_type = 'approval_requested'
                  AND prev.actor = e.actor AND prev.created_at = e.created_at
                  AND prev.rowid < e.rowid
              )
          )
        END AS latest_event_has_request
      FROM mail_drafts d
      LEFT JOIN mail_draft_events e ON e.rowid = (
        SELECT last.rowid FROM mail_draft_events last
        WHERE last.draft_id = d.draft_id AND last.event_type = 'approval_requested'
        ORDER BY last.rowid DESC LIMIT 1
      )
      WHERE d.status = 'awaiting_confirmation'
        AND d.approved_revision_id = d.current_revision_id
        AND d.approved_content_hash IS NOT NULL
        AND d.approval_expires_at IS NOT NULL
        AND julianday(d.approval_expires_at) > julianday('now')
    `).all();
    const now = Date.now();
    let grants;
    for (const draft of drafts) {
      const confirmed = draft.approval_confirmed_at !== null;
      if (confirmed && (!Number.isFinite(Date.parse(draft.approval_confirmed_at))
        || Date.parse(draft.approval_confirmed_at) > now)) continue;

      // A direct WebUI preview can follow an earlier agent request on the same
      // revision. Its latest audit event has no matching request row.
      let count = !draft.has_current_request
        || (draft.latest_actor === "local_user" && !draft.latest_event_has_request);
      if (!count && draft.has_live_request) {
        try {
          grants ??= createMailApprovalGrantsService({
            db, approvalService: createMailDraftApprovalService({ db }),
          });
          const requests = grants.listForReview(draft.draft_id);
          count = requests.some((request) =>
            request.revision_id === draft.current_revision_id
              && request.content_hash === draft.approved_content_hash
              && request.binding_current
              && Number.isFinite(Date.parse(request.expires_at))
              && Date.parse(request.expires_at) > now
              && request.status === (confirmed ? "approved" : "pending"));
        } catch {
          // One malformed or unavailable binding must not hide other drafts.
          continue;
        }
      }
      if (count) counts[confirmed ? "approved" : "awaiting"] += 1;
    }
  } catch {
    return counts;
  }
  return counts;
}

export function getDashboard(db) {
  const total = db.prepare("SELECT COUNT(*) cnt FROM emails").get().cnt;
  const unreadTotal = db.prepare(`
    SELECT COUNT(*) cnt FROM emails e
    LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    LEFT JOIN email_triage et ON et.email_id = e.id
    WHERE e.direction = 'inbound'
      AND COALESCE(e.is_read, 0) = 0
      AND COALESCE((${EFFECTIVE_TRIAGE_SQL}), '') != 'spam'
  `).get().cnt;
  const spamStats = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN COALESCE(e.is_read, 0) = 0 THEN 1 ELSE 0 END) AS unread
    FROM emails e
    LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    LEFT JOIN email_triage et ON et.email_id = e.id
    WHERE e.direction = 'inbound'
      AND (${EFFECTIVE_TRIAGE_SQL}) = 'spam'
  `).get();
  const byDirection = db.prepare(`
    SELECT
      e.direction,
      COUNT(*) AS cnt,
      SUM(CASE WHEN COALESCE(e.is_read, 0) = 0 AND (e.direction != 'inbound' OR COALESCE((${EFFECTIVE_TRIAGE_SQL}), '') != 'spam') THEN 1 ELSE 0 END) AS unread_cnt
    FROM emails e
    LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    LEFT JOIN email_triage et ON et.email_id = e.id
    GROUP BY e.direction
  `).all();
  const priorityMail = db.prepare(`
    SELECT COUNT(*) AS cnt FROM emails e
    LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    LEFT JOIN email_triage et ON et.email_id = e.id
    WHERE e.direction = 'inbound'
      AND c.level IN ('P0', 'P1')
      AND (
        (${EFFECTIVE_TRIAGE_SQL}) = 'open'
        OR (COALESCE(e.is_read, 0) = 0 AND (${EFFECTIVE_TRIAGE_SQL}) IS NULL)
      )
  `).get().cnt;
  const approvalCounts = getDraftApprovalCounts(db);
  let todayFocusCount = 0;
  let todayOverdueCount = 0;
  try {
    const focus = getTodayFocus(db, { section: "today", page_size: 50, offset: 0 });
    todayFocusCount = Number(focus.counts?.today?.work_count || 0) + Number(focus.counts?.review?.work_count || 0);
    todayOverdueCount = (focus.items || []).filter((c) => Array.isArray(c.reasons) && c.reasons.includes("overdue")).length;
  } catch {
    todayFocusCount = 0;
    todayOverdueCount = 0;
  }
  return {
    total,
    unreadTotal,
    priorityMail: Number(priorityMail || 0),
    todayFocusCount,
    todayOverdueCount,
    byDirection,
    spamCount: spamStats?.total || 0,
    spamUnread: spamStats?.unread || 0,
    awaitingDraftsCount: approvalCounts.awaiting,
    approvedDraftsCount: approvalCounts.approved,
    draftsCount: (() => {
      try {
        let count = 0;
        const hasDrafts = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mail_drafts'").get();
        if (hasDrafts) {
          count += Number(db.prepare("SELECT COUNT(*) AS cnt FROM mail_drafts WHERE status IN ('draft', 'awaiting_confirmation')").get()?.cnt || 0);
        }
        const hasCompose = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='human_compose_sessions'").get();
        if (hasCompose) {
          count += Number(db.prepare("SELECT COUNT(*) AS cnt FROM human_compose_sessions WHERE status IN ('editing', 'failed')").get()?.cnt || 0);
        }
        return count;
      } catch {
        return 0;
      }
    })(),
  };
}
