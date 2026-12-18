import { isSearchIndexReady } from "../db/index.js";
import { compactSearchText, compactSqlExpression } from "./search-normalize.js";
import {
  DEFAULT_SEARCH_RANKING,
  fieldWeightSql,
  idfSql,
  recencySql,
  tfSaturationSql,
} from "./search-ranking.js";

const FTS_MIN_TOKEN_LENGTH = 3;
export const MAX_SEARCH_KEYWORD_LENGTH = 200;
export const SEARCH_KEYWORD_MODES = Object.freeze(["phrase", "all_words"]);

const FTS_FIELDS = Object.freeze([
  ["sender", 1],
  ["subject", 2],
  ["body", 3],
  ["attachment_names", 4],
  ["attachment_summaries", 5],
]);

const LIKE_FIELDS = Object.freeze([
  { priority: 1, source: "emails", id: "id", columns: [compactSqlExpression("from_name"), compactSqlExpression("from_addr")] },
  { priority: 2, source: "emails", id: "id", columns: [compactSqlExpression("subject")] },
  { priority: 3, source: "emails", id: "id", columns: [compactSqlExpression("text_body")] },
  { priority: 4, source: "attachments", id: "email_id", columns: [compactSqlExpression("attachments.filename")] },
  { priority: 5, source: "attachments", id: "email_id", columns: [compactSqlExpression("attachments.content_summary")] },
]);

function ftsMatchCtes(candidateSql, ranking, havingSql = "") {
  return `
    email_search_candidates AS (
      ${candidateSql}
    ),
    email_search_matches AS (
      SELECT
        email_id,
        MIN(match_priority) AS match_priority,
        SUM(${fieldWeightSql("match_priority", ranking)} * term_weight) AS match_score
      FROM email_search_candidates
      GROUP BY email_id
      ${havingSql}
    )`;
}

/**
 * The LIKE fallback used to report a flat match_score of 0.0, so a
 * two-character CJK query — the most common shape in a Chinese enterprise
 * mailbox — carried no relevance signal at all and collapsed to "matched some
 * field, then newest first". It now derives a real BM25-shaped score from the
 * term frequency it already has to compute plus the document frequency the
 * candidate set makes free.
 */
function likeMatchCtes(candidateSql, ranking, groupByExtra = "", joinDf = "d.match_priority = h.match_priority", havingSql = "") {
  return `
    email_search_candidates AS (
      ${candidateSql}
    ),
    email_field_hits AS (
      SELECT email_id, ${groupByExtra} match_priority, SUM(term_freq) AS term_freq
      FROM email_search_candidates
      GROUP BY email_id, ${groupByExtra} match_priority
    ),
    search_field_df AS (
      SELECT ${groupByExtra} match_priority, COUNT(*) AS doc_freq
      FROM email_field_hits
      GROUP BY ${groupByExtra} match_priority
    ),
    email_search_matches AS (
      SELECT
        h.email_id,
        MIN(h.match_priority) AS match_priority,
        SUM(
          ${fieldWeightSql("h.match_priority", ranking)}
          * ${tfSaturationSql("h.term_freq", ranking)}
          * ${idfSql("d.doc_freq")}
        ) AS match_score
      FROM email_field_hits h
      JOIN search_field_df d ON ${joinDf}
      GROUP BY h.email_id
      ${havingSql}
    )`;
}

function searchPlanResult(mode, ctes, params, { alias, matchAlias, matchMode, tokens, degraded, ranking, reference }) {
  const emailIdSql = alias ? `${alias}.id` : "id";
  const dateSql = alias ? `${alias}.date` : "date";
  // `reference` is the recency clock. A keyset page passes the instant frozen
  // on page 1 so the ranking does not drift mid-sequence; see recencySql.
  return {
    mode,
    ctes,
    params,
    predicate: `${emailIdSql} IN (WITH ${ctes} SELECT email_id FROM email_search_matches)`,
    join: `JOIN email_search_matches ${matchAlias} ON ${matchAlias}.email_id = ${emailIdSql}`,
    leftJoin: `LEFT JOIN email_search_matches ${matchAlias} ON ${matchAlias}.email_id = ${emailIdSql}`,
    orderBy: `${matchAlias}.match_score * ${recencySql(dateSql, ranking, reference)} DESC`,
    rankScoreSql: `${matchAlias}.match_score * ${recencySql(dateSql, ranking, reference)}`,
    prioritySql: `${matchAlias}.match_priority`,
    scoreSql: `${matchAlias}.match_score`,
    matchMode,
    tokens,
    degraded,
  };
}

function ftsBranch(column, priority, tokenIndexSql) {
  return `
    SELECT rowid AS email_id, ${tokenIndexSql} AS token_index, ${priority} AS match_priority,
           -bm25(emails_fts) AS term_weight
    FROM emails_fts WHERE ${column} MATCH ?`;
}

function phraseFtsCandidates() {
  return FTS_FIELDS
    .map(([column, priority]) => ftsBranch(column, priority, "NULL"))
    .join("\n    UNION ALL\n    ");
}

