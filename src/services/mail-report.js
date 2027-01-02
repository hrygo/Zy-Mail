import { LEVEL_SUBQUERY } from "../db/index.js";
import { isAgentHandoffCaller } from "../domain/agent-handoff/cli-command-policy.js";
import { assertEmailNotSpam, nonSpamEmailSqlPredicate } from "./agent-spam-guard.js";
import {
  ACTION_ITEM_ORDER_SQL, ACTION_ITEM_SORT, actionItemKeysetParams, actionItemKeysetWhere, readActionItemSortTuple,
} from "./action-item-order.js";
import { CursorError, decodeRowCursor, encodeRowCursor, filtersFingerprint } from "./mail-search-cursor.js";

/**
 * Read-only reporting over the local mail database.
 *
 * These four reports were raw SQL inside the `query` CLI script, which meant
 * the only way to answer "how many unread P0s are there" from another entry
 * was to run a shell command. That is the arrangement item 12 forbids: a
 * business rule living in an adapter, so the two entries can only be kept in
 * step by editing both.
 *
 * The SQL is moved, not rewritten. Each function takes the predicates the
 * caller already built rather than parsing arguments, so filtering stays with
 * the entry that owns the argument contract and this module owns only the
 * questions. Nothing here writes, and nothing here reaches the network.
 */

function requireDb(db) {
  if (!db || typeof db.prepare !== "function") {
    throw new TypeError("A database handle is required");
  }
  return db;
}

/** Mailbox totals, broken down the way the overview has always shown them. */
export function mailStats({ db } = {}) {
  requireDb(db);
  const handoffCaller = isAgentHandoffCaller();
  const nonSpamWhere = handoffCaller ? `WHERE ${nonSpamEmailSqlPredicate("e")}` : "";
  const nonSpamAnd = handoffCaller ? `AND ${nonSpamEmailSqlPredicate("e")}` : "";

  const total = db.prepare(`SELECT COUNT(*) as cnt FROM emails e ${nonSpamWhere}`).get().cnt;
  const dateRange = db.prepare(`SELECT MIN(e.date) as mn, MAX(e.date) as mx FROM emails e ${nonSpamWhere}`).get();
  const bySource = db.prepare(`SELECT e.source, COUNT(*) as cnt FROM emails e ${nonSpamWhere} GROUP BY e.source`).all();
  const byDirection = db.prepare(`SELECT e.direction, COUNT(*) as cnt FROM emails e ${nonSpamWhere} GROUP BY e.direction`).all();
  const byLevel = db.prepare(`
    SELECT COALESCE(c.level, 'unclassified') as level, COUNT(*) as cnt
    FROM emails e LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    ${nonSpamWhere}
    GROUP BY level ORDER BY cnt DESC
  `).all();
  const byMonth = db.prepare(`SELECT substr(e.date,1,7) as month, COUNT(*) as cnt FROM emails e ${nonSpamWhere} GROUP BY month ORDER BY month`).all();
  const actions = handoffCaller
    ? db.prepare(`
        SELECT ai.status, COUNT(*) as cnt,
               SUM(CASE WHEN ai.deadline < date('now') THEN 1 ELSE 0 END) as overdue
        FROM action_items ai
        JOIN emails e ON e.id = ai.email_id
        WHERE ${nonSpamEmailSqlPredicate("e")}
        GROUP BY ai.status
      `).all()
    : db.prepare(`
        SELECT status, COUNT(*) as cnt,
               SUM(CASE WHEN deadline < date('now') THEN 1 ELSE 0 END) as overdue
        FROM action_items GROUP BY status
      `).all();
  const unarchived = db.prepare(`SELECT COUNT(*) as cnt FROM emails e WHERE e.archived_at IS NULL ${nonSpamAnd}`).get().cnt;
  const threadCount = db.prepare(`SELECT COUNT(DISTINCT e.thread_id) as cnt FROM emails e WHERE e.thread_id IS NOT NULL ${nonSpamAnd}`).get().cnt;
  const attachmentCount = handoffCaller
    ? db.prepare(`SELECT COUNT(*) as cnt FROM attachments a JOIN emails e ON e.id = a.email_id WHERE ${nonSpamEmailSqlPredicate("e")}`).get().cnt
    : db.prepare("SELECT COUNT(*) as cnt FROM attachments").get().cnt;
  // Read state per direction. This is the one-glance answer to "is there
  // anything unread at all": without it the only way to tell an empty unread
  // set from a filter that silently matched nothing was a full search walk.
  const byReadState = db.prepare(`
    SELECT e.direction,
           SUM(CASE WHEN COALESCE(e.is_read, 0) = 0 THEN 1 ELSE 0 END) as unread,
           SUM(CASE WHEN COALESCE(e.is_read, 0) = 1 THEN 1 ELSE 0 END) as read
    FROM emails e ${nonSpamWhere} GROUP BY e.direction
  `).all();

  return {
    total,
    dateRange,
    unarchived,
    threadCount,
    attachmentCount,
    byReadState,
    bySource,
    byDirection,
    byLevel,
    byMonth,
    actions,
  };
}

