/**
 * Bounded, resumable mail search for the CLI adapter.
 *
 * The adapter owns argv and the result envelope; everything that decides which
 * rows come back lives here, so search behavior stays in one place.
 *
 * Three invariants this module exists to hold:
 *
 *  1. A page is a keyset window, not an offset window. Continuation is driven
 *     by the previous page's last sort tuple, so cost is flat in page depth and
 *     a row inserted at the top cannot make the caller see it twice.
 *  2. A page is a snapshot. The generation counter, the frozen as_of instant
 *     and the surrounding read transaction are checked before the window
 *     opens, and a moved generation is refused (CURSOR_STALE) rather than
 *     papered over.
 *  3. A page fits the budget. Rows are added back until the serialized response
 *     would exceed the budget, and the cursor is built from the last row that
 *     actually shipped, so budget trimming can never skip a row.
 */
import { LEVEL_SUBQUERY } from "../db/index.js";
import { withReadSnapshot } from "../db/read-only.js";
import { config } from "../config.js";
import { htmlToText } from "../constants.js";
import {
  EFFECTIVE_TRIAGE_SQL,
  effectiveTriageSql,
  LEVEL_RANK_SQL,
  nonSpamEmailSqlPredicate,
  REPLY_STATUS_SQL,
  THREAD_REPLIED_SQL,
  TRIAGE_JOIN_SQL,
} from "./mail-query-sql.js";
import { isAgentHandoffCaller } from "../domain/agent-handoff/cli-command-policy.js";
import { MAIL_QUERY_FILTERS } from "../operations/mail-query-spec.js";
import { buildKeywordSearchPlan, normalizeSearchKeyword } from "./search-query.js";
import { resolveSearchRanking } from "./search-ranking.js";
import {
  CursorError,
  decodeCursor,
  encodeCursor,
  filtersFingerprint,
} from "./mail-search-cursor.js";

/** Hard ceiling on one search response, metadata plus body excerpts. */
export const SEARCH_RESULT_BUDGET_BYTES = 256 * 1024;

const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 30;

export class ResultTooLargeError extends Error {
  constructor(message, details) {
    super(message);
    this.name = "ResultTooLargeError";
    this.code = "RESULT_TOO_LARGE";
    this.details = details;
    this.retryable = false;
  }
}

function escapeLikePattern(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

/** Codepoint-aware excerpt; never splits surrogate pairs (emoji). */
export function bodyExcerpt(text, html, limit) {
  const source = (typeof text === "string" && text.trim()) ? text : htmlToText(html || "");
  if (!source) return { text: "", source: "none", truncated: false };
  const chars = Array.from(source);
  if (chars.length <= limit) {
    return { text: source, source: (text && text.trim()) ? "text_body" : "html_body", truncated: false };
  }
  return {
    text: chars.slice(0, limit).join(""),
    source: (text && text.trim()) ? "text_body" : "html_body",
    truncated: true,
  };
}

/**
 * `--fields` is a projection, not a filter: it never changes which rows come
 * back, only how wide each one is. `id` always ships so a projected row can
 * still be opened.
 */
function normalizeProjection(fields) {
  if (fields === undefined || fields === null || fields === "") return null;
  const list = String(fields).split(",").map((field) => field.trim()).filter(Boolean);
  return list.length ? new Set(list) : null;
}

function applyProjection(row, projection) {
  if (!projection) return row;
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    if (key === "id" || projection.has(key)) out[key] = value;
  }
  return out;
}

/** The generation that guards cursors, or null when the counter is unavailable. */
export function readSearchGeneration(db) {
  try {
    const row = db.prepare(
      "SELECT generation FROM agent_query_generation WHERE scope = 'mail_search'",
    ).get();
    const value = Number(row?.generation);
    return Number.isSafeInteger(value) && value >= 1 ? value : null;
  } catch {
    return null;
  }
}

