/**
 * Today Focus SQLite read model (read-only queries).
 * Ownership: infrastructure/sqlite owns the SQL; the feed rules and ordering
 * live in src/domain/mail/today-focus.js.
 */
import { createHash } from "node:crypto";
import { LEVEL_SUBQUERY } from "./level-subquery.js";
import { THREAD_REPLIED_SQL } from "./mail-query-sql.js";
import {
  addCstDays, buildFocusFeed, getCstDate, isValidDateStr, isValidTimestamp, maxInboundId,
} from "../../domain/mail/today-focus.js";

/**
 * Database adapter for Today Focus read model.
 * Pure read-only query.
 */
export function getTodayFocus(db, options = {}) {
  const asOf = options.asOf || new Date().toISOString();
  const timezone = options.timezone || "Asia/Shanghai";
  const section = options.section || "today";
  const pageSize = Math.max(1, Math.min(50, Number(options.page_size || 20)));
  const offset = Math.max(0, Number(options.offset || 0));

  // 1. Fetch pending actions (excluding actions belonging to spam-triaged emails)
  const actionRows = db.prepare(`
    SELECT
      ai.id, ai.email_id, ai.description, ai.deadline, ai.priority, ai.status,
      ai.situation_id, ai.planned_for, ai.snoozed_until, ai.version
    FROM action_items ai
    LEFT JOIN email_triage et ON et.email_id = ai.email_id
    WHERE ai.status = 'pending'
      AND COALESCE(et.state, '') != 'spam'
    ORDER BY ai.id ASC
  `).all();

  // 2. Fetch open situations and links
  const situationRows = db.prepare(`
    SELECT
      situation_id, version, title, description, priority, status,
      deadline_at, next_follow_up_at, waiting_on, reviewed_inbound_id, created_at, updated_at
    FROM situations
    WHERE status IN ('active', 'waiting', 'snoozed')
    ORDER BY situation_id ASC
  `).all();

  const situationIds = situationRows.map((s) => s.situation_id);
  const linksMap = new Map();
  for (const sitId of situationIds) {
    linksMap.set(sitId, { email_ids: [], thread_ids: [], thread_email_ids: [] });
  }

  if (situationIds.length > 0) {
    const placeholders = situationIds.map(() => "?").join(", ");
    const emailRows = db.prepare(`
      SELECT se.situation_id, se.email_id, e.direction
      FROM situation_emails se
      JOIN emails e ON e.id = se.email_id
      WHERE se.situation_id IN (${placeholders})
    `).all(...situationIds);

    const threadRows = db.prepare(`
      SELECT situation_id, thread_id
      FROM situation_threads
      WHERE situation_id IN (${placeholders})
    `).all(...situationIds);

    for (const row of emailRows) {
      linksMap.get(row.situation_id)?.email_ids.push({ id: row.email_id, direction: row.direction });
    }
    for (const row of threadRows) {
      linksMap.get(row.situation_id)?.thread_ids.push(row.thread_id);
    }

    // ISS-032: expand linked threads into inbound emails at read time (exact
    // canonical thread_id only, never subject/Re:; read-only, so no
    // situation_emails rows are created and repeated queries stay idempotent).
    const allThreadIds = Array.from(new Set(threadRows.map((row) => row.thread_id)));
    if (allThreadIds.length > 0) {
      const threadPlaceholders = allThreadIds.map(() => "?").join(", ");
      const threadEmailRows = db.prepare(`
        SELECT id, thread_id
        FROM emails
        WHERE direction = 'inbound' AND thread_id IN (${threadPlaceholders})
      `).all(...allThreadIds);
      const inboundIdsByThread = new Map();
      for (const row of threadEmailRows) {
        if (!inboundIdsByThread.has(row.thread_id)) inboundIdsByThread.set(row.thread_id, []);
        inboundIdsByThread.get(row.thread_id).push(row.id);
      }
      for (const link of linksMap.values()) {
        for (const threadId of link.thread_ids) {
          const ids = inboundIdsByThread.get(threadId);
          if (!ids) continue;
          // push(...ids) would hit the same spread argument ceiling as Math.max.
          for (const id of ids) link.thread_email_ids.push(id);
        }
      }
    }
  }

  const focusSituations = situationRows.map((s) => {
    const link = linksMap.get(s.situation_id) || { email_ids: [], thread_ids: [], thread_email_ids: [] };
    const inboundEmails = link.email_ids.filter((e) => e.direction === "inbound").map((e) => e.id);
    const latestInboundId = maxInboundId(inboundEmails, link.thread_email_ids);
    return {
      situation_id: s.situation_id,
      version: s.version,
      title: s.title,
      description: s.description,
      priority: s.priority,
      status: s.status,
      deadline_at: s.deadline_at,
      next_follow_up_at: s.next_follow_up_at,
      waiting_on: s.waiting_on,
      reviewed_inbound_id: Number(s.reviewed_inbound_id || 0),
      latest_inbound_id: latestInboundId,
      email_ids: link.email_ids.map((e) => e.id),
      thread_ids: link.thread_ids,
    };
  });

  // 3. Fetch direct P0 open emails (aligned with effective triage rules)
  const asOfTime = new Date(asOf).getTime();
  const asOfEpoch = Math.floor(asOfTime / 1000);
  const cstToday = getCstDate(new Date(asOfTime).toISOString());
  const cstTodayStartEpoch = cstToday ? Math.floor(Date.parse(`${cstToday}T00:00:00+08:00`) / 1000) : asOfEpoch - 86400;
  const cstTodayEndEpoch = cstTodayStartEpoch + 86400;

  const directMails = db.prepare(`
    SELECT
      e.id,
      e.subject,
      e.from_name,
      e.from_addr,
      e.date,
      e.thread_id,
      COALESCE(e.is_read, 0) AS is_read,
      COALESCE(e.has_attachment, 0) AS has_attachment,
      c.level,
      SUBSTR(REPLACE(REPLACE(COALESCE(e.text_body, ''), CHAR(10), ' '), CHAR(13), ' '), 1, 300) AS snippet,
      COALESCE(et.version, 0) AS triage_version,
      'open' AS triage_state,
      CASE
        WHEN e.thread_id IS NULL OR TRIM(e.thread_id) = '' THEN 'unknown'
        WHEN (${THREAD_REPLIED_SQL}) THEN 'replied'
        ELSE 'unreplied'
      END AS reply_status,
      (SELECT COUNT(*) FROM action_items ai WHERE ai.email_id = e.id AND ai.status = 'pending') AS pending_action_count
    FROM emails e
    JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    LEFT JOIN email_triage et ON et.email_id = e.id
    WHERE e.direction = 'inbound'
      AND c.level = 'P0'
      AND COALESCE(c.intent, '') != 'spam'
      AND (
        (et.state = 'open')
        OR (et.state = 'snoozed' AND et.snoozed_until IS NOT NULL AND CAST(strftime('%s', et.snoozed_until) AS INTEGER) <= ?)
        OR (
          et.state IS NULL
          AND CAST(strftime('%s', e.date) AS INTEGER) >= ? - 604800
          AND NOT (
            (${THREAD_REPLIED_SQL})
            AND NOT EXISTS (SELECT 1 FROM action_items ai WHERE ai.email_id = e.id AND ai.status = 'pending')
          )
          AND NOT (
            EXISTS (SELECT 1 FROM action_items ai WHERE ai.email_id = e.id AND ai.status IN ('done', 'skipped'))
            AND NOT EXISTS (SELECT 1 FROM action_items ai WHERE ai.email_id = e.id AND ai.status = 'pending')
          )
        )
      )
    ORDER BY COALESCE(CAST(strftime('%s', e.date) AS INTEGER), 0) DESC, e.date DESC, e.id DESC
  `).all(asOfEpoch, asOfEpoch);

  // 3b. Fetch today's unread unreplied P1 emails for collapsible review group
  const todayP1Mails = db.prepare(`
    SELECT
      e.id,
      e.subject,
      e.from_name,
      e.from_addr,
      e.date,
      e.thread_id,
      COALESCE(e.is_read, 0) AS is_read,
      COALESCE(e.has_attachment, 0) AS has_attachment,
      c.level,
      SUBSTR(REPLACE(REPLACE(COALESCE(e.text_body, ''), CHAR(10), ' '), CHAR(13), ' '), 1, 300) AS snippet,
      COALESCE(et.version, 0) AS triage_version,
      'open' AS triage_state,
      'unreplied' AS reply_status,
      (SELECT COUNT(*) FROM action_items ai WHERE ai.email_id = e.id AND ai.status = 'pending') AS pending_action_count
    FROM emails e
    JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
    LEFT JOIN email_triage et ON et.email_id = e.id
    WHERE e.direction = 'inbound'
      AND c.level = 'P1'
      AND COALESCE(c.intent, '') != 'spam'
      AND COALESCE(e.is_read, 0) = 0
      AND CAST(strftime('%s', e.date) AS INTEGER) >= ?
      AND CAST(strftime('%s', e.date) AS INTEGER) < ?
      AND (
        et.state = 'open'
        OR (et.state = 'snoozed' AND et.snoozed_until IS NOT NULL AND CAST(strftime('%s', et.snoozed_until) AS INTEGER) <= ?)
        OR (
          et.state IS NULL
          AND NOT (
            EXISTS (SELECT 1 FROM action_items ai WHERE ai.email_id = e.id AND ai.status IN ('done', 'skipped'))
            AND NOT EXISTS (SELECT 1 FROM action_items ai WHERE ai.email_id = e.id AND ai.status = 'pending')
          )
        )
      )
      AND NOT (${THREAD_REPLIED_SQL})
    ORDER BY COALESCE(CAST(strftime('%s', e.date) AS INTEGER), 0) DESC, e.date DESC, e.id DESC
  `).all(cstTodayStartEpoch, cstTodayEndEpoch, asOfEpoch);

  // 4. Build feed
  const feed = buildFocusFeed({
    asOf,
    timezone,
    actions: actionRows,
    situations: focusSituations,
    directMails,
    todayP1Mails,
  });

  const selectedCards = feed[section] || [];
  const total = selectedCards.length;
  const items = selectedCards.slice(offset, offset + pageSize);
  const actionCount = items.reduce((acc, card) => acc + (card.actions?.length || 0), 0);
  const nextOffset = offset + items.length < total ? offset + items.length : null;

  // Batch-attach email_summaries for the visible page (zero N+1)
  const pageEmailIds = Array.from(new Set(items.flatMap((c) => c.email_ids || [])));
  if (pageEmailIds.length > 0) {
    const emailPlaceholders = pageEmailIds.map(() => "?").join(", ");
    const summaryRows = db.prepare(`
      SELECT
        e.id,
        e.subject,
        e.from_name,
        e.from_addr,
        e.date,
        COALESCE(e.is_read, 0) AS is_read,
        COALESCE(e.has_attachment, 0) AS has_attachment,
        c.level,
        CASE
          WHEN e.direction = 'outbound' THEN 'not_applicable'
          WHEN e.thread_id IS NULL OR TRIM(e.thread_id) = '' THEN 'unknown'
          WHEN (${THREAD_REPLIED_SQL}) THEN 'replied'
          ELSE 'unreplied'
        END AS reply_status,
        (SELECT COUNT(*) FROM action_items ai WHERE ai.email_id = e.id AND ai.status = 'pending') AS pending_action_count
      FROM emails e
      LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
      WHERE e.id IN (${emailPlaceholders})
    `).all(...pageEmailIds);
    const summaryById = new Map(summaryRows.map((row) => [row.id, row]));
    for (const item of items) {
      if (!item.email_ids || item.email_ids.length === 0) continue;
      const summaries = item.email_ids.map((id) => summaryById.get(id)).filter(Boolean);
      if (summaries.length > 0) {
        item.email_summaries = summaries;
      }
    }
  }

  // Snapshot version derived deterministically from content
  const snapshotHash = createHash("sha256")
    .update(JSON.stringify(selectedCards.map((c) => c.key)))
    .digest("hex")
    .slice(0, 16);

  if (options.snapshot_version && options.snapshot_version !== snapshotHash) {
    const error = new Error("Focus snapshot has changed; please reload");
    error.code = "TODAY_SNAPSHOT_CHANGED";
    error.status = 409;
    error.statusCode = 409;
    throw error;
  }

  const countPendingActions = (cardList) =>
    cardList.reduce((acc, c) => acc + (c.actions ? c.actions.filter((a) => a.status === "pending").length : 0), 0);

  return {
    schema_version: 1,
    as_of: asOf,
    timezone,
    snapshot_version: snapshotHash,
    section,
    items,
    total,
    action_count: actionCount,
    next_offset: nextOffset,
    counts: {
      today: {
        work_count: feed.today.length,
        action_count: countPendingActions(feed.today),
      },
      upcoming: {
        work_count: feed.upcoming.length,
        action_count: countPendingActions(feed.upcoming),
      },
      review: {
        work_count: feed.review.length,
        action_count: countPendingActions(feed.review),
      },
      waiting: {
        work_count: feed.waiting.length,
        action_count: countPendingActions(feed.waiting),
      },
      tracking: {
        work_count: feed.tracking.length,
        action_count: countPendingActions(feed.tracking),
      },
    },
  };
}

