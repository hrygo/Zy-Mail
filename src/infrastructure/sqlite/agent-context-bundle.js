/**
 * Composite read-only context bundle (v2) for external Agents.
 *
 * Designed to eliminate 4-5 sequential round-trips (show + thread + actions +
 * attachments + related knowledge) when answering a question about an email,
 * thread, or topic. Pure local SQLite read-only with deterministic
 * pre-processing, quote stripping, subject-bridged thread fallback,
 * raw_only local-parse guidance, and strict UTF-8 byte-budget degradation.
 */
import { extname } from "node:path";
import { isAgentHandoffCaller } from "../../domain/agent-handoff/cli-command-policy.js";
import { LEVEL_SUBQUERY } from "./level-subquery.js";
import { EFFECTIVE_TRIAGE_SQL, isKnowledgeEntrySpam, nonSpamEmailSqlPredicate } from "./mail-query-sql.js";

// Legacy collaborators (constants, policy, parsers, contextBundleDeps.paths, ids, attachment reads)
// are injected by the src/services/agent-context-bundle.js facade.
let contextBundleDeps = {};
export function configureAgentContextBundle(dependencies) {
  contextBundleDeps = { ...contextBundleDeps, ...dependencies };
}

export const BUNDLE_SCHEMA_VERSION = 2;
export const DEFAULT_BUNDLE_MAX_EMAILS = 10;
export const HARD_BUNDLE_MAX_EMAILS = 30;
export const DEFAULT_BUNDLE_MAX_CHARS = 3_000;
export const HARD_BUNDLE_MAX_CHARS = 20_000;
export const MIN_BUNDLE_MAX_CHARS = 200;
export const DEFAULT_BUNDLE_MAX_BYTES = 32_768;
export const HARD_BUNDLE_MAX_BYTES = 65_536;
export const MIN_BUNDLE_MAX_BYTES = 2_048;
export const MAX_RELATED_KNOWLEDGE = 5;

const MIN_SUBJECT_BRIDGE_LEN = 4;
const SUBJECT_BRIDGE_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
const SUBJECT_BRIDGE_CANDIDATE_LIMIT = 60;

const TEXTUAL_ATTACHMENT_EXTS = new Set([
  ".txt", ".text", ".csv", ".md", ".markdown", ".json", ".xml", ".html", ".htm", ".log", ".eml",
]);
const TEXTUAL_ATTACHMENT_MIME = /^(?:text\/|application\/(?:json|xml|xhtml\+xml|ld\+json)|message\/rfc822)/i;
const RASTER_MIME = /^image\/(?:png|jpe?g|gif|bmp|webp|tiff?)(?:$|;)/i;

const REPLY_DIVIDER_RE = /^\s*[-_=*]{2,}\s*(?:Original Message|原始邮件|原始信息|Reply Message)\s*[-_=*]*\s*$/i;
const FORWARD_DIVIDER_RE = /^\s*[-_=*]{2,}\s*(?:Forwarded message|转发邮件|Begin forwarded message)\s*[-_=*]*\s*$/i;
const OUTLOOK_RULE_RE = /^\s*_{5,}\s*$/;
const CN_QUOTE_INTRO_RE = /^\s*在\s+.{4,140}\s*(?:写道|说)\s*[:：]\s*$/;
const EN_QUOTE_INTRO_RE = /^\s*On\s+.{4,160}\s+wrote\s*:\s*$/i;
const CN_HEADER_START_RE = /^\s*(?:发件人|寄件人)\s*[:：]\s*\S/;
const CN_HEADER_NEXT_RE = /^\s*(?:发送时间|日期|时间|收件人|主题)\s*[:：]/;
const EN_HEADER_START_RE = /^\s*From\s*:\s*\S/i;
const EN_HEADER_NEXT_RE = /^\s*(?:Sent|Date|To|Subject)\s*:/i;

const FULL_DATE_RE = /(\d{4})[年/.-](\d{1,2})[月/.-](\d{1,2})日?/g;
const DEADLINE_PATTERNS = [
  /(\d{4}[年/.-]\d{1,2}[月/.-]\d{1,2}日?)(?:\s*\d{1,2}[：:]\d{2})?\s*(?:之前|前)?(?:完成|反馈|提交|回复|确认|审批|报送)/g,
  /请于\s*(\d{4}[年/.-]\d{1,2}[月/.-]\d{1,2}日?)/g,
  /截止[日期时间]*[：:]?\s*(\d{4}[年/.-]\d{1,2}[月/.-]\d{1,2}日?)/g,
  /(?:deadline|due|by)\s*[:：]?\s*(\d{4}[-/.]\d{1,2}[-/.]\d{1,2})/gi,
  /(?<![\dA-Za-z年./-])(\d{1,2}[月./-]\d{1,2}日?)\s*(?:\d{1,2}[：:]\d{2})?\s*(?:之前|前)?(?:完成|反馈|提交|回复)/g,
];

export class ContextBundleError extends Error {
  constructor(code, message, { status = 400, details = undefined, nextAction = null } = {}) {
    super(message);
    this.name = "ContextBundleError";
    this.code = code;
    this.status = status;
    this.details = details;
    this.retryable = false;
    this.nextAction = nextAction;
  }
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function nullIfBlank(value) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  return trimmed === "" ? null : trimmed;
}