/**
 * The one predicate builder for a filtered mail query.
 *
 * Exported because the aggregate reports (`actions`, `senders`) filter the same
 * way `search` does. Keeping the predicates together prevents reports and
 * search from silently applying different filters.
 */
export function buildWhere(db, opts, {
  forceLike = false, reference = undefined, joinFilters = false, triageSql = EFFECTIVE_TRIAGE_SQL,
} = {}) {
  const conds = [];
  const params = [];
  const keyword = normalizeSearchKeyword(opts.keyword);
  const searchPlan = keyword
    ? buildKeywordSearchPlan(db, keyword, {
        alias: "e",
        forceLike,
        matchMode: opts.keywordMode || "phrase",
        ranking: resolveSearchRanking(config.search),
        reference,
      })
    : null;
  // With `joinFilters` the caller also joins email_search_matches, so the
  // self-contained `id IN (WITH ...)` predicate would be a second copy of the
  // same CTE — duplicate work and a second copy of every CTE bind parameter.
  if (searchPlan && !joinFilters) {
    conds.push(searchPlan.predicate);
    params.push(...searchPlan.params);
  }
  if (opts.from) {
    const pattern = `%${escapeLikePattern(opts.from)}%`;
    conds.push("(e.from_addr LIKE ? ESCAPE '\\' OR e.from_name LIKE ? ESCAPE '\\')");
    params.push(pattern, pattern);
  }
  if (opts.to) {
    const pattern = `%${escapeLikePattern(opts.to)}%`;
    conds.push("(e.to_addr LIKE ? ESCAPE '\\' OR e.to_list LIKE ? ESCAPE '\\')");
    params.push(pattern, pattern);
  }
  if (opts.since) {
    conds.push("e.date >= ?");
    params.push(opts.since);
  }
  if (opts.until) {
    conds.push("e.date < date(?, '+1 day')");
    params.push(opts.until);
  }
  if (opts.level) {
    conds.push("c.level = ?");
    params.push(opts.level.toUpperCase());
  }
  if (opts.hasAction) {
    conds.push("EXISTS (SELECT 1 FROM action_items ai WHERE ai.email_id = e.id AND ai.status = 'pending')");
  }
  const readPredicate = READ_STATE_SQL[opts.readStatus];
  if (readPredicate) conds.push(readPredicate);
  if (opts.hasAttachment) conds.push("e.has_attachment = 1");
  const triagePredicate = TRIAGE_STATE_SQL[opts.triageState];
  if (triagePredicate) conds.push(`(${triageSql}) ${triagePredicate}`);
  if (opts.replyStatus === "replied") {
    conds.push(`e.direction = 'inbound' AND (${THREAD_REPLIED_SQL})`);
  } else if (opts.replyStatus === "unreplied") {
    conds.push(`e.direction = 'inbound' AND NOT (${THREAD_REPLIED_SQL})`);
  }
  if (opts.direction) {
    conds.push("e.direction = ?");
    params.push(opts.direction.toLowerCase());
  }
  if (isAgentHandoffCaller()) {
    conds.push(nonSpamEmailSqlPredicate("e"));
  }
  return { where: conds.length ? "WHERE " + conds.join(" AND ") : "", params, searchPlan };
}

/**
 * Only the predicates that decide which rows match take part in the cursor
 * fingerprint. Page size and rendering knobs are excluded on purpose: changing
 * the limit or adding a body on a continuation moves no rows, so forcing a
 * restart there would only cost the caller a round trip.
 *
 * Exported because this object is the cursor contract: a caller or a test that
 * restates the filter list drifts from it the first time a predicate is added,
 * and then fails with a mismatch that looks like a bug in paging.
 */
export function searchFilterIdentity(opts = {}) {
  const identity = {};
  for (const [, option] of PREDICATE_FILTERS) {
    const value = opts[option.opts];
    identity[option.opts] = typeof value === "boolean"
      ? value
      : (value ?? option.default ?? "");
  }
  return identity;
}