/**
 * Action items joined to their parent mail.
 *
 * `where` is a predicate the caller built; it is interpolated rather than
 * bound because it is assembled from a fixed set of fragments, never from
 * caller text. The values it pairs with arrive as `params`.
 */
export function actionItems({
  db, where = "", params = [], status = "pending", priority, limit = 50, repliedOnly = false, cursor = null,
} = {}) {
  requireDb(db);
  const repliedClause = repliedOnly === true
    ? `AND EXISTS (SELECT 1 FROM email_triage et WHERE et.email_id = ai.email_id AND et.state = 'handled')
       AND EXISTS (
         SELECT 1 FROM emails src
         JOIN emails sent ON sent.thread_id = src.thread_id
           AND sent.direction = 'outbound'
           AND sent.thread_id IS NOT NULL
         WHERE src.id = ai.email_id AND src.direction = 'inbound'
       )`
    : "";
  const spamClause = isAgentHandoffCaller() ? `AND ${nonSpamEmailSqlPredicate("e")}` : "";
  const filter = `
    FROM action_items ai
    JOIN emails e ON ai.email_id = e.id
    LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    LEFT JOIN email_triage et ON et.email_id = e.id
    WHERE 1=1
      ${status === "all" ? "" : "AND ai.status = ?"}
      ${priority ? "AND ai.priority = ?" : ""}
      ${where ? "AND " + where.replace("WHERE ", "") : ""} ${repliedClause} ${spamClause}`;
  const filterParams = [
    ...(status === "all" ? [] : [status]),
    ...(priority ? [priority] : []),
    ...params,
  ];

  // `count` used to be the page length and nothing else, so 256 done items
  // arrived as "count: 30" with no sign that 226 were missing. The total is a
  // separate question from the page, so it is asked separately.
  const { total } = db.prepare(`SELECT COUNT(*) AS total ${filter}`).get(...filterParams);
  const fingerprint = filtersFingerprint({ status, repliedOnly, where, params, ...(priority ? { priority } : {}) });

  let keyset = "";
  let keysetParams = [];
  if (cursor) {
    const { id } = decodeRowCursor(cursor, { fingerprint });
    const tuple = readActionItemSortTuple(db, id);
    if (!tuple) {
      throw new CursorError("CURSOR_STALE", "cursor points at an action item that no longer exists; restart the query without --cursor", { action_id: id });
    }
    keyset = `AND ${actionItemKeysetWhere()}`;
    keysetParams = actionItemKeysetParams(tuple);
  }

  // One extra row answers "is there another page" without a second count query
  // that could disagree with the page it describes.
  const rows = db.prepare(`
    SELECT ai.id as action_id, ai.description, ai.outcome, ai.deadline, ai.status, ai.priority,
           e.id as email_id, e.subject, e.from_addr, e.from_name, e.date,
           c.level
    ${filter} ${keyset}
    ORDER BY ${ACTION_ITEM_ORDER_SQL}
    LIMIT ?
  `).all(...filterParams, ...keysetParams, limit + 1);

  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const result = { status_filter: status, count: items.length, total, has_more: hasMore, sort: ACTION_ITEM_SORT, items };
  if (hasMore) result.next_cursor = encodeRowCursor({ fingerprint, id: items[items.length - 1].action_id });
  return result;
}