function utf8Bytes(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function sliceCodePoints(text, maxChars) {
  if (maxChars <= 0) return "";
  let count = 0;
  let out = "";
  for (const ch of text) {
    if (count >= maxChars) break;
    out += ch;
    count += 1;
  }
  return out;
}

function countCodePoints(text) {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

/**
 * Strip repeated reply/forward quoted history tails from plain email text so
 * incremental content survives tight char and byte budgets.
 */
export function stripQuotedHistory(rawText, { stripForwarded = true } = {}) {
  const normalized = String(rawText || "").replace(/\r\n?/g, "\n");
  const originalChars = countCodePoints(normalized);
  if (!normalized.trim()) {
    return { text: normalized, quotes_stripped: false, original_chars: originalChars };
  }

  const lines = normalized.split("\n");
  let cutIndex = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (REPLY_DIVIDER_RE.test(line)) {
      cutIndex = i;
      break;
    }
    if (FORWARD_DIVIDER_RE.test(line)) {
      if (!stripForwarded) {
        return { text: normalized, quotes_stripped: false, original_chars: originalChars };
      }
      cutIndex = i;
      break;
    }
    if (CN_QUOTE_INTRO_RE.test(line) || EN_QUOTE_INTRO_RE.test(line)) {
      cutIndex = i;
      break;
    }
    if (i + 1 < lines.length) {
      const joined = `${line.trim()} ${lines[i + 1].trim()}`;
      if (
        (/^\s*在\s+/.test(line) && CN_QUOTE_INTRO_RE.test(joined))
        || (/^\s*On\s+/i.test(line) && EN_QUOTE_INTRO_RE.test(joined))
      ) {
        cutIndex = i;
        break;
      }
    }
    if (OUTLOOK_RULE_RE.test(line)) {
      const lookahead = lines.slice(i + 1, i + 5);
      if (lookahead.some((l) => CN_HEADER_START_RE.test(l) || EN_HEADER_START_RE.test(l))) {
        cutIndex = i;
        break;
      }
    }
    if (CN_HEADER_START_RE.test(line)) {
      const lookahead = lines.slice(i + 1, i + 6);
      if (lookahead.some((l) => CN_HEADER_NEXT_RE.test(l))) {
        cutIndex = i;
        break;
      }
    }
    if (EN_HEADER_START_RE.test(line)) {
      const lookahead = lines.slice(i + 1, i + 6);
      if (lookahead.some((l) => EN_HEADER_NEXT_RE.test(l))) {
        cutIndex = i;
        break;
      }
    }
    if (/^\s*>/.test(line)) {
      const restNonEmpty = lines.slice(i).filter((l) => l.trim() !== "");
      const quotedCount = restNonEmpty.filter((l) => /^\s*>/.test(l)).length;
      if (quotedCount >= 2 && quotedCount / restNonEmpty.length >= 0.6) {
        cutIndex = i;
        break;
      }
    }
  }

  if (cutIndex <= 0) {
    return { text: normalized, quotes_stripped: false, original_chars: originalChars };
  }

  const prefix = lines.slice(0, cutIndex).join("\n").trimEnd();
  if (!prefix.trim()) {
    return { text: normalized, quotes_stripped: false, original_chars: originalChars };
  }

  return {
    text: prefix,
    quotes_stripped: true,
    original_chars: originalChars,
  };
}

function codepointExcerpt(textBody, htmlBody, maxChars, { stripForwarded = true } = {}) {
  const hasTextBody = typeof textBody === "string" && textBody.trim().length > 0;
  const source = hasTextBody ? textBody : contextBundleDeps.htmlToText(htmlBody || "");
  if (!source) {
    return {
      body: "",
      body_source: "none",
      body_chars: 0,
      body_truncated: false,
      quotes_stripped: false,
      original_body_chars: 0,
    };
  }
  const bodySource = hasTextBody ? "text_body" : "html_body";
  const stripped = stripQuotedHistory(source, { stripForwarded });
  const totalIncremental = countCodePoints(stripped.text);
  if (totalIncremental <= maxChars) {
    return {
      body: stripped.text,
      body_source: bodySource,
      body_chars: totalIncremental,
      body_truncated: false,
      quotes_stripped: stripped.quotes_stripped,
      original_body_chars: stripped.original_chars,
    };
  }
  return {
    body: sliceCodePoints(stripped.text, maxChars),
    body_source: bodySource,
    body_chars: maxChars,
    body_truncated: true,
    quotes_stripped: stripped.quotes_stripped,
    original_body_chars: stripped.original_chars,
  };
}

function escapeLikePattern(value) {
  return String(value).replace(/\\/gu, "\\\\").replace(/%/gu, "\\%").replace(/_/gu, "\\_");
}

function compareEmailChronology(left, right) {
  const leftMs = Date.parse(String(left.date || ""));
  const rightMs = Date.parse(String(right.date || ""));
  const leftValid = Number.isFinite(leftMs);
  const rightValid = Number.isFinite(rightMs);
  if (leftValid && rightValid && leftMs !== rightMs) return leftMs - rightMs;
  if (leftValid !== rightValid) return leftValid ? -1 : 1;
  return String(left.date || "").localeCompare(String(right.date || "")) || (Number(left.id) - Number(right.id));
}

function normalizeOptions(options = {}) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new ContextBundleError("CONTEXT_BUNDLE_INPUT_INVALID", "context bundle options must be an object");
  }
  const hasEmail = options.emailId !== undefined && options.emailId !== null;
  const hasThread = options.threadId !== undefined && options.threadId !== null;
  const hasTopic = options.topic !== undefined && options.topic !== null;
  const selectorCount = [hasEmail, hasThread, hasTopic].filter(Boolean).length;

  if (selectorCount === 0) {
    throw new ContextBundleError(
      "CONTEXT_BUNDLE_SELECTOR_REQUIRED",
      "Provide one of --email, --thread, or --topic",
      { nextAction: { code: "INSPECT_USAGE", command: "zy-mail context bundle --help --agent-json" } },
    );
  }
  if (selectorCount > 1) {
    throw new ContextBundleError(
      "CONTEXT_BUNDLE_SELECTOR_CONFLICT",
      "Provide only one of --email, --thread, or --topic per bundle request",
      { nextAction: { code: "INSPECT_USAGE", command: "zy-mail context bundle --help --agent-json" } },
    );
  }

  let emailId = null;
  if (hasEmail) {
    const parsed = Number(options.emailId);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw new ContextBundleError("CONTEXT_BUNDLE_EMAIL_ID_INVALID", "email selector must be a positive integer");
    }
    emailId = parsed;
  }

  let threadId = null;
  if (hasThread) {
    if (typeof options.threadId !== "string" || options.threadId.trim() === "" || options.threadId.length > 512 || /[\0\r\n]/u.test(options.threadId)) {
      throw new ContextBundleError("CONTEXT_BUNDLE_THREAD_ID_INVALID", "thread selector must be a non-empty bounded string");
    }
    threadId = options.threadId.trim();
  }

  let topic = null;
  if (hasTopic) {
    if (typeof options.topic !== "string" || options.topic.trim() === "" || options.topic.length > 200 || /[\0\r\n]/u.test(options.topic)) {
      throw new ContextBundleError("CONTEXT_BUNDLE_TOPIC_INVALID", "topic selector must be a non-empty bounded string");
    }
    topic = options.topic.trim();
  }

  const maxEmails = options.maxEmails ?? DEFAULT_BUNDLE_MAX_EMAILS;
  if (!Number.isSafeInteger(maxEmails) || maxEmails < 1 || maxEmails > HARD_BUNDLE_MAX_EMAILS) {
    throw new ContextBundleError(
      "CONTEXT_BUNDLE_LIMIT_INVALID",
      `max-emails must be an integer between 1 and ${HARD_BUNDLE_MAX_EMAILS}`,
      { details: { min: 1, max: HARD_BUNDLE_MAX_EMAILS } },
    );
  }

  const maxChars = options.maxChars ?? DEFAULT_BUNDLE_MAX_CHARS;
  if (!Number.isSafeInteger(maxChars) || maxChars < MIN_BUNDLE_MAX_CHARS || maxChars > HARD_BUNDLE_MAX_CHARS) {
    throw new ContextBundleError(
      "CONTEXT_BUNDLE_LIMIT_INVALID",
      `max-chars must be an integer between ${MIN_BUNDLE_MAX_CHARS} and ${HARD_BUNDLE_MAX_CHARS}`,
      { details: { min: MIN_BUNDLE_MAX_CHARS, max: HARD_BUNDLE_MAX_CHARS } },
    );
  }

  const maxBytes = options.maxBytes ?? DEFAULT_BUNDLE_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < MIN_BUNDLE_MAX_BYTES || maxBytes > HARD_BUNDLE_MAX_BYTES) {
    throw new ContextBundleError(
      "CONTEXT_BUNDLE_LIMIT_INVALID",
      `max-bytes must be an integer between ${MIN_BUNDLE_MAX_BYTES} and ${HARD_BUNDLE_MAX_BYTES}`,
      { details: { min: MIN_BUNDLE_MAX_BYTES, max: HARD_BUNDLE_MAX_BYTES } },
    );
  }

  return {
    emailId,
    threadId,
    topic,
    maxEmails,
    maxChars,
    maxBytes,
    includeAttachments: options.includeAttachments !== false,
    includeKnowledge: options.includeKnowledge !== false,
    attachmentRoot: options.attachmentRoot || contextBundleDeps.paths.attachments,
  };
}

function selectEmailRows(db, whereClause, params) {
  return db.prepare(`
    SELECT
      e.id, e.api_mid, e.message_id, e.thread_id, e.subject, e.direction,
      e.from_name, e.from_addr, e.to_addr, e.cc_addr, e.date, e.is_read,
      e.text_body, e.html_body,
      c.level,
      (${EFFECTIVE_TRIAGE_SQL}) AS triage_state
    FROM emails e
    LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    LEFT JOIN email_triage et ON et.email_id = e.id
    ${whereClause}
  `).all(...params);
}