const ISO_UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/**
 * SQL expression for the frozen recency clock.
 *
 * julianday() has no parameterised form, so the instant is inlined as text.
 * That is only safe because the value is never caller text: a continuation
 * re-validates it through decodeCursor, and a first page only ever sees a
 * clock this module was given. The guard below is the last line of defence.
 */
function asOfReference(asOf) {
  if (!ISO_UTC_INSTANT.test(String(asOf))) {
    throw new CursorError("CURSOR_INVALID", "as_of must be an ISO-8601 UTC instant");
  }
  return `julianday('${asOf}')`;
}

const RANKED_KEYSET = "WHERE (rank_score < :cursor_score OR (rank_score = :cursor_score AND (date < :cursor_date OR (date = :cursor_date AND id < :cursor_id) OR date IS NULL)))";
const PLAIN_KEYSET = "WHERE (date < :cursor_date OR (date = :cursor_date AND id < :cursor_id) OR date IS NULL)";
const ACTION_COUNT = "(SELECT COUNT(*) FROM action_items ai WHERE ai.email_id = e.id AND ai.status = 'pending') as action_count";
// Read state has exactly two settled values. Expressing them as a table keeps
// the SQL in one place and lets "all" fall out as "no predicate" instead of
// becoming a third branch every caller has to remember.
const READ_STATE_SQL = Object.freeze({
  unread: "COALESCE(e.is_read, 0) = 0",
  read: "COALESCE(e.is_read, 0) = 1",
});
// Same shape as READ_STATE_SQL, over the effective triage state rather than the
// row someone last wrote. `none` is a state, not an absence: a mail nobody has
// triaged and no rule claimed is exactly what an unattended-mailbox question
// asks about.
const TRIAGE_STATE_SQL = Object.freeze({
  open: "= 'open'",
  handled: "= 'handled'",
  snoozed: "= 'snoozed'",
  spam: "= 'spam'",
  nonspam: "IS NOT 'spam'",
  none: "IS NULL",
});
// The predicates that decide membership. Derived from the contract rather than
// restated here: a filter declared in the spec joins the cursor fingerprint and
// the thread filter set on its own, which is what stops a new flag from being
// accepted by argv and then ignored by paging.
const PREDICATE_FILTERS = Object.freeze(
  Object.entries(MAIL_QUERY_FILTERS).filter(([, option]) => option.predicate),
);
// `api_mid` is here because a reply or a forward cannot be anchored without
// it: `reply_to_api_mid` rejects a local id, a message_id and a thread_id, so
// a search that omitted it forced every reply to spend a second round trip on
// `query show` purely to recover one identifier. It costs about thirty bytes a
// row against a 256 KiB page budget, and it is the key id the reply contract
// is written in terms of.
const INNER_COLUMNS = [
  "e.id", "e.api_mid", "e.message_id", "e.subject",
  "e.from_addr", "e.from_name", "e.to_addr", "e.date",
  "e.thread_id", "e.has_attachment", "e.is_read", "e.direction",
  "e.archived_at",
  "c.level",
  `(${REPLY_STATUS_SQL}) as reply_status`,
].join(", ");

/** Rows `search` can return, for `--fields` validation and documentation. */
export const SEARCH_ROW_FIELDS = Object.freeze([
  "id", "api_mid", "message_id", "subject", "from_addr", "from_name", "to_addr",
  "date", "thread_id", "has_attachment", "is_read", "direction", "archived_at",
  "level", "triage_state", "reply_status", "action_count",
  // Present only with `--include-body`.
  "text_body", "text_truncated",
]);

/** Fields `threads` can return, for `--fields` validation. */
export const THREAD_ROW_FIELDS = Object.freeze([
  "thread_id", "anchor_email_id", "subject", "latest_from", "latest_date",
  "message_count", "inbound_count", "outbound_count", "unread_count",
  "attachment_count", "pending_action_count", "highest_level", "awaiting_reply",
]);