/**
 * Find recent outbound threads from the last 7 days where we sent or replied,
 * no newer inbound reply has arrived yet, and no open situation already tracks them.
 * Strictly read-only.
 */
export function getWaitingCandidates(db, { asOf, limit = 20 } = {}) {
  const asOfTime = asOf ? new Date(asOf).getTime() : Date.now();
  const safeMs = Number.isFinite(asOfTime) ? asOfTime : Date.now();
  const asOfEpoch = Math.floor(safeMs / 1000);
  const cappedLimit = Math.max(1, Math.min(50, Number(limit || 20)));

  const rows = db.prepare(`
    SELECT
      e.id AS email_id,
      e.thread_id,
      COALESCE(e.subject, '') AS subject,
      COALESCE(e.to_addr, '') AS to_addr,
      e.date,
      SUBSTR(REPLACE(REPLACE(COALESCE(e.text_body, ''), CHAR(10), ' '), CHAR(13), ' '), 1, 200) AS snippet
    FROM emails e
    WHERE e.direction = 'outbound'
      AND e.thread_id IS NOT NULL
      AND TRIM(e.thread_id) != ''
      AND CAST(strftime('%s', e.date) AS INTEGER) >= ? - 604800
      AND NOT EXISTS (
        SELECT 1 FROM emails newer_out
         WHERE newer_out.thread_id = e.thread_id
           AND newer_out.direction = 'outbound'
           AND (
             (strftime('%s', newer_out.date) IS NOT NULL AND strftime('%s', e.date) IS NOT NULL AND (
               CAST(strftime('%s', newer_out.date) AS INTEGER) > CAST(strftime('%s', e.date) AS INTEGER)
               OR (CAST(strftime('%s', newer_out.date) AS INTEGER) = CAST(strftime('%s', e.date) AS INTEGER) AND newer_out.id > e.id)
             ))
             OR ((strftime('%s', newer_out.date) IS NULL OR strftime('%s', e.date) IS NULL) AND (
               newer_out.date > e.date OR (newer_out.date = e.date AND newer_out.id > e.id)
             ))
           )
      )
      AND NOT EXISTS (
        SELECT 1 FROM emails reply
         WHERE reply.thread_id = e.thread_id
           AND reply.direction = 'inbound'
           AND (
             (strftime('%s', reply.date) IS NOT NULL AND strftime('%s', e.date) IS NOT NULL AND CAST(strftime('%s', reply.date) AS INTEGER) > CAST(strftime('%s', e.date) AS INTEGER))
             OR ((strftime('%s', reply.date) IS NULL OR strftime('%s', e.date) IS NULL) AND reply.date > e.date)
           )
      )
      AND NOT EXISTS (
        SELECT 1 FROM situation_threads st
        JOIN situations s ON s.situation_id = st.situation_id
         WHERE st.thread_id = e.thread_id
           AND s.status IN ('active', 'waiting', 'snoozed')
      )
      AND NOT EXISTS (
        SELECT 1 FROM situation_emails se
        JOIN situations s ON s.situation_id = se.situation_id
         WHERE se.email_id = e.id
           AND s.status IN ('active', 'waiting', 'snoozed')
      )
    ORDER BY COALESCE(CAST(strftime('%s', e.date) AS INTEGER), 0) DESC, e.date DESC, e.id DESC
    LIMIT ?
  `).all(asOfEpoch, cappedLimit);

  return {
    items: rows.map((row) => ({
      email_id: Number(row.email_id),
      thread_id: String(row.thread_id),
      subject: String(row.subject || ""),
      to_addr: String(row.to_addr || ""),
      date: String(row.date || ""),
      snippet: String(row.snippet || ""),
    })),
  };
}

