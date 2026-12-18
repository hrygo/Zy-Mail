/**
 * One ordering for every list of action items, and the keyset that continues it.
 *
 * The two read paths — `query actions` (mail-report) and `todo list|unclosed`
 * (action-item-service) — used to sort differently, and neither put the
 * deadline first: SQLite orders NULL first under ASC, so items with no deadline
 * took the top of every list while the item due in three days sat below them.
 * An Agent reading the list in order then worked on the uncertain items first.
 *
 * The order is stated once here, next to the keyset that pages through it, and
 * the response echoes `ACTION_ITEM_SORT` so a caller never has to infer it.
 * Deadline first, missing deadlines last, priority as the tie-break, id last so
 * the order is total.
 */
const DEADLINE_RANK = "CASE WHEN ai.deadline IS NULL OR ai.deadline = '' THEN 1 ELSE 0 END";
// The key is a string in both groups: the empty string for "no deadline", so a
// keyset comparison never involves NULL and never silently drops a row.
const DEADLINE_KEY = "COALESCE(NULLIF(ai.deadline, ''), '')";
const PRIORITY_RANK = "CASE ai.priority WHEN 'high' THEN 0 ELSE 1 END";

export const ACTION_ITEM_ORDER_SQL =
  `${DEADLINE_RANK} ASC, ${DEADLINE_KEY} ASC, ${PRIORITY_RANK} ASC, ai.id ASC`;

/** The ordering the response actually applied, in a form a caller can print. */
export const ACTION_ITEM_SORT = "deadline:asc,nulls-last;priority:high-first;action_id:asc";

/**
 * Rows strictly after the cursor's tuple, in the same order.
 *
 * Seven placeholders in tuple order: rank, rank, key, key, priority, priority,
 * id. They are bound in that order after the filter's own parameters.
 */
export function actionItemKeysetWhere() {
  return `(
      ${DEADLINE_RANK} > ?
   OR (${DEADLINE_RANK} = ? AND (
        ${DEADLINE_KEY} > ?
     OR (${DEADLINE_KEY} = ? AND (
          ${PRIORITY_RANK} > ?
       OR (${PRIORITY_RANK} = ? AND ai.id > ?)
      ))
   ))
  )`;
}

/** The sort tuple of the row a cursor points at, read inside the page query's transaction. */
export function readActionItemSortTuple(db, id) {
  return db.prepare(
    `SELECT ai.id, ${DEADLINE_RANK} AS deadline_rank, ${DEADLINE_KEY} AS deadline_key, ${PRIORITY_RANK} AS priority_rank
       FROM action_items ai WHERE ai.id = ?`,
  ).get(id);
}

/** The tuple as the placeholder list `actionItemKeysetWhere` expects. */
export function actionItemKeysetParams(tuple) {
  return [tuple.deadline_rank, tuple.deadline_rank, tuple.deadline_key, tuple.deadline_key, tuple.priority_rank, tuple.priority_rank, tuple.id ?? null];
}