/** Per-sender volume with a P0/P1/P2 breakdown and the last date seen. */
export function senderSummary({ db, where = "", params = [], limit = 50 } = {}) {
  requireDb(db);
  const spamWhere = isAgentHandoffCaller()
    ? (where ? `${where} AND ${nonSpamEmailSqlPredicate("e")}` : `WHERE ${nonSpamEmailSqlPredicate("e")}`)
    : where;
  const rows = db.prepare(`
    SELECT e.from_addr, e.from_name,
           COUNT(*) as total,
           SUM(CASE WHEN c.level = 'P0' THEN 1 ELSE 0 END) as p0,
           SUM(CASE WHEN c.level = 'P1' THEN 1 ELSE 0 END) as p1,
           SUM(CASE WHEN c.level = 'P2' THEN 1 ELSE 0 END) as p2,
           MAX(e.date) as last_seen
    FROM emails e LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    LEFT JOIN email_triage et ON et.email_id = e.id
    ${spamWhere}
    GROUP BY e.from_addr
    ORDER BY total DESC
    LIMIT ?
  `).all(...params, limit + 1);
  // Same rule as every other limited list: say when the page was cut. A top-N
  // sender list that stops at N without saying so reads as "these are all the
  // senders", which is a different claim.
  const hasMore = rows.length > limit;
  const visible = hasMore ? rows.slice(0, limit) : rows;
  return { count: visible.length, has_more: hasMore, senders: visible };
}

const SUBJECT_NOISE = /[【】[\]()（）Re:回复Fw:转发]/gu;

/**
 * Everything else that touches one message: its thread, its sender, mails
 * whose subject overlaps, and pending actions on anything from that sender.
 *
 * The keyword pass takes significant words from the subject only. It is a
 * recall helper, so it is capped and deduplicated against the message itself
 * rather than being allowed to grow with the mailbox.
 */
export function relatedMail({ db, id } = {}) {
  requireDb(db);
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new TypeError("A mail id is required");
  }
  const email = db.prepare("SELECT * FROM emails WHERE id = ?").get(id);
  if (!email) return null;
  const handoffCaller = isAgentHandoffCaller();
  if (handoffCaller) {
    assertEmailNotSpam(db, id);
  }
  const nonSpamE = handoffCaller ? `AND ${nonSpamEmailSqlPredicate("e")}` : "";
  const nonSpamE2 = handoffCaller ? `AND ${nonSpamEmailSqlPredicate("e2")}` : "";

  const results = { email_id: id, subject: email.subject };

  if (email.thread_id) {
    results.thread = db.prepare(`
      SELECT e.id, e.subject, e.from_addr, e.from_name, e.date, c.level
      FROM emails e LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
      WHERE e.thread_id = ? AND e.id != ? ${nonSpamE}
      ORDER BY e.date ASC
    `).all(email.thread_id, id);
  }

  results.sameSender = db.prepare(`
    SELECT e.id, e.subject, e.date, c.level
    FROM emails e LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    WHERE e.from_addr = ? AND e.id != ? ${nonSpamE}
    ORDER BY e.date DESC LIMIT 10
  `).all(email.from_addr, id);

  const words = (email.subject || "").replace(SUBJECT_NOISE, " ").split(/\s+/).filter((w) => w.length >= 2);
  const keywordResults = [];
  for (const word of words.slice(0, 3)) {
    const rows = db.prepare(`
      SELECT e.id, e.subject, e.from_addr, e.date, c.level
      FROM emails e LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
      WHERE e.id != ? AND e.subject LIKE ? ${nonSpamE}
      ORDER BY e.date DESC LIMIT 5
    `).all(id, `%${word}%`);
    keywordResults.push(...rows);
  }
  const seen = new Set([id]);
  results.keywordOverlap = keywordResults.filter((row) => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });

  results.sharedActions = db.prepare(`
    SELECT ai.description, ai.deadline, ai.priority,
           e2.id as email_id, e2.subject
    FROM action_items ai
    JOIN emails e2 ON ai.email_id = e2.id
    WHERE ai.email_id != ? AND ai.status = 'pending' ${nonSpamE2}
    AND (e2.from_addr = ? OR e2.subject LIKE ?)
    ORDER BY ai.deadline ASC LIMIT 10
  `).all(id, email.from_addr, `%${words[0] || ""}%`);

  return results;
}