function isSpamEmailRow(db, emailId) {
  const row = db.prepare(`
    SELECT 1 AS is_spam
    FROM emails e
    WHERE e.id = ?
      AND NOT (${nonSpamEmailSqlPredicate("e")})
    LIMIT 1
  `).get(emailId);
  return Boolean(row);
}

function isSpamThreadRow(db, threadId) {
  const row = db.prepare(`
    SELECT 1 AS has_spam
    FROM emails e
    WHERE e.thread_id = ?
      AND NOT (${nonSpamEmailSqlPredicate("e")})
    LIMIT 1
  `).get(threadId);
  return Boolean(row);
}

function findSubjectBridgedSiblings(db, anchorRow, existingIds) {
  const subjectKey = contextBundleDeps.normalizeSubject(anchorRow?.subject);
  if (!subjectKey || subjectKey.length < MIN_SUBJECT_BRIDGE_LEN) {
    return { subjectKey, bridgedRows: [] };
  }
  const compactKey = contextBundleDeps.compactSearchText(subjectKey);
  if (!compactKey) {
    return { subjectKey, bridgedRows: [] };
  }
  const pattern = `%${escapeLikePattern(compactKey)}%`;
  const anchorMs = Date.parse(String(anchorRow.date || ""));
  const anchorValid = Number.isFinite(anchorMs);
  const whereParts = [
    `${contextBundleDeps.compactSqlExpression("e.subject")} LIKE ? ESCAPE '\\'`,
    `(${EFFECTIVE_TRIAGE_SQL}) IS NOT 'spam'`,
  ];
  if (isAgentHandoffCaller()) {
    whereParts.push(nonSpamEmailSqlPredicate("e"));
    whereParts.push(`(e.thread_id IS NULL OR TRIM(e.thread_id) = '' OR NOT EXISTS (SELECT 1 FROM emails e2 WHERE e2.thread_id = e.thread_id AND NOT (${nonSpamEmailSqlPredicate("e2")})))`);
  }
  const queryParams = [pattern];
  if (anchorValid) {
    const sqlWindowMs = SUBJECT_BRIDGE_WINDOW_MS + (24 * 60 * 60 * 1000);
    const minIso = new Date(anchorMs - sqlWindowMs).toISOString().slice(0, 10);
    const maxIso = `${new Date(anchorMs + sqlWindowMs).toISOString().slice(0, 10)}\uffff`;
    whereParts.push("(e.date IS NULL OR (e.date >= ? AND e.date <= ?))");
    queryParams.push(minIso, maxIso);
  }
  queryParams.push(SUBJECT_BRIDGE_CANDIDATE_LIMIT);
  const candidates = selectEmailRows(
    db,
    `WHERE ${whereParts.join("\n       AND ")}
     ORDER BY e.date DESC, e.id DESC
     LIMIT ?`,
    queryParams,
  );
  const bridgedRows = [];
  for (const candidate of candidates) {
    if (existingIds.has(candidate.id)) continue;
    if (contextBundleDeps.normalizeSubject(candidate.subject) !== subjectKey) continue;
    const candidateMs = Date.parse(String(candidate.date || ""));
    if (anchorValid && Number.isFinite(candidateMs) && Math.abs(candidateMs - anchorMs) > SUBJECT_BRIDGE_WINDOW_MS) {
      continue;
    }
    existingIds.add(candidate.id);
    bridgedRows.push({ ...candidate, _match_source: "subject_bridged" });
  }
  return { subjectKey, bridgedRows };
}