function escapeLikePattern(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

function likeTermFreqSql(columns, termLength) {
  const parts = columns.map((column) => `(LENGTH(${column}) - LENGTH(REPLACE(${column}, ?, '')))`);
  return `((${parts.join(" + ")}) / ${Math.max(1, termLength)})`;
}

function phraseLikeCandidates(term) {
  const termLength = Array.from(term).length;
  const pattern = `%${escapeLikePattern(term)}%`;
  const selects = [];
  const params = [];
  for (const field of LIKE_FIELDS) {
    selects.push(`
      SELECT ${field.id} AS email_id, NULL AS token_index, ${field.priority} AS match_priority,
             ${likeTermFreqSql(field.columns, termLength)} AS term_freq
      FROM ${field.source}
      WHERE ${field.columns.map((column) => `${column} LIKE ? ESCAPE '\\'`).join(" OR ")}`);
    for (const _ of field.columns) params.push(term);
    for (const _ of field.columns) params.push(pattern);
  }
  return { sql: selects.join("\n    UNION ALL\n    "), params };
}

function allWordsCandidates(tokens, { fts }) {
  const selects = [];
  const params = [];
  tokens.forEach((token, tokenIndex) => {
    FTS_FIELDS.forEach(([column, priority]) => {
      if (fts) {
        selects.push(ftsBranch(column, priority, String(tokenIndex)));
        params.push(`"${token.replace(/"/g, '""')}"`);
        return;
      }
      const field = LIKE_FIELDS.find((candidate) => candidate.priority === priority);
      const pattern = `%${escapeLikePattern(token)}%`;
      const termLength = Array.from(token).length;
      selects.push(`
        SELECT ${field.id} AS email_id, ${tokenIndex} AS token_index, ${priority} AS match_priority,
               ${likeTermFreqSql(field.columns, termLength)} AS term_freq
        FROM ${field.source}
        WHERE ${field.columns.map((column) => `${column} LIKE ? ESCAPE '\\'`).join(" OR ")}`);
      for (const _ of field.columns) params.push(token);
      for (const _ of field.columns) params.push(pattern);
    });
  });
  return { sql: selects.join("\n    UNION ALL\n    "), params };
}

function allWordsLikeCtes(tokens, ranking) {
  return likeMatchCtes(
    allWordsCandidates(tokens, { fts: false }).sql,
    ranking,
    "token_index,",
    "d.token_index = h.token_index AND d.match_priority = h.match_priority",
    `HAVING COUNT(DISTINCT h.token_index) = ${tokens.length}`,
  );
}

export function normalizeSearchKeyword(value) {
  const keyword = String(value ?? "").trim();
  if (Array.from(keyword).length > MAX_SEARCH_KEYWORD_LENGTH) {
    const error = new Error(`Search keyword must be at most ${MAX_SEARCH_KEYWORD_LENGTH} characters`);
    error.statusCode = 400;
    error.code = "INVALID_SEARCH_QUERY";
    throw error;
  }
  return keyword;
}

export function buildKeywordSearchPlan(
  db,
  keyword,
  {
    alias = "e",
    matchAlias = "email_search_match",
    forceLike = false,
    matchMode = "phrase",
    ranking = DEFAULT_SEARCH_RANKING,
    reference = undefined,
  } = {},
) {
  if (!SEARCH_KEYWORD_MODES.includes(matchMode)) {
    const error = new Error(`Unsupported search keyword mode: ${matchMode}`);
    error.statusCode = 400;
    error.code = "INVALID_SEARCH_QUERY";
    throw error;
  }
  const compact = compactSearchText(keyword);
  const tokens = [...new Set(keyword.split(/\s+/).map(compactSearchText).filter(Boolean))];
  const indexReady = isSearchIndexReady(db);

  if (matchMode === "all_words" && tokens.length > 1) {
    const likePlan = (degraded) => {
      const candidate = allWordsCandidates(tokens, { fts: false });
      return searchPlanResult("like", allWordsLikeCtes(tokens, ranking), candidate.params, {
        alias,
        matchAlias,
        matchMode,
        tokens,
        degraded,
        ranking,
        reference,
      });
    };
    const allTokensFtsEligible = tokens.every((token) => Array.from(token).length >= FTS_MIN_TOKEN_LENGTH);
    if (!forceLike && allTokensFtsEligible && indexReady) {
      const candidate = allWordsCandidates(tokens, { fts: true });
      try {
        tokens.forEach((token) => {
          db.prepare("SELECT rowid FROM emails_fts WHERE emails_fts MATCH ? LIMIT 1").get(`"${token.replace(/"/g, '""')}"`);
        });
        return searchPlanResult(
          "fts",
          ftsMatchCtes(candidate.sql, ranking, `HAVING COUNT(DISTINCT token_index) = ${tokens.length}`),
          candidate.params,
          { alias, matchAlias, matchMode, tokens, degraded: false, ranking, reference },
        );
      } catch {
        return likePlan(true);
      }
    }
    return likePlan(forceLike || !indexReady);
  }

  const canUseFts = !forceLike
    && Array.from(compact).length >= FTS_MIN_TOKEN_LENGTH
    && indexReady;

  if (canUseFts) {
    const ftsQuery = `"${compact.replace(/"/g, '""')}"`;
    try {
      db.prepare("SELECT rowid FROM emails_fts WHERE emails_fts MATCH ? LIMIT 1").get(ftsQuery);
      return searchPlanResult("fts", ftsMatchCtes(phraseFtsCandidates(), ranking), Array(5).fill(ftsQuery), {
        alias,
        matchAlias,
        matchMode,
        tokens: [compact],
        degraded: false,
        ranking,
        reference,
      });
    } catch {
      // Fall through to the parameterized LIKE plan.
    }
  }

  const candidate = phraseLikeCandidates(compact);
  return searchPlanResult("like", likeMatchCtes(candidate.sql, ranking), candidate.params, {
    alias,
    matchAlias,
    matchMode,
    tokens: [compact],
    degraded: forceLike || !indexReady,
    ranking,
    reference,
  });
}
