/**
 * SQL fragments shared by every mail surface that has to agree on what a mail
 * *is*: the WebUI panel and the Agent CLI.
 *
 * These used to live inside the WebUI query module, which meant the CLI could
 * not express the same states without a second, subtly different copy. The
 * alias contract below is the whole interface: every fragment expects
 *
 *   e  — the emails row
 *   c  — the ranked classification row (see LEVEL_SUBQUERY)
 *   et — the email_triage row, LEFT JOINed on email_id
 *
 * Anything that does not provide those aliases must not use the fragments.
 */

import { LEVEL_SUBQUERY } from "./level-subquery.js";

const SQL_ALIAS_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertSqlAlias(alias, name) {
  if (typeof alias !== "string" || !SQL_ALIAS_RE.test(alias)) {
    throw new TypeError(`${name} must be a valid SQL identifier`);
  }
}

// ISS-024: dates and snooze bounds mix ISO "+08:00", legacy ".000Z" and space
// formats. SQLite time strings normalize to UTC, so compare in the epoch
// domain — never by string order.
export const NOW_EPOCH_SQL = "CAST(strftime('%s', 'now') AS INTEGER)";

export const LEVEL_RANK_SQL = "CASE c.level WHEN 'P0' THEN 3 WHEN 'P1' THEN 2 WHEN 'P2' THEN 1 ELSE 0 END";

/** Thread identity for a mail that may not have a canonical thread id. */
export const THREAD_KEY_SQL = "CASE WHEN e.thread_id IS NULL OR TRIM(e.thread_id)='' THEN 'email:' || e.id ELSE e.thread_id END";

/**
 * Parameterized effective triage expression supporting non-shadowing table
 * aliases (e.g. correlated spam exclusion subqueries).
 */
export function effectiveTriageSqlForAliases({
  emailAlias = "e",
  triageAlias = "et",
  classificationAlias = "c",
  nowEpoch = NOW_EPOCH_SQL,
} = {}) {
  assertSqlAlias(emailAlias, "emailAlias");
  assertSqlAlias(triageAlias, "triageAlias");
  assertSqlAlias(classificationAlias, "classificationAlias");
  return `
  CASE
    WHEN ${triageAlias}.state = 'snoozed' AND ${triageAlias}.snoozed_until IS NOT NULL AND CAST(strftime('%s', ${triageAlias}.snoozed_until) AS INTEGER) <= ${nowEpoch} THEN 'open'
    WHEN ${triageAlias}.state IS NOT NULL THEN ${triageAlias}.state
    WHEN ${classificationAlias}.intent = 'spam' THEN 'spam'
    WHEN ${emailAlias}.direction = 'inbound' AND ${classificationAlias}.level = 'P0' AND CAST(strftime('%s', ${emailAlias}.date) AS INTEGER) >= ${nowEpoch} - 604800 THEN 'open'
    ELSE NULL
  END
`;
}

/**
 * The state a mail is actually in, not merely the row someone wrote.
 *
 * A snooze expires back to `open` on its own, an untouched mail inherits spam
 * from its classification, and a recent P0 inbound mail counts as open because
 * nobody has had a chance to triage it yet. Every surface that reports or
 * filters by triage state must use this definition or the panel and the Agent
 * will disagree about the same mailbox.
 */
export function effectiveTriageSql(nowEpoch = NOW_EPOCH_SQL) {
  return effectiveTriageSqlForAliases({ nowEpoch });
}

export const EFFECTIVE_TRIAGE_SQL = effectiveTriageSql();

/**
 * Non-shadowing correlated predicate matching rows in `emailAlias` whose
 * effective triage state is NOT `'spam'`.
 *
 * Uses dedicated inner aliases (`e_spam`, `et_spam`, `c_spam`) so outer queries
 * using `FROM emails e` are never shadowed.
 */
export function nonSpamEmailSqlPredicate(emailAlias = "emails", nowEpoch = NOW_EPOCH_SQL) {
  assertSqlAlias(emailAlias, "emailAlias");
  if (emailAlias === "e_spam") {
    throw new TypeError("nonSpamEmailSqlPredicate emailAlias must not be 'e_spam'");
  }
  return `NOT EXISTS (
  SELECT 1
  FROM emails e_spam
  LEFT JOIN email_triage et_spam ON et_spam.email_id = e_spam.id
  LEFT JOIN ${LEVEL_SUBQUERY} c_spam ON c_spam.email_id = e_spam.id
  WHERE e_spam.id = ${emailAlias}.id
    AND (${effectiveTriageSqlForAliases({
      emailAlias: "e_spam",
      triageAlias: "et_spam",
      classificationAlias: "c_spam",
      nowEpoch,
    })}) = 'spam'
)`;
}