/**
 * Execute one page of mail search.
 *
 * @param {object} db node:sqlite wrapper; Agent callers open it read-only.
 * @param {object} opts
 * @param {string} [opts.keyword]
 * @param {number} [opts.limit=30] page size, capped at 100
 * @param {string} [opts.cursor] continuation cursor from the previous page
 * @param {boolean} [opts.includeBody] return bounded body excerpts
 * @param {number} [opts.maxChars] per-email body excerpt cap
 * @param {boolean} [opts.isFull] lift the per-email body cap, never the budget
 * @param {boolean} [opts.paginate] emit has_more/next_cursor when more rows exist
 * @param {number} [opts.bodyDefault] fallback body cap when maxChars is absent
 * @param {number} [opts.budgetBytes] response ceiling
 * @param {() => number} [opts.now] injectable clock
 * @returns {object} page payload ready for the result envelope
 */
export function searchMail(db, opts = {}) {
  const paginate = Boolean(opts.paginate || opts.cursor);
  const readPage = () => searchMailPage(db, opts, paginate);
  // A cursor or total requires a shared snapshot across multiple reads.
  return paginate || opts.total === true ? withReadSnapshot(db, readPage) : readPage();
}

function searchMailPage(db, opts, paginate) {
  const now = opts.now || (() => Date.now());
  const limit = Math.max(1, Math.min(Number(opts.limit) || DEFAULT_LIMIT, MAX_LIMIT));
  const includeBody = Boolean(opts.includeBody);
  const isFull = Boolean(opts.isFull);
  const maxChars = opts.maxChars ?? opts.bodyDefault ?? 2000;
  const budgetBytes = opts.budgetBytes ?? SEARCH_RESULT_BUDGET_BYTES;

  // The fingerprint is only read on the two paging paths: decoding the cursor the
  // caller sent, and encoding the one it gets back. A plain single-page search
  // does neither, and the hash is not free — it is the first `createHash` in
  // the process for most searches, so it pays OpenSSL's one-time digest setup
  // on the single most common call in the tool. See 8.3.4 in the plan.
  const generation = paginate ? readSearchGeneration(db) : null;
  const fingerprint = paginate ? filtersFingerprint(searchFilterIdentity(opts)) : null;

  let asOf = new Date(now()).toISOString();
  let resume = null;
  if (opts.cursor) {
    // Without a generation counter we cannot prove the window is still the one
    // the cursor was issued for, so a continuation is refused outright rather
    // than served from an unverifiable snapshot.
    if (generation === null) {
      throw new CursorError(
        "CURSOR_UNAVAILABLE",
        "this mailbox has no query generation counter; restart without --cursor or run 'zy-mail migrate --repair'",
      );
    }
    resume = decodeCursor(opts.cursor, { fingerprint, generation, now: now() });
    asOf = resume.asOf;
    // The cursor carries only the row id; its sort date is re-read here, inside
    // the same read transaction, so the snapshot is still consistent and no
    // redundant date travels in every cursor.
    const anchor = db.prepare("SELECT date FROM emails WHERE id = ?").get(resume.last.id);
    if (!anchor) {
      throw new CursorError(
        "CURSOR_STALE",
        "the row this cursor points at no longer exists; restart the query without --cursor",
        { cursor_email_id: resume.last.id },
      );
    }
    resume.last.date = anchor.date ?? null;
  }
  const reference = asOfReference(asOf);
  const triageSql = effectiveTriageSql(Math.floor(Date.parse(asOf) / 1000));

  const buildQuery = (forceLike = false) => {
    const { where, params, searchPlan } = buildWhere(db, opts, { forceLike, reference, joinFilters: true, triageSql });
    const searchWith = searchPlan ? `WITH ${searchPlan.ctes}` : "";
    const searchJoin = searchPlan?.join ?? "";
    const bodyCol = includeBody ? ", e.text_body, e.html_body" : "";
    // rank_score is the leading sort key, computed once in the inner query and
    // reused by the keyset filter. Selecting it rather than recomputing it in
    // the WHERE clause is what makes the equality branch reliable: the cursor
    // stores the exact value SQLite produced for that row.
    // The score only has to be an output column when a cursor will be issued
    // or replayed against it: the cursor stores the last row's score so the
    // next page's keyset compares against exactly the value that was ordered.
    // A caller that did not ask to page gets neither a cursor nor the column,
    // which is what keeps an ordinary search at its previous cost.
    const needsRankColumn = Boolean(searchPlan) && paginate;
    const rankScore = needsRankColumn
      ? `ROUND(${searchPlan.rankScoreSql}, 9) AS rank_score`
      : "";
    const from = `FROM emails e ${searchJoin} LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id ${TRIAGE_JOIN_SQL} ${where}`;
    const inner = `SELECT ${INNER_COLUMNS}, (${triageSql}) AS triage_state, ${ACTION_COUNT} ${bodyCol}${rankScore ? `, ${rankScore}` : ""} ${from}`;
    // When the column exists, sort by the alias: the cursor and the keyset
    // then agree on the same rounded value. When it does not, sort by the
    // expression, which is the same ordering without the materialisation.
    const orderBy = searchPlan
      ? needsRankColumn
        ? "rank_score DESC, date DESC, id DESC"
        : `${searchPlan.rankScoreSql} DESC, date DESC, id DESC`
      : "date DESC, id DESC";
    // Rows strictly after the cursor tuple, in the same order. date IS NULL is
    // present because SQLite sorts NULL last under DESC: those rows are the
    // tail of the result set, and without the clause a keyset steps over them.
    const keyset = !resume ? "" : searchPlan ? RANKED_KEYSET : PLAIN_KEYSET;
    // The `page` wrapper exists only to filter on the previous page's sort
    // tuple. With no cursor there is no tuple to filter, and a first page is
    // the most common call in the tool, so it runs as a plain query instead of
    // paying for a subquery level that has nothing to do.
    return {
      searchPlan,
      ...(opts.total === true ? { countSql: `${searchWith} SELECT COUNT(*) AS total ${from}` } : {}),
      sql: resume
        ? `${searchWith} SELECT * FROM (${inner}) page ${keyset} ORDER BY ${orderBy} LIMIT :page_size`
        : `${searchWith} ${inner} ORDER BY ${orderBy} LIMIT :page_size`,
      named: {
        page_size: limit + 1,
        ...(resume
          ? {
              cursor_date: resume.last.date,
              cursor_id: resume.last.id,
              // Only the ranked keyset reads the score. node:sqlite rejects a
              // named parameter the statement does not reference, so this is
              // bound exactly when the ranked ordering is in play.
              ...(searchPlan ? { cursor_score: resume.last.score } : {}),
            }
          : {}),
      },
      // The CTE is declared first in the statement, so its bind values come
      // before the WHERE values. This is the same order the pre-service query
      // used, which is why the FTS/LIKE plans still bind correctly.
      positional: [...(searchPlan?.params ?? []), ...params],
    };
  };

  // node:sqlite takes the named-parameter object first, then anonymous ones.
  const runQuery = (query) => db.prepare(query.sql).all(query.named, ...query.positional);

  let query = buildQuery();
  let rows;
  try {
    rows = runQuery(query);
  } catch (error) {
    if (query.searchPlan?.mode !== "fts") throw error;
    query = buildQuery(true);
    rows = runQuery(query);
  }

  const hasMore = rows.length > limit;
  const candidates = hasMore ? rows.slice(0, limit) : rows;

  const projection = normalizeProjection(opts.fields);
  const decorate = (row) => {
    const out = { ...row };
    delete out.rank_score;
    if (includeBody) {
      const excerpt = bodyExcerpt(row.text_body, row.html_body, isFull ? Number.MAX_SAFE_INTEGER : maxChars);
      delete out.html_body;
      out.text_body = excerpt.text;
      out.text_truncated = excerpt.truncated;
    } else {
      delete out.text_body;
      delete out.html_body;
    }
    return applyProjection(out, projection);
  };

  const page = (visible, extra = {}) => ({
    count: visible.length,
    results: visible,
    body: includeBody ? "bounded" : "metadata",
    body_limit: includeBody && !isFull ? maxChars : null,
    ...(query.searchPlan
      ? {
          search: {
            mode: query.searchPlan.mode,
            degraded: Boolean(query.searchPlan.degraded),
            keyword_mode: query.searchPlan.matchMode,
          },
        }
      : {}),
    ...extra,
  });

  const sizeOf = (payload) => Buffer.byteLength(JSON.stringify(payload), "utf8");

  // Fill the budget from the front. Trimming from the front would make the
  // cursor jump past rows the caller never saw.
  //
  // Each row is measured once and the running total is kept, rather than
  // re-serializing the whole array after every addition. Re-serializing makes
  // the loop quadratic in the page size, which is precisely the cost a plain
  // search — the most common call there is — must not pay. The rows are
  // serialized the way the envelope serializes them, so the budget is
  // measured against the bytes the caller actually receives.
  const shell = sizeOf(page([], { has_more: hasMore }));
  const fitted = [];
  let dropped = 0;
  let used = shell;
  for (const row of candidates) {
    const decorated = decorate(row);
    // A row costs its own JSON plus the separator that joins it to the rest.
    const cost = Buffer.byteLength(JSON.stringify(decorated, null, 2), "utf8") + (fitted.length ? 1 : 0);
    if (used + cost > budgetBytes) {
      if (fitted.length === 0) {
        throw new ResultTooLargeError(
          "a single search result exceeds the response budget; narrow the filters or lower --limit",
          { budget_bytes: budgetBytes, email_id: row.id },
        );
      }
      dropped = candidates.length - fitted.length;
      break;
    }
    fitted.push(decorated);
    used += cost;
  }

  const lastRaw = candidates[fitted.length - 1];
  // has_more must also account for rows the budget cut, not just rows the
  // database had left. Otherwise a page trimmed by the budget on the last
  // database page would report has_more=false with no cursor, and the trimmed
  // messages would be unreachable — silently, which is the one failure mode
  // pagination must not have.
  const more = hasMore || dropped > 0;
  // Count the whole filtered set using the same plan and snapshot as the page.
  const total = query.countSql
    ? Number(db.prepare(query.countSql).get(...query.positional)?.total ?? 0)
    : null;
  // The cursor advances past exactly the rows that shipped, so the next page
  // resumes at the first row that did not fit.
  const nextCursor = paginate && more && lastRaw && generation !== null
    ? encodeCursor({
        fingerprint,
        generation,
        asOf,
        last: {
          score: query.searchPlan ? Number(lastRaw.rank_score) : null,
          date: lastRaw.date ?? null,
          id: lastRaw.id,
        },
        now: now(),
      })
    : null;

  return page(fitted, {
    // Whether more rows exist is always reported. It costs one boolean, and
    // it is the difference between "these are all of them" and "these are the
    // first N" — a distinction the caller cannot recover from `count`, which
    // is only ever the size of this page. `next_cursor` stays opt-in: the
    // cursor token is the paging machinery's cost, and a caller that did not
    // ask to continue should not pay for a means to continue.
    has_more: more,
    ...(total === null ? {} : { total }),
    ...(paginate && more ? { next_cursor: nextCursor } : {}),
    ...(dropped > 0
      ? { budget: { limit_bytes: budgetBytes, dropped_rows: dropped, resumed_by_cursor: true } }
      : {}),
    // Only meaningful when the caller asked to page. A single unpaginated page
    // deliberately does not read the counter at all, which is not the same
    // thing as the counter being missing.
    ...(paginate && generation === null ? { pagination_unavailable: "GENERATION_UNAVAILABLE" } : {}),
  });
}

