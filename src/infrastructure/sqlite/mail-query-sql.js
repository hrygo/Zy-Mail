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