function resolveAnchor(db, normalized) {
  if (normalized.emailId !== null) {
    const focusRows = selectEmailRows(db, "WHERE e.id = ?", [normalized.emailId]);
    if (focusRows.length === 0) {
      throw new ContextBundleError(
        "CONTEXT_BUNDLE_EMAIL_NOT_FOUND",
        "Email is not available",
        { status: 404, nextAction: { code: "SEARCH_FIRST", command: "zy-mail query search --limit 10 --agent-json" } },
      );
    }
    const focus = focusRows[0];
    const threadId = nullIfBlank(focus.thread_id);
    if (isAgentHandoffCaller()) {
      if (isSpamEmailRow(db, focus.id)) {
        throw new ContextBundleError(
          "SPAM_BLOCKED",
          "Email is classified as spam and blocked from agent access",
          { status: 403 },
        );
      }
      if (threadId && isSpamThreadRow(db, threadId)) {
        throw new ContextBundleError(
          "SPAM_BLOCKED",
          "Thread contains spam email and is blocked from agent access",
          { status: 403 },
        );
      }
    }
    const baseRows = threadId
      ? selectEmailRows(db, "WHERE e.thread_id = ?", [threadId]).map((r) => ({ ...r, _match_source: "thread_id" }))
      : [{ ...focus, _match_source: "focus" }];

    let rows = baseRows;
    let bridgedIds = [];
    let normalizedSubject = null;
    if (!threadId || baseRows.length <= 1) {
      const existingIds = new Set(baseRows.map((r) => r.id));
      const { subjectKey, bridgedRows } = findSubjectBridgedSiblings(db, focus, existingIds);
      if (bridgedRows.length > 0) {
        rows = [...baseRows, ...bridgedRows];
        bridgedIds = bridgedRows.map((r) => r.id).sort((a, b) => a - b);
        normalizedSubject = subjectKey;
      }
    }
    rows.sort(compareEmailChronology);

    return {
      anchor: {
        kind: "email",
        email_id: focus.id,
        thread_id: threadId,
        ...(bridgedIds.length > 0 ? {
          subject_bridged: true,
          bridged_count: bridgedIds.length,
          bridged_email_ids: bridgedIds,
          normalized_subject: normalizedSubject,
        } : {}),
      },
      focusRow: focus,
      rows,
      threadResolution: bridgedIds.length > 0 ? "subject_bridged" : (rows.length > 1 ? "thread_id" : "single"),
      contextRecord: null,
      contextKnowledgeIds: [],
    };
  }

  if (normalized.threadId !== null) {
    const baseRows = selectEmailRows(db, "WHERE e.thread_id = ?", [normalized.threadId])
      .map((r) => ({ ...r, _match_source: "thread_id" }));
    if (baseRows.length === 0) {
      throw new ContextBundleError(
        "CONTEXT_BUNDLE_THREAD_NOT_FOUND",
        "Thread is not available",
        { status: 404, nextAction: { code: "SEARCH_FIRST", command: "zy-mail query search --limit 10 --agent-json" } },
      );
    }
    if (isAgentHandoffCaller() && isSpamThreadRow(db, normalized.threadId)) {
      throw new ContextBundleError(
        "SPAM_BLOCKED",
        "Thread contains spam email and is blocked from agent access",
        { status: 403 },
      );
    }
    let rows = baseRows;
    let bridgedIds = [];
    let normalizedSubject = null;
    if (baseRows.length === 1) {
      const existingIds = new Set(baseRows.map((r) => r.id));
      const { subjectKey, bridgedRows } = findSubjectBridgedSiblings(db, baseRows[0], existingIds);
      if (bridgedRows.length > 0) {
        rows = [...baseRows, ...bridgedRows];
        bridgedIds = bridgedRows.map((r) => r.id).sort((a, b) => a - b);
        normalizedSubject = subjectKey;
      }
    }
    rows.sort(compareEmailChronology);

    return {
      anchor: {
        kind: "thread",
        thread_id: normalized.threadId,
        ...(bridgedIds.length > 0 ? {
          subject_bridged: true,
          bridged_count: bridgedIds.length,
          bridged_email_ids: bridgedIds,
          normalized_subject: normalizedSubject,
        } : {}),
      },
      focusRow: rows[rows.length - 1],
      rows,
      threadResolution: bridgedIds.length > 0 ? "subject_bridged" : (rows.length > 1 ? "thread_id" : "single"),
      contextRecord: null,
      contextKnowledgeIds: [],
    };
  }

  // Topic anchor: match an explicit ctx_ ID, or match office_contexts title/summary,
  // with fallback to keyword-matched local emails so agents can bundle by subject too.
  let contextRecord = null;
  let contextKnowledgeIds = [];
  let hasLinkedSituations = false;

  if (tableExists(db, "office_contexts")) {
    if (contextBundleDeps.isPublicId(normalized.topic, "ctx")) {
      contextRecord = db.prepare(
        "SELECT context_id, kind, title, summary, status, updated_at FROM office_contexts WHERE context_id = ?",
      ).get(normalized.topic) || null;
      if (!contextRecord) {
        throw new ContextBundleError(
          "CONTEXT_BUNDLE_TOPIC_NOT_FOUND",
          "Topic context is not available",
          { status: 404, nextAction: { code: "LIST_TOPICS", command: "zy-mail topic list --agent-json" } },
        );
      }
    } else {
      const compactTopic = contextBundleDeps.compactSearchText(normalized.topic);
      if (compactTopic) {
        const pattern = `%${escapeLikePattern(compactTopic)}%`;
        contextRecord = db.prepare(`
          SELECT context_id, kind, title, summary, status, updated_at
          FROM office_contexts
          WHERE ${contextBundleDeps.compactSqlExpression("title")} LIKE ? ESCAPE '\\'
             OR ${contextBundleDeps.compactSqlExpression("summary")} LIKE ? ESCAPE '\\'
          ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, updated_at DESC, context_id ASC
          LIMIT 1
        `).get(pattern, pattern) || null;
      }
    }

    if (contextRecord) {
      hasLinkedSituations = tableExists(db, "context_situations")
        && (tableExists(db, "situation_emails") || tableExists(db, "situation_threads"));
      if (tableExists(db, "context_knowledge")) {
        contextKnowledgeIds = db.prepare(
          "SELECT entry_id FROM context_knowledge WHERE context_id = ? ORDER BY created_at DESC LIMIT ?",
        ).all(contextRecord.context_id, MAX_RELATED_KNOWLEDGE).map((r) => r.entry_id);
      }
    }
  }

  let rows = [];
  let totalEmails = null;
  if (contextRecord && hasLinkedSituations) {
    const clauses = [];
    const params = [];
    if (tableExists(db, "situation_emails")) {
      clauses.push(`e.id IN (
        SELECT se.email_id
        FROM context_situations cs
        JOIN situation_emails se ON se.situation_id = cs.situation_id
        WHERE cs.context_id = ?
      )`);
      params.push(contextRecord.context_id);
    }
    if (tableExists(db, "situation_threads")) {
      clauses.push(`e.thread_id IN (
        SELECT st.thread_id
        FROM context_situations cs
        JOIN situation_threads st ON st.situation_id = cs.situation_id
        WHERE cs.context_id = ? AND st.thread_id IS NOT NULL AND TRIM(st.thread_id) != ''
      )`);
      params.push(contextRecord.context_id);
    }
    if (clauses.length > 0) {
      const spamGuardClause = isAgentHandoffCaller()
        ? ` AND ${nonSpamEmailSqlPredicate("e")} AND (e.thread_id IS NULL OR TRIM(e.thread_id) = '' OR NOT EXISTS (SELECT 1 FROM emails e2 WHERE e2.thread_id = e.thread_id AND NOT (${nonSpamEmailSqlPredicate("e2")})))`
        : "";
      const contextWhere = `WHERE (${clauses.join(" OR ")}) AND (${EFFECTIVE_TRIAGE_SQL}) IS NOT 'spam'${spamGuardClause}`;
      const fetched = selectEmailRows(
        db,
        `${contextWhere}
         ORDER BY e.date DESC, e.id DESC LIMIT ?`,
        [...params, normalized.maxEmails + 1],
      );
      if (fetched.length <= normalized.maxEmails) {
        rows = fetched.sort(compareEmailChronology);
        totalEmails = rows.length;
      } else {
        rows = fetched.slice(0, normalized.maxEmails).sort(compareEmailChronology);
        totalEmails = Number(
          db.prepare(`
            SELECT COUNT(*) AS cnt
            FROM emails e
            LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
            LEFT JOIN email_triage et ON et.email_id = e.id
            ${contextWhere}
          `).get(...params)?.cnt || 0,
        );
      }
    }
  }

  if (rows.length === 0 && !contextBundleDeps.isPublicId(normalized.topic, "ctx")) {
    const compactTopic = contextBundleDeps.compactSearchText(normalized.topic);
    if (compactTopic) {
      const pattern = `%${escapeLikePattern(compactTopic)}%`;
      const spamGuardClause = isAgentHandoffCaller()
        ? ` AND ${nonSpamEmailSqlPredicate("e")} AND (e.thread_id IS NULL OR TRIM(e.thread_id) = '' OR NOT EXISTS (SELECT 1 FROM emails e2 WHERE e2.thread_id = e.thread_id AND NOT (${nonSpamEmailSqlPredicate("e2")})))`
        : "";
      const keywordWhere = `WHERE (${contextBundleDeps.compactSqlExpression("e.subject")} LIKE ? ESCAPE '\\' OR ${contextBundleDeps.compactSqlExpression("e.text_body")} LIKE ? ESCAPE '\\') AND (${EFFECTIVE_TRIAGE_SQL}) IS NOT 'spam'${spamGuardClause}`;
      const fetched = selectEmailRows(
        db,
        `${keywordWhere}
         ORDER BY e.date DESC, e.id DESC LIMIT ?`,
        [pattern, pattern, normalized.maxEmails + 1],
      );
      if (fetched.length <= normalized.maxEmails) {
        rows = fetched.sort(compareEmailChronology);
        totalEmails = rows.length;
      } else {
        rows = fetched.slice(0, normalized.maxEmails).sort(compareEmailChronology);
        totalEmails = Number(
          db.prepare(`
            SELECT COUNT(*) AS cnt
            FROM emails e
            LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
            LEFT JOIN email_triage et ON et.email_id = e.id
            ${keywordWhere}
          `).get(pattern, pattern)?.cnt || 0,
        );
      }
    }
  }

  if (rows.length === 0 && !contextRecord && contextKnowledgeIds.length === 0) {
    throw new ContextBundleError(
      "CONTEXT_BUNDLE_TOPIC_NOT_FOUND",
      "No matching topic context or emails found",
      { status: 404, nextAction: { code: "SEARCH_FIRST", command: "zy-mail query search --limit 10 --agent-json" } },
    );
  }

  rows = rows.map((r) => ({ ...r, _match_source: "topic" }));

  return {
    anchor: {
      kind: "topic",
      ...(contextRecord ? { context_id: contextRecord.context_id, title: contextRecord.title } : {}),
    },
    focusRow: rows.length > 0 ? rows[rows.length - 1] : null,
    rows,
    totalEmails: totalEmails ?? rows.length,
    threadResolution: "topic",
    contextRecord,
    contextKnowledgeIds,
  };
}