/**
 * Threads: one row per conversation instead of one row per message.
 *
 * "Which topics are still open" is a question about conversations, and the
 * message-level primitive answered it only by making the caller group 63 rows
 * by hand. Filters select *threads* — a filter matches when any message in the
 * thread matches — while the counts describe the whole thread. That asymmetry
 * is deliberate: `--has-attachment` asks for topics carrying an attachment, not
 * for a thread whose attachment count happens to be truncated by the filter.
 *
 * Not resumable. Like `actions` and `senders` this aggregates over the whole
 * filtered set, so a cursor here would advertise a page boundary that does not
 * exist.
 */
export function searchThreads(db, opts = {}) {
  const limit = Math.max(1, Math.min(Number(opts.limit) || DEFAULT_LIMIT, MAX_LIMIT));
  const { where, params } = buildWhere(db, opts);
  const handoffCaller = isAgentHandoffCaller();
  const threadSpamExclusion = handoffCaller
    ? `AND NOT EXISTS (SELECT 1 FROM emails e_thread_chk WHERE e_thread_chk.thread_id = e.thread_id AND NOT (${nonSpamEmailSqlPredicate("e_thread_chk")}))`
    : "";
  const scope = `e.thread_id IS NOT NULL AND TRIM(e.thread_id) != '' ${threadSpamExclusion}`.trim();
  const qualified = where ? `${where} AND ${scope}` : `WHERE ${scope}`;
  const projection = normalizeProjection(opts.fields);

  const rows = db.prepare(`
    WITH qualified AS (
      SELECT DISTINCT e.thread_id AS thread_id
        FROM emails e
        ${TRIAGE_JOIN_SQL}
        LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
        ${qualified}
    )
    SELECT t.thread_id, t.message_count, t.inbound_count, t.outbound_count,
           t.unread_count, t.attachment_count, t.pending_action_count,
           t.highest_level, t.last_date AS latest_date,
           a.id AS anchor_email_id, a.subject,
           a.from_name AS latest_from, a.from_addr AS latest_from_addr,
           CASE a.direction WHEN 'inbound' THEN 1 ELSE 0 END AS awaiting_reply
      FROM (
        SELECT e.thread_id AS thread_id,
               COUNT(*) AS message_count,
               SUM(CASE WHEN e.direction = 'inbound' THEN 1 ELSE 0 END) AS inbound_count,
               SUM(CASE WHEN e.direction = 'outbound' THEN 1 ELSE 0 END) AS outbound_count,
               SUM(CASE WHEN e.direction = 'inbound' AND COALESCE(e.is_read, 0) = 0 THEN 1 ELSE 0 END) AS unread_count,
               SUM(CASE WHEN e.has_attachment = 1 THEN 1 ELSE 0 END) AS attachment_count,
               SUM((SELECT COUNT(*) FROM action_items ai WHERE ai.email_id = e.id AND ai.status = 'pending')) AS pending_action_count,
               MAX(e.date) AS last_date,
               CASE MAX(${LEVEL_RANK_SQL}) WHEN 3 THEN 'P0' WHEN 2 THEN 'P1' WHEN 1 THEN 'P2' ELSE NULL END AS highest_level
          FROM emails e
          JOIN qualified q ON q.thread_id = e.thread_id
          LEFT JOIN ${LEVEL_SUBQUERY} c ON c.email_id = e.id
         GROUP BY e.thread_id
      ) t
      JOIN emails a ON a.id = (
        SELECT ax.id FROM emails ax
         WHERE ax.thread_id = t.thread_id
         ORDER BY ax.date DESC, ax.id DESC
         LIMIT 1
      )
     ORDER BY t.last_date DESC, t.thread_id DESC
     LIMIT ?
  `).all(...params, limit + 1);

  // One row past the page is how the limit itself reports truncation. Threads
  // aggregate over the whole set and cannot be resumed, so without this a
  // caller had no way to tell a complete answer from the first `limit` topics
  // — and "which topics are still open" is exactly the question that must not
  // come back quietly short.
  const hasMore = rows.length > limit;
  const visible = hasMore ? rows.slice(0, limit) : rows;

  return {
    count: visible.length,
    has_more: hasMore,
    results: visible.map((row) => applyProjection(row, projection)),
  };
}
