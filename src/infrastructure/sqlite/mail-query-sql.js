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

// ISS-024: dates and snooze bounds mix ISO "+08:00", legacy ".000Z" and space
// formats. SQLite time strings normalize to UTC, so compare in the epoch
// domain — never by string order.
export const NOW_EPOCH_SQL = "CAST(strftime('%s', 'now') AS INTEGER)";

export const LEVEL_RANK_SQL = "CASE c.level WHEN 'P0' THEN 3 WHEN 'P1' THEN 2 WHEN 'P2' THEN 1 ELSE 0 END";

/** Thread identity for a mail that may not have a canonical thread id. */
export const THREAD_KEY_SQL = "CASE WHEN e.thread_id IS NULL OR TRIM(e.thread_id)='' THEN 'email:' || e.id ELSE e.thread_id END";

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
  return `
  CASE
    WHEN et.state = 'snoozed' AND et.snoozed_until IS NOT NULL AND CAST(strftime('%s', et.snoozed_until) AS INTEGER) <= ${nowEpoch} THEN 'open'
    WHEN et.state IS NOT NULL THEN et.state
    WHEN c.intent = 'spam' THEN 'spam'
    WHEN e.direction = 'inbound' AND c.level = 'P0' AND CAST(strftime('%s', e.date) AS INTEGER) >= ${nowEpoch} - 604800 THEN 'open'
    ELSE NULL
  END
`;
}

export const EFFECTIVE_TRIAGE_SQL = effectiveTriageSql();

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