/**
 * Find the highest-priority open Situation matching the given email IDs or thread IDs,
 * matching via thread links first and falling back to email links.
 * Strictly read-only.
 */
export function findOpenSituationMatch(db, { emailIds = [], threadIds = [] } = {}) {
  const cleanEmailIds = Array.from(
    new Set(
      (Array.isArray(emailIds) ? emailIds : [])
        .map((id) => Number(id))
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    ),
  );
  const cleanThreadIds = Array.from(
    new Set(
      (Array.isArray(threadIds) ? threadIds : [])
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter(Boolean),
    ),
  );

  if (cleanEmailIds.length === 0 && cleanThreadIds.length === 0) {
    return { situation: null };
  }

  let matched = null;
  if (cleanThreadIds.length > 0) {
    const placeholders = cleanThreadIds.map(() => "?").join(", ");
    matched = db.prepare(`
      SELECT DISTINCT s.situation_id, s.version, s.title, s.status, s.waiting_on, s.next_follow_up_at,
             s.reviewed_inbound_id, s.updated_at
        FROM situations s
        JOIN situation_threads st ON st.situation_id = s.situation_id
       WHERE s.status IN ('active', 'waiting', 'snoozed')
         AND st.thread_id IN (${placeholders})
       ORDER BY s.updated_at DESC, s.situation_id DESC
       LIMIT 1
    `).get(...cleanThreadIds);
  }

  if (!matched && cleanEmailIds.length > 0) {
    const placeholders = cleanEmailIds.map(() => "?").join(", ");
    matched = db.prepare(`
      SELECT DISTINCT s.situation_id, s.version, s.title, s.status, s.waiting_on, s.next_follow_up_at,
             s.reviewed_inbound_id, s.updated_at
        FROM situations s
        JOIN situation_emails se ON se.situation_id = s.situation_id
       WHERE s.status IN ('active', 'waiting', 'snoozed')
         AND se.email_id IN (${placeholders})
       ORDER BY s.updated_at DESC, s.situation_id DESC
       LIMIT 1
    `).get(...cleanEmailIds);
  }

  if (!matched) {
    return { situation: null };
  }

  const linkedEmailIds = db
    .prepare("SELECT email_id FROM situation_emails WHERE situation_id = ? ORDER BY email_id ASC")
    .all(matched.situation_id)
    .map((r) => Number(r.email_id));
  const linkedThreadIds = db
    .prepare("SELECT thread_id FROM situation_threads WHERE situation_id = ? ORDER BY thread_id ASC")
    .all(matched.situation_id)
    .map((r) => String(r.thread_id));

  let latestInboundId = 0;
  if (linkedEmailIds.length > 0 || linkedThreadIds.length > 0) {
    const clauses = [];
    const params = [];
    if (linkedEmailIds.length > 0) {
      clauses.push(`id IN (${linkedEmailIds.map(() => "?").join(", ")})`);
      params.push(...linkedEmailIds);
    }
    if (linkedThreadIds.length > 0) {
      clauses.push(`thread_id IN (${linkedThreadIds.map(() => "?").join(", ")})`);
      params.push(...linkedThreadIds);
    }
    const maxRow = db
      .prepare(`SELECT COALESCE(MAX(id), 0) AS max_id FROM emails WHERE direction = 'inbound' AND (${clauses.join(" OR ")})`)
      .get(...params);
    latestInboundId = Number(maxRow?.max_id || 0);
  }

  return {
    situation: {
      situation_id: matched.situation_id,
      version: Number(matched.version || 0),
      title: String(matched.title || ""),
      status: String(matched.status || "active"),
      waiting_on: matched.waiting_on ?? null,
      next_follow_up_at: matched.next_follow_up_at ?? null,
      reviewed_inbound_id: Number(matched.reviewed_inbound_id || 0),
      latest_inbound_id: latestInboundId,
      email_ids: linkedEmailIds,
      thread_ids: linkedThreadIds,
    },
  };
}