function windowEmailRows(rows, { focusEmailId, maxEmails }) {
  if (rows.length <= maxEmails) {
    return { kept: rows, total: rows.length, truncated: false };
  }
  if (focusEmailId !== null) {
    const focusIdx = rows.findIndex((row) => row.id === focusEmailId);
    if (focusIdx >= 0) {
      if (rows.length - focusIdx <= maxEmails) {
        return { kept: rows.slice(rows.length - maxEmails), total: rows.length, truncated: true };
      }
      const half = Math.floor(maxEmails / 2);
      const start = Math.max(0, Math.min(rows.length - maxEmails, focusIdx - half));
      return { kept: rows.slice(start, start + maxEmails), total: rows.length, truncated: true };
    }
  }
  return { kept: rows.slice(rows.length - maxEmails), total: rows.length, truncated: true };
}

function formatBundleEmail(row, maxChars, { stripForwarded = true } = {}) {
  const excerpt = codepointExcerpt(row.text_body, row.html_body, maxChars, { stripForwarded });
  const needsFullRead = excerpt.body_truncated || excerpt.quotes_stripped;
  return {
    id: row.id,
    api_mid: nullIfBlank(row.api_mid),
    message_id: nullIfBlank(row.message_id),
    thread_id: nullIfBlank(row.thread_id),
    subject: row.subject ?? "",
    direction: row.direction || null,
    from_name: nullIfBlank(row.from_name),
    from_addr: nullIfBlank(row.from_addr),
    to_addr: nullIfBlank(row.to_addr),
    cc_addr: nullIfBlank(row.cc_addr),
    date: row.date || null,
    is_read: Number(row.is_read) === 1,
    level: row.level || null,
    triage_state: row.triage_state || null,
    match_source: row._match_source || "thread_id",
    ...excerpt,
    read_full_command: needsFullRead ? `zy-mail query show ${row.id} --full --agent-json` : null,
  };
}

function toFocusPointer(emailEntry) {
  if (!emailEntry) return null;
  const { body: _body, ...meta } = emailEntry;
  return {
    ...meta,
    in_thread_emails: true,
  };
}

function resolveAttachmentReadMode(projected) {
  const filename = String(projected?.filename || "").trim().toLowerCase();
  const mime = String(projected?.media_type ?? projected?.mime_type ?? "").trim().toLowerCase();
  const extension = extname(filename);
  const format = contextBundleDeps.attachmentParserFormat(filename);
  if (format) return format;
  if (contextBundleDeps.isRasterAttachment(filename) || RASTER_MIME.test(mime)) return "ocr_required";
  if (TEXTUAL_ATTACHMENT_MIME.test(mime) || TEXTUAL_ATTACHMENT_EXTS.has(extension)) return "text";
  return "unsupported";
}

function enrichBundleAttachment(projected) {
  const { remote_id: _remoteId, ...safeProjected } = projected;
  const readMode = resolveAttachmentReadMode(safeProjected);
  let readable = false;
  let requiresLocalParse = false;
  let readCommand = null;

  if (safeProjected.text_state === "parsed") {
    readable = true;
    readCommand = `zy-mail attachment text --id ${safeProjected.attachment_id} --agent-json`;
  } else if (safeProjected.text_state === "raw_only") {
    const eligibility = contextBundleDeps.attachmentEligibility({ availability: "raw_only", read_mode: readMode });
    if (eligibility.report_readable) {
      readable = true;
      requiresLocalParse = true;
      readCommand = `zy-mail attachment text --id ${safeProjected.attachment_id} --local-parse --agent-json`;
    }
  }

  return {
    ...safeProjected,
    read_mode: readMode,
    readable,
    requires_local_parse: requiresLocalParse,
    read_command: readCommand,
  };
}

function splitAddresses(raw) {
  if (!raw || typeof raw !== "string") return [];
  return raw
    .split(/[,;]+/)
    .map((part) => contextBundleDeps.extractEmail(part))
    .filter((addr) => addr && addr.includes("@"));
}

function isValidMonthDay(month, day) {
  return month >= 1 && month <= 12 && day >= 1 && day <= 31;
}

function deduplicateShortDates(dateSet) {
  const fullSuffixes = new Set();
  for (const d of dateSet) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) {
      fullSuffixes.add(d.slice(5));
    }
  }
  return [...dateSet]
    .filter((d) => !(/^\d{2}-\d{2}$/.test(d) && fullSuffixes.has(d)))
    .sort();
}

function normalizeFullDates(text) {
  const out = [];
  for (const match of String(text || "").matchAll(FULL_DATE_RE)) {
    const m = Number(match[2]);
    const d = Number(match[3]);
    if (!isValidMonthDay(m, d)) continue;
    out.push(`${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`);
  }
  return out;
}

function extractNormalizedDeadlines(text, actionDeadlines = []) {
  const dates = new Set();
  const addRawDate = (raw) => {
    const normalized = normalizeFullDates(raw);
    if (normalized.length > 0) {
      normalized.forEach((d) => dates.add(d));
      return;
    }
    const trimmed = String(raw || "").trim();
    if (!trimmed) return;
    const md = /^(\d{1,2})[月./-](\d{1,2})日?$/.exec(trimmed);
    if (md) {
      if (isValidMonthDay(Number(md[1]), Number(md[2]))) {
        dates.add(`${md[1].padStart(2, "0")}-${md[2].padStart(2, "0")}`);
      }
      return;
    }
    dates.add(trimmed.slice(0, 40));
  };
  for (const deadline of actionDeadlines) {
    if (!deadline) continue;
    addRawDate(deadline);
  }
  const source = String(text || "");
  for (const pattern of DEADLINE_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(source)) !== null) {
      addRawDate(match[1]);
    }
  }
  return deduplicateShortDates(dates);
}