/**
 * Whether this inbound mail has been answered: an outbound message on the same
 * canonical thread, sent after it. A missing thread id cannot prove a reply
 * either way, so it never counts as replied.
 */
export const THREAD_REPLIED_SQL = `e.thread_id IS NOT NULL AND TRIM(e.thread_id) != '' AND EXISTS (
      SELECT 1 FROM emails reply
       WHERE reply.thread_id = e.thread_id
         AND reply.direction = 'outbound'
         AND (
           (strftime('%s', reply.date) IS NOT NULL AND strftime('%s', e.date) IS NOT NULL AND CAST(strftime('%s', reply.date) AS INTEGER) > CAST(strftime('%s', e.date) AS INTEGER))
           OR ((strftime('%s', reply.date) IS NULL OR strftime('%s', e.date) IS NULL) AND reply.date > e.date)
         )
    )`;

/** Reply state as a column; NULL for outbound mail, which cannot be awaiting a reply. */
export const REPLY_STATUS_SQL = `
  CASE
    WHEN e.direction <> 'inbound' THEN NULL
    WHEN ${THREAD_REPLIED_SQL} THEN 'replied'
    ELSE 'unreplied'
  END
`;

/**
 * The join every query needs before it can talk about triage state.
 *
 * A LEFT JOIN on a primary key is what lets the effective-state expression stay
 * a column reference rather than a correlated subquery repeated at each use.
 */
export const TRIAGE_JOIN_SQL = "LEFT JOIN email_triage et ON et.email_id = e.id";

function tableExists(db, tableName) {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(tableName));
  } catch {
    return false;
  }
}