function buildPreprocessedSummary({ threadEmails, focusEmailId, actionItems, attachments, threadResolution }) {
  let inboundCount = 0;
  let outboundCount = 0;
  for (const email of threadEmails) {
    if (email.direction === "outbound") outboundCount += 1;
    else if (email.direction === "inbound") inboundCount += 1;
  }
  const latest = threadEmails.length > 0 ? threadEmails[threadEmails.length - 1] : null;
  const replyState = {
    has_outbound: outboundCount > 0,
    awaiting_reply: latest ? latest.direction === "inbound" : false,
    latest_email_id: latest ? latest.id : null,
    latest_direction: latest ? latest.direction : null,
    latest_date: latest ? latest.date : null,
    inbound_count: inboundCount,
    outbound_count: outboundCount,
  };

  const senderMap = new Map();
  const toSet = new Set();
  const ccSet = new Set();
  let focusTo = [];
  let focusCc = [];
  for (const email of threadEmails) {
    const addr = email.from_addr ? contextBundleDeps.extractEmail(email.from_addr) : null;
    if (addr) {
      const existing = senderMap.get(addr) || { name: email.from_name || null, addr, count: 0 };
      if (!existing.name && email.from_name) existing.name = email.from_name;
      existing.count += 1;
      senderMap.set(addr, existing);
    }
    const toList = splitAddresses(email.to_addr);
    const ccList = splitAddresses(email.cc_addr);
    toList.forEach((a) => toSet.add(a));
    ccList.forEach((a) => ccSet.add(a));
    if (email.id === focusEmailId) {
      focusTo = [...new Set(toList)];
      focusCc = [...new Set(ccList)];
    }
  }

  const actionsByEmail = new Map();
  let pendingCount = 0;
  let doneCount = 0;
  let skippedCount = 0;
  let highPriorityPending = 0;
  let nearestDeadline = null;
  for (const item of actionItems) {
    const list = actionsByEmail.get(item.email_id) || [];
    if (item.deadline) list.push(item.deadline);
    actionsByEmail.set(item.email_id, list);

    if (item.status === "pending") {
      pendingCount += 1;
      if (item.priority === "high") highPriorityPending += 1;
      if (item.deadline && (!nearestDeadline || item.deadline < nearestDeadline)) {
        nearestDeadline = item.deadline;
      }
    } else if (item.status === "done") {
      doneCount += 1;
    } else if (item.status === "skipped") {
      skippedCount += 1;
    }
  }

  const perEmailDeadlines = [];
  const allDistinctDates = new Set();
  for (const email of threadEmails) {
    const dates = extractNormalizedDeadlines(
      `${email.subject || ""}\n${email.body || ""}`,
      actionsByEmail.get(email.id) || [],
    );
    if (dates.length > 0) {
      dates.forEach((d) => allDistinctDates.add(d));
      perEmailDeadlines.push({ email_id: email.id, dates });
    }
  }
  const deadlineConflict = deduplicateShortDates(allDistinctDates).length > 1;
  const deadlineSignals = perEmailDeadlines.map(({ email_id, dates }) => ({
    email_id,
    dates,
    conflict_candidate: dates.length > 1 || deadlineConflict,
  }));

  const readableIds = [];
  const localParseIds = [];
  let parsedCount = 0;
  let localParseReadyCount = 0;
  let unreadableCount = 0;
  for (const att of attachments) {
    if (att.text_state === "parsed") {
      parsedCount += 1;
      readableIds.push(att.attachment_id);
    } else if (att.readable && att.requires_local_parse) {
      localParseReadyCount += 1;
      readableIds.push(att.attachment_id);
      localParseIds.push(att.attachment_id);
    } else {
      unreadableCount += 1;
    }
  }

  return {
    reply_state: replyState,
    participants: {
      senders: Array.from(senderMap.values()),
      to: [...toSet],
      cc: [...ccSet],
      focus_to: focusTo,
      focus_cc: focusCc,
    },
    deadline_signals: deadlineSignals,
    deadline_conflict: deadlineConflict,
    action_summary: {
      total: actionItems.length,
      pending: pendingCount,
      done: doneCount,
      skipped: skippedCount,
      high_priority_pending: highPriorityPending,
      nearest_deadline: nearestDeadline,
    },
    attachment_triage: {
      total: attachments.length,
      parsed: parsedCount,
      local_parse_ready: localParseReadyCount,
      unreadable: unreadableCount,
      readable_ids: readableIds,
      local_parse_ids: localParseIds,
    },
    thread_resolution: threadResolution,
  };
}

function readRelatedKnowledge(db, { rows, contextKnowledgeIds }) {
  if (!tableExists(db, "knowledge_entries") || !tableExists(db, "knowledge_revisions")) {
    return [];
  }
  const principal = contextBundleDeps.createLocalCliPrincipal();
  const candidates = new Map();
  const nowIso = new Date().toISOString();
  const MAX_MERGE_CHAIN = 8;

  const selectEntryRow = db.prepare(`
    SELECT e.entry_id, e.scope_id, e.kind, e.status, e.sensitivity, e.merged_into_id, e.valid_until,
           r.title, r.claim, r.citations_json
    FROM knowledge_entries e
    JOIN knowledge_revisions r ON r.entry_id = e.entry_id AND r.revision_id = e.current_revision_id
    WHERE e.entry_id = ?
  `);

  const resolveActiveTarget = (row) => {
    let cursor = row;
    for (let hop = 0; hop <= MAX_MERGE_CHAIN; hop += 1) {
      if (!cursor) return null;
      if (cursor.status === "active") {
        if (cursor.valid_until && cursor.valid_until <= nowIso) return null;
        return cursor;
      }
      if (cursor.status !== "merged" || !cursor.merged_into_id) return null;
      cursor = selectEntryRow.get(cursor.merged_into_id) || null;
    }
    return null;
  };

  const addCandidate = (rawRow, reason) => {
    if (!rawRow) return;
    if (rawRow.status === "merged") {
      try {
        contextBundleDeps.authorizeRead(principal, { scope_id: rawRow.scope_id, sensitivity: rawRow.sensitivity });
      } catch {
        return;
      }
    }
    const row = resolveActiveTarget(rawRow);
    if (!row || candidates.has(row.entry_id)) return;
    if (isAgentHandoffCaller() && isKnowledgeEntrySpam(db, row)) return;
    try {
      let sources = [];
      let resources = [];
      if (tableExists(db, "knowledge_sources") && row.citations_json) {
        const citations = JSON.parse(row.citations_json);
        const sourceIds = Array.isArray(citations)
          ? citations.map((c) => c?.source_version_id).filter((id) => typeof id === "string")
          : [];
        if (sourceIds.length > 0) {
          sources = db.prepare(
            `SELECT source_version_id, sensitivity, resource_id FROM knowledge_sources WHERE source_version_id IN (${sourceIds.map(() => "?").join(",")})`,
          ).all(...sourceIds);
          const resourceIds = [...new Set(sources.map((s) => s.resource_id).filter((id) => typeof id === "string" && id))];
          if (resourceIds.length > 0 && tableExists(db, "workspace_resources")) {
            resources = db.prepare(
              `SELECT resource_id, sensitivity FROM workspace_resources WHERE resource_id IN (${resourceIds.map(() => "?").join(",")})`,
            ).all(...resourceIds);
          }
        }
      }
      const eff = contextBundleDeps.effectiveSensitivity({
        entry: { entry_id: row.entry_id, sensitivity: row.sensitivity },
        sources,
        resources,
      });
      contextBundleDeps.authorizeRead(principal, { scope_id: row.scope_id, sensitivity: eff.sensitivity });
      candidates.set(row.entry_id, {
        entry_id: row.entry_id,
        scope_id: row.scope_id,
        kind: row.kind,
        status: row.status,
        sensitivity: eff.sensitivity,
        title: row.title,
        claim: row.claim,
        match_reason: reason,
        read_command: "zy-mail knowledge read --input - --agent-json",
        read_request: {
          scope_id: row.scope_id,
          items: [{ entry_id: row.entry_id, view: "document" }],
        },
      });
    } catch {
      // Refusal is indistinguishable from absence.
    }
  };

  if (contextKnowledgeIds.length > 0) {
    const placeholders = contextKnowledgeIds.map(() => "?").join(",");
    const linkedRows = db.prepare(`
      SELECT e.entry_id, e.scope_id, e.kind, e.status, e.sensitivity, e.merged_into_id, e.valid_until,
             r.title, r.claim, r.citations_json
      FROM knowledge_entries e
      JOIN knowledge_revisions r ON r.entry_id = e.entry_id AND r.revision_id = e.current_revision_id
      WHERE e.entry_id IN (${placeholders})
      ORDER BY e.updated_at DESC
    `).all(...contextKnowledgeIds);
    for (const row of linkedRows) addCandidate(row, "linked_context");
  }

  const apiMids = rows.map((row) => nullIfBlank(row.api_mid)).filter(Boolean);
  if (apiMids.length > 0 && tableExists(db, "knowledge_sources") && candidates.size < MAX_RELATED_KNOWLEDGE) {
    const sourceRows = db.prepare(`
      SELECT DISTINCT source_version_id
      FROM knowledge_sources
      WHERE source_kind = 'email'
        AND json_extract(locator_json, '$.api_mid') IN (${apiMids.map(() => "?").join(",")})
      LIMIT 50
    `).all(...apiMids);
    const sourceSet = new Set(sourceRows.map((s) => s.source_version_id));
    if (sourceSet.size > 0) {
      const sourceIds = [...sourceSet];
      const likeClauses = sourceIds.map(() => "r.citations_json LIKE ? ESCAPE '\\'").join(" OR ");
      const likeParams = sourceIds.map((id) => `%${escapeLikePattern(id)}%`);
      const citedEntries = db.prepare(`
        SELECT e.entry_id, e.scope_id, e.kind, e.status, e.sensitivity, e.merged_into_id, e.valid_until,
               r.title, r.claim, r.citations_json
        FROM knowledge_entries e
        JOIN knowledge_revisions r ON r.entry_id = e.entry_id AND r.revision_id = e.current_revision_id
        WHERE e.status IN ('active', 'merged') AND (${likeClauses})
        ORDER BY e.updated_at DESC
        LIMIT 50
      `).all(...likeParams);
      for (const row of citedEntries) {
        if (candidates.size >= MAX_RELATED_KNOWLEDGE) break;
        try {
          const citations = JSON.parse(row.citations_json || "[]");
          const matched = Array.isArray(citations) && citations.some((c) => sourceSet.has(c?.source_version_id));
          if (matched) addCandidate(row, "cited_email");
        } catch {
          // Ignore malformed citations_json
        }
      }
    }
  }

  return Array.from(candidates.values()).slice(0, MAX_RELATED_KNOWLEDGE);
}

function buildNextCommands({ anchor, normalized, emailsTruncated, focus, threadEmails, attachments }) {
  const nextCommands = [];
  if (emailsTruncated) {
    if (anchor.kind === "topic") {
      if (anchor.context_id && normalized.maxEmails < HARD_BUNDLE_MAX_EMAILS) {
        nextCommands.push(
          `zy-mail context bundle --topic ${anchor.context_id} --max-emails ${Math.min(HARD_BUNDLE_MAX_EMAILS, normalized.maxEmails * 2)} --agent-json`,
        );
      } else {
        nextCommands.push("zy-mail query search --agent-json");
      }
    } else if (focus) {
      nextCommands.push(`zy-mail query thread ${focus.id} --agent-json`);
    }
  }
  const bodiesTruncated = threadEmails.filter((e) => e.body_truncated).length;
  if (bodiesTruncated > 0 && focus?.body_truncated) {
    nextCommands.push(`zy-mail query show ${focus.id} --full --agent-json`);
  }
  const parsedAtt = attachments.find((att) => att.text_state === "parsed" && att.read_command);
  if (parsedAtt) {
    nextCommands.push(parsedAtt.read_command);
  }
  const localParseAtt = attachments.find((att) => att.readable && att.requires_local_parse && att.read_command);
  if (localParseAtt) {
    nextCommands.push(localParseAtt.read_command);
  }
  return [...new Set(nextCommands)].slice(0, 4);
}

function trimEmailBodyInPlace(email, targetChars) {
  if (email.body_chars <= targetChars) return false;
  email.body = sliceCodePoints(email.body, targetChars);
  email.body_chars = targetChars;
  email.body_truncated = true;
  email.read_full_command = `zy-mail query show ${email.id} --full --agent-json`;
  return true;
}

function applyByteBudget(bundle, { maxBytes, focusEmailId, anchor, normalized, emailsTotal }) {
  const degradations = [];
  const syncSummary = () => {
    const focusEntry = focusEmailId !== null
      ? bundle.thread_emails.find((e) => e.id === focusEmailId) || null
      : null;
    if (focusEntry) {
      bundle.focus = toFocusPointer(focusEntry);
    }
    const bodiesTruncated = bundle.thread_emails.filter((e) => e.body_truncated).length;
    const emailsTruncated = bundle.budget_summary.emails_truncated || emailsTotal > bundle.thread_emails.length;
    bundle.budget_summary.emails_returned = bundle.thread_emails.length;
    bundle.budget_summary.emails_truncated = emailsTruncated;
    bundle.budget_summary.bodies_truncated = bodiesTruncated;
    bundle.budget_summary.bytes_truncated = degradations.length > 0;
    bundle.budget_summary.degradations = [...degradations];
    bundle.budget_summary.next_commands = buildNextCommands({
      anchor,
      normalized,
      emailsTruncated,
      focus: bundle.focus,
      threadEmails: bundle.thread_emails,
      attachments: bundle.attachments,
    });
    bundle.budget_summary.actual_bytes = 0;
    for (let i = 0; i < 4; i += 1) {
      const measured = utf8Bytes(bundle);
      if (measured === bundle.budget_summary.actual_bytes) break;
      bundle.budget_summary.actual_bytes = measured;
    }
    return bundle.budget_summary.actual_bytes;
  };

  let size = syncSummary();
  if (size <= maxBytes) return;

  // Stage 1: Progressively shrink non-focus (historical) email bodies.
  const historyTargets = [800, 400, 160, 0];
  for (const target of historyTargets) {
    if (size <= maxBytes) break;
    let changed = false;
    for (const email of bundle.thread_emails) {
      if (email.id === focusEmailId) continue;
      if (trimEmailBodyInPlace(email, target)) changed = true;
    }
    if (changed) {
      if (!degradations.includes("trimmed_history_bodies")) degradations.push("trimmed_history_bodies");
      size = syncSummary();
    }
  }
  if (size <= maxBytes) return;

  // Stage 2: Fold secondary metadata (attachments, knowledge, participant lists).
  if (bundle.attachments.length > 0) {
    let changed = false;
    bundle.attachments = bundle.attachments.map((att) => {
      if (att.content_summary !== undefined || att.local_path !== undefined || att.file_sha256 !== undefined) {
        changed = true;
      }
      const { content_summary: _cs, local_path: _lp, file_sha256: _sha, ...compact } = att;
      return compact;
    });
    if (changed) {
      degradations.push("folded_attachment_metadata");
      size = syncSummary();
    }
  }
  if (size <= maxBytes) return;

  if (bundle.related_knowledge.length > 0) {
    bundle.related_knowledge = bundle.related_knowledge.map((item) => {
      const { read_request: _rr, ...compact } = item;
      return {
        ...compact,
        claim: countCodePoints(compact.claim || "") > 120 ? sliceCodePoints(compact.claim, 120) : compact.claim,
      };
    });
    degradations.push("folded_knowledge");
    size = syncSummary();
  }
  if (size <= maxBytes) return;

  const p = bundle.preprocessed?.participants;
  if (p && (p.senders.length > 5 || p.to.length > 5 || p.cc.length > 5)) {
    p.senders = p.senders.slice(0, 5);
    p.to = p.to.slice(0, 5);
    p.cc = p.cc.slice(0, 5);
    p.focus_to = p.focus_to.slice(0, 5);
    p.focus_cc = p.focus_cc.slice(0, 5);
    degradations.push("folded_participants");
    size = syncSummary();
  }
  if (size <= maxBytes) return;

  // Stage 3: Drop oldest non-focus emails from thread_emails and prune their orphaned metadata.
  while (size > maxBytes && bundle.thread_emails.length > 1) {
    const dropIdx = bundle.thread_emails.findIndex((e) => e.id !== focusEmailId);
    if (dropIdx === -1) break;
    const [dropped] = bundle.thread_emails.splice(dropIdx, 1);
    if (!degradations.includes("dropped_history_emails")) degradations.push("dropped_history_emails");
    const prevActLen = bundle.action_items.length;
    const prevAttLen = bundle.attachments.length;
    const prevSigLen = bundle.preprocessed?.deadline_signals?.length || 0;
    bundle.action_items = bundle.action_items.filter((a) => a.email_id !== dropped.id);
    bundle.attachments = bundle.attachments.filter((a) => a.email_id !== dropped.id);
    if (bundle.preprocessed?.deadline_signals) {
      bundle.preprocessed.deadline_signals = bundle.preprocessed.deadline_signals.filter((s) => s.email_id !== dropped.id);
    }
    const nextSigLen = bundle.preprocessed?.deadline_signals?.length || 0;
    if ((bundle.action_items.length < prevActLen || bundle.attachments.length < prevAttLen || nextSigLen < prevSigLen)
      && !degradations.includes("pruned_dropped_email_metadata")) {
      degradations.push("pruned_dropped_email_metadata");
    }
    size = syncSummary();
  }
  if (size <= maxBytes) return;

  // Stage 4: Binary-search shrink focus email body to fit within maxBytes.
  const focusEntry = focusEmailId !== null
    ? bundle.thread_emails.find((e) => e.id === focusEmailId)
    : bundle.thread_emails[0];
  if (focusEntry && focusEntry.body_chars > 0) {
    const originalBody = focusEntry.body;
    let lo = 0;
    let hi = focusEntry.body_chars;
    let best = 0;
    if (!degradations.includes("trimmed_focus_body")) degradations.push("trimmed_focus_body");
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      focusEntry.body = sliceCodePoints(originalBody, mid);
      focusEntry.body_chars = mid;
      focusEntry.body_truncated = true;
      focusEntry.read_full_command = `zy-mail query show ${focusEntry.id} --full --agent-json`;
      size = syncSummary();
      if (size <= maxBytes) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    focusEntry.body = sliceCodePoints(originalBody, best);
    focusEntry.body_chars = best;
    focusEntry.body_truncated = true;
    focusEntry.read_full_command = `zy-mail query show ${focusEntry.id} --full --agent-json`;
    size = syncSummary();
  }
  if (size <= maxBytes) return;

  // Stage 5: Trim remaining secondary lists when tight budgets cannot fit all metadata.
  while (size > maxBytes && bundle.related_knowledge.length > 0) {
    bundle.related_knowledge.pop();
    if (!degradations.includes("trimmed_knowledge")) degradations.push("trimmed_knowledge");
    size = syncSummary();
  }
  if (size <= maxBytes) return;

  while (size > maxBytes && bundle.attachments.length > 0) {
    const unreadableIdx = bundle.attachments.findIndex((a) => !a.readable);
    if (unreadableIdx >= 0) {
      bundle.attachments.splice(unreadableIdx, 1);
    } else {
      bundle.attachments.pop();
    }
    if (!degradations.includes("trimmed_attachments")) degradations.push("trimmed_attachments");
    size = syncSummary();
  }
  if (size <= maxBytes) return;

  while (size > maxBytes && bundle.action_items.length > 0) {
    const nonPendingIdx = bundle.action_items.findIndex((a) => a.status !== "pending");
    if (nonPendingIdx >= 0) {
      bundle.action_items.splice(nonPendingIdx, 1);
    } else {
      bundle.action_items.pop();
    }
    if (!degradations.includes("trimmed_action_items")) degradations.push("trimmed_action_items");
    size = syncSummary();
  }
  if (size <= maxBytes) return;

  if (bundle.preprocessed?.deadline_signals?.length > 0) {
    bundle.preprocessed.deadline_signals = [];
    degradations.push("trimmed_deadline_signals");
    size = syncSummary();
  }
  if (size > maxBytes) {
    bundle.budget_summary.budget_exceeded = true;
    syncSummary();
  }
}