function safeJsonParse(value, fallback) {
  if (typeof value !== "string" || !value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function escapeLike(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

function collectApiMidLookup(rawApiMid) {
  if (typeof rawApiMid !== "string") return null;
  const trimmed = rawApiMid.trim();
  if (!trimmed) return null;
  const exacts = new Set([trimmed]);
  let bare = trimmed;
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx !== -1) {
    const afterColon = trimmed.slice(colonIdx + 1).trim();
    if (afterColon) {
      bare = afterColon;
      exacts.add(afterColon);
    }
  }
  return {
    exacts: [...exacts],
    suffixPattern: `%:${escapeLike(bare)}`,
  };
}

function isThreadIdSpam(db, threadId, spamPredicate) {
  if (typeof threadId !== "string") return false;
  const normalized = threadId.trim();
  if (!normalized) return false;
  const hit = db.prepare(
    `SELECT 1 FROM emails e WHERE e.thread_id = ? AND NOT (${spamPredicate}) LIMIT 1`,
  ).get(normalized);
  return Boolean(hit);
}

function isEmailRowOrThreadSpam(db, emailRows, spamPredicate) {
  if (!Array.isArray(emailRows) || emailRows.length === 0) return false;
  const checkedThreads = new Set();
  for (const row of emailRows) {
    if (!row) continue;
    const id = Number(row.id);
    if (Number.isSafeInteger(id) && id >= 1) {
      const hit = db.prepare(
        `SELECT 1 FROM emails e WHERE e.id = ? AND NOT (${spamPredicate}) LIMIT 1`,
      ).get(id);
      if (hit) return true;
    }
    if (typeof row.thread_id === "string") {
      const tid = row.thread_id.trim();
      if (tid && !checkedThreads.has(tid)) {
        checkedThreads.add(tid);
        if (isThreadIdSpam(db, tid, spamPredicate)) return true;
      }
    }
  }
  return false;
}

/**
 * Checks whether any email matching `api_mid` (exact, bare suffix, or `<fid>:<bare>`)
 * is classified as spam, or belongs to a thread containing a spam email.
 */
export function isApiMidOrThreadSpam(db, apiMid, nowEpoch = NOW_EPOCH_SQL) {
  if (!db || typeof db.prepare !== "function" || !tableExists(db, "emails")) return false;
  const apiLookup = collectApiMidLookup(apiMid);
  if (!apiLookup) return false;
  const spamPredicate = nonSpamEmailSqlPredicate("e", nowEpoch);
  const placeholders = apiLookup.exacts.map(() => "?").join(",");
  const rows = db.prepare(`
    SELECT e.id, e.thread_id
    FROM emails e
    WHERE e.api_mid IN (${placeholders})
       OR e.api_mid LIKE ? ESCAPE '\\'
  `).all(...apiLookup.exacts, apiLookup.suffixPattern);
  return isEmailRowOrThreadSpam(db, rows, spamPredicate);
}

/**
 * Checks whether a `knowledge_sources` row (including `derived` chains and
 * `email` / `attachment` locators) references any spam email or spam thread.
 */
export function isKnowledgeSourceSpam(db, sourceRow, visited = new Set()) {
  if (!db || typeof db.prepare !== "function" || !sourceRow || typeof sourceRow !== "object") {
    return false;
  }
  let row = sourceRow;
  const sourceVersionId = typeof row.source_version_id === "string" && row.source_version_id.trim()
    ? row.source_version_id.trim()
    : null;
  if (sourceVersionId) {
    if (visited.has(sourceVersionId)) return false;
    visited.add(sourceVersionId);
  }
  if (!tableExists(db, "emails")) return false;

  const missingCoreColumns = !Object.hasOwn(row, "source_kind")
    || (row.source_kind === "derived" && !Object.hasOwn(row, "parent_source_version_id"))
    || ((row.source_kind === "email" || row.source_kind === "attachment")
      && !Object.hasOwn(row, "locator_json") && !Object.hasOwn(row, "locator"));
  if (missingCoreColumns && sourceVersionId && tableExists(db, "knowledge_sources")) {
    row = db.prepare(
      "SELECT source_version_id, source_kind, parent_source_version_id, locator_json FROM knowledge_sources WHERE source_version_id = ?",
    ).get(sourceVersionId);
    if (!row) return false;
  }

  if (row.source_kind === "derived") {
    const parentId = typeof row.parent_source_version_id === "string" && row.parent_source_version_id.trim()
      ? row.parent_source_version_id.trim()
      : null;
    if (!parentId || !tableExists(db, "knowledge_sources")) return false;
    const parentRow = db.prepare(
      "SELECT source_version_id, source_kind, parent_source_version_id, locator_json FROM knowledge_sources WHERE source_version_id = ?",
    ).get(parentId);
    if (!parentRow) return false;
    return isKnowledgeSourceSpam(db, parentRow, visited);
  }

  if (row.source_kind !== "email" && row.source_kind !== "attachment") return false;

  const locator = typeof row.locator_json === "string"
    ? safeJsonParse(row.locator_json, null)
    : (row.locator && typeof row.locator === "object" ? row.locator : null);
  if (!locator || typeof locator !== "object") return false;

  const spamPredicate = nonSpamEmailSqlPredicate("e");

  if (typeof locator.api_mid === "string" && locator.api_mid.trim()) {
    if (isApiMidOrThreadSpam(db, locator.api_mid)) return true;
  }
  if (locator.email_id !== undefined && locator.email_id !== null) {
    const emailId = Number(locator.email_id);
    if (Number.isSafeInteger(emailId) && emailId >= 1) {
      const rows = db.prepare("SELECT e.id, e.thread_id FROM emails e WHERE e.id = ?").all(emailId);
      if (isEmailRowOrThreadSpam(db, rows, spamPredicate)) return true;
    }
  }
  if (typeof locator.thread_id === "string" && locator.thread_id.trim()) {
    if (isThreadIdSpam(db, locator.thread_id, spamPredicate)) return true;
  }
  if (typeof locator.message_id === "string" && locator.message_id.trim()) {
    const rows = db.prepare("SELECT e.id, e.thread_id FROM emails e WHERE e.message_id = ?").all(locator.message_id.trim());
    if (isEmailRowOrThreadSpam(db, rows, spamPredicate)) return true;
  }
  if (locator.attachment_id !== undefined && locator.attachment_id !== null && tableExists(db, "attachments")) {
    const attachmentId = Number(locator.attachment_id);
    if (Number.isSafeInteger(attachmentId) && attachmentId >= 1) {
      const rows = db.prepare(
        "SELECT e.id, e.thread_id FROM attachments a JOIN emails e ON e.id = a.email_id WHERE a.id = ?",
      ).all(attachmentId);
      if (isEmailRowOrThreadSpam(db, rows, spamPredicate)) return true;
    }
  }
  if (typeof locator.remote_id === "string" && locator.remote_id.trim() && tableExists(db, "attachments")) {
    const remoteId = locator.remote_id.trim();
    const apiLookup = collectApiMidLookup(locator.api_mid);
    const emailIdRaw = locator.email_id !== undefined && locator.email_id !== null ? Number(locator.email_id) : NaN;
    const hasEmailId = Number.isSafeInteger(emailIdRaw) && emailIdRaw >= 1;
    const messageId = typeof locator.message_id === "string" && locator.message_id.trim()
      ? locator.message_id.trim()
      : null;
    let rows = null;
    if (apiLookup) {
      const placeholders = apiLookup.exacts.map(() => "?").join(",");
      rows = db.prepare(`
        SELECT e.id, e.thread_id
        FROM attachments a
        JOIN emails e ON e.id = a.email_id
        WHERE a.remote_id = ?
          AND (e.api_mid IN (${placeholders}) OR e.api_mid LIKE ? ESCAPE '\\')
      `).all(remoteId, ...apiLookup.exacts, apiLookup.suffixPattern);
    } else if (hasEmailId) {
      rows = db.prepare(`
        SELECT e.id, e.thread_id
        FROM attachments a
        JOIN emails e ON e.id = a.email_id
        WHERE a.remote_id = ?
          AND e.id = ?
      `).all(remoteId, emailIdRaw);
    } else if (messageId) {
      rows = db.prepare(`
        SELECT e.id, e.thread_id
        FROM attachments a
        JOIN emails e ON e.id = a.email_id
        WHERE a.remote_id = ?
          AND e.message_id = ?
      `).all(remoteId, messageId);
    }
    if (rows && isEmailRowOrThreadSpam(db, rows, spamPredicate)) return true;
  }

  return false;
}

/**
 * Checks whether a knowledge entry or revision cites any spam source via
 * `citations_json` -> `knowledge_sources`.
 */
export function isKnowledgeEntrySpam(db, entryOrRevision, { includeAllRevisions = false } = {}) {
  if (!db || typeof db.prepare !== "function" || !entryOrRevision || typeof entryOrRevision !== "object") {
    return false;
  }
  if (!tableExists(db, "knowledge_sources") || !tableExists(db, "emails")) return false;

  const citationStrings = [];
  if (includeAllRevisions && typeof entryOrRevision.entry_id === "string" && entryOrRevision.entry_id.trim() && tableExists(db, "knowledge_revisions")) {
    const rows = db.prepare(
      "SELECT citations_json FROM knowledge_revisions WHERE entry_id = ?",
    ).all(entryOrRevision.entry_id.trim());
    for (const row of rows) {
      if (typeof row?.citations_json === "string") citationStrings.push(row.citations_json);
    }
  } else if (typeof entryOrRevision.citations_json === "string") {
    citationStrings.push(entryOrRevision.citations_json);
  } else if (typeof entryOrRevision.entry_id === "string" && entryOrRevision.entry_id.trim() && tableExists(db, "knowledge_revisions")) {
    const entryId = entryOrRevision.entry_id.trim();
    const revId = entryOrRevision.current_revision_id ?? entryOrRevision.revision_id ?? null;
    if (typeof revId === "string" && revId.trim()) {
      const row = db.prepare(
        "SELECT citations_json FROM knowledge_revisions WHERE entry_id = ? AND revision_id = ?",
      ).get(entryId, revId.trim());
      if (typeof row?.citations_json === "string") citationStrings.push(row.citations_json);
    } else if (tableExists(db, "knowledge_entries")) {
      const row = db.prepare(`
        SELECT r.citations_json
        FROM knowledge_entries e
        JOIN knowledge_revisions r
          ON r.entry_id = e.entry_id AND r.revision_id = e.current_revision_id
        WHERE e.entry_id = ?
      `).get(entryId);
      if (typeof row?.citations_json === "string") citationStrings.push(row.citations_json);
    }
  }

  if (Array.isArray(entryOrRevision.revisions)) {
    for (const rev of entryOrRevision.revisions) {
      if (typeof rev?.citations_json === "string") citationStrings.push(rev.citations_json);
    }
  }

  const sourceIds = new Set();
  for (const raw of citationStrings) {
    const parsed = safeJsonParse(raw, null);
    if (!Array.isArray(parsed)) continue;
    for (const cit of parsed) {
      if (typeof cit?.source_version_id === "string" && cit.source_version_id.trim()) {
        sourceIds.add(cit.source_version_id.trim());
      }
    }
  }

  if (sourceIds.size === 0) return false;
  const ids = [...sourceIds];
  const chunkSize = 400;
  for (let start = 0; start < ids.length; start += chunkSize) {
    const chunk = ids.slice(start, start + chunkSize);
    const placeholders = chunk.map(() => "?").join(",");
    const sourceRows = db.prepare(
      `SELECT source_version_id, source_kind, parent_source_version_id, locator_json
       FROM knowledge_sources
       WHERE source_version_id IN (${placeholders})`,
    ).all(...chunk);
    for (const sourceRow of sourceRows) {
      if (isKnowledgeSourceSpam(db, sourceRow)) return true;
    }
  }
  return false;
}