/**
 * Assemble a bounded context bundle for an email, thread, or topic from local SQLite.
 */
export function readContextBundle(db, options = {}) {
  if (!db || typeof db.prepare !== "function") {
    throw new TypeError("readContextBundle requires a SQLite database handle");
  }
  const normalized = normalizeOptions(options);
  const { anchor, focusRow, rows, totalEmails, threadResolution, contextRecord, contextKnowledgeIds } = resolveAnchor(db, normalized);
  const windowed = windowEmailRows(rows, { focusEmailId: normalized.emailId, maxEmails: normalized.maxEmails });
  const emailsTotal = Math.max(totalEmails ?? 0, windowed.total);
  const stripForwarded = windowed.kept.length > 1;
  const threadEmails = windowed.kept.map((row) => formatBundleEmail(row, normalized.maxChars, { stripForwarded }));
  const emailsTruncated = windowed.truncated || emailsTotal > threadEmails.length;

  const focusEmailId = focusRow ? focusRow.id : null;
  let focusEntry = focusEmailId !== null ? threadEmails.find((e) => e.id === focusEmailId) : null;
  if (focusRow && !focusEntry) {
    focusEntry = formatBundleEmail(focusRow, normalized.maxChars, { stripForwarded });
    threadEmails.push(focusEntry);
  }
  const focus = toFocusPointer(focusEntry);

  const emailIds = threadEmails.map((r) => r.id);
  const actionItems = emailIds.length > 0 && tableExists(db, "action_items")
    ? db.prepare(`
        SELECT id, email_id, description, deadline, priority, status, situation_id, version
        FROM action_items
        WHERE email_id IN (${emailIds.map(() => "?").join(",")})
        ORDER BY CASE WHEN priority = 'high' THEN 0 ELSE 1 END, COALESCE(deadline, '9999-99-99') ASC, id ASC
      `).all(...emailIds)
    : [];

  const attachments = normalized.includeAttachments && emailIds.length > 0 && tableExists(db, "attachments")
    ? db.prepare(`
        SELECT id AS attachment_id, email_id, remote_id, filename, mime_type, size,
               parsed_path, category, content_summary, object_hash
        FROM attachments
        WHERE email_id IN (${emailIds.map(() => "?").join(",")})
        ORDER BY email_id ASC, id ASC
      `).all(...emailIds).map((row) => {
        const projected = contextBundleDeps.projectAttachmentRow(row, {
          root: normalized.attachmentRoot,
          includeQueryFields: true,
        });
        return enrichBundleAttachment(projected);
      })
    : [];

  const relatedKnowledge = normalized.includeKnowledge
    ? readRelatedKnowledge(db, { rows: windowed.kept, contextKnowledgeIds })
    : [];

  const preprocessed = buildPreprocessedSummary({
    threadEmails,
    focusEmailId,
    actionItems,
    attachments,
    threadResolution,
  });

  const bodiesTruncated = threadEmails.filter((e) => e.body_truncated).length;
  const nextCommands = buildNextCommands({
    anchor,
    normalized,
    emailsTruncated,
    focus,
    threadEmails,
    attachments,
  });

  const bundle = {
    schema_version: BUNDLE_SCHEMA_VERSION,
    anchor,
    ...(contextRecord ? { topic: contextRecord } : {}),
    focus_email_id: focusEmailId,
    focus,
    preprocessed,
    thread_emails: threadEmails,
    action_items: actionItems,
    attachments,
    related_knowledge: relatedKnowledge,
    budget_summary: {
      max_emails: normalized.maxEmails,
      max_chars: normalized.maxChars,
      max_bytes: normalized.maxBytes,
      actual_bytes: 0,
      bytes_truncated: false,
      degradations: [],
      emails_total: emailsTotal,
      emails_returned: threadEmails.length,
      emails_truncated: emailsTruncated,
      bodies_truncated: bodiesTruncated,
      include_attachments: normalized.includeAttachments,
      include_knowledge: normalized.includeKnowledge,
      next_commands: nextCommands,
    },
  };

  applyByteBudget(bundle, {
    maxBytes: normalized.maxBytes,
    focusEmailId,
    anchor,
    normalized,
    emailsTotal,
  });

  return bundle;
}
