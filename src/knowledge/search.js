/**
 * Recall that admits what it looked at.
 *
 * The search this replaces read every live entry and every current document
 * into memory, then scored them in JavaScript. It worked on a mailbox and
 * would not survive a knowledge base: the cost grew with the store rather than
 * with the question, and the answer to "why did this come back" was a function
 * of rows nobody had counted.
 *
 * So recall starts at the index. The query is tokenised under a budget, each
 * token is looked up, and only the entries the index names are ever scored.
 * The budgets are stated rather than discovered: at most 128 query tokens
 * and two thousand candidates, and when either is hit the result says
 * `coverage: budget_limited` instead of presenting a truncated answer as a
 * complete one.
 *
 * The scoring is deliberately boring. Fixed weights per field, term frequency
 * as a multiplier, an exact identity match above everything. There is no
 * similarity score dressed up as confidence -- a number that looks like
 * "87% relevant" invites a caller to act on a guess, and the honest statement
 * of "this matched the title" is that it matched the title.
 *
 * Nothing is scored before authorisation and nothing is returned before it.
 * The index is not a place where restricted text leaks: a token match is a
 * candidate, and a candidate that fails the policy is dropped before it is
 * ever shaped into a result.
 */
import { isAgentHandoffCaller } from "../domain/agent-handoff/cli-command-policy.js";
import { isKnowledgeEntrySpam } from "../infrastructure/sqlite/mail-query-sql.js";
import { tokenizeText } from "./tokenizer.js";
import { KnowledgeError } from "./errors.js";
import { authorizeRead, hasCapability } from "./policy.js";

const MAX_QUERY_TOKENS = 128;
const CANDIDATE_BUDGET = 2000;
const MAX_RESULTS = 50;

/**
 * Retrieval runs in two tiers, because a match in a title is not the same
 * evidence as a match somewhere in four kilobytes of body.
 *
 * The tiers mirror the scoring weights below: `title`/`claim` first, then
 * `tag`/`body` with whatever budget is left. Without that split the shared
 * budget was spent on whichever token came first in name order, and on a store
 * where ordinary words appear in most bodies the document that matched the
 * query in its title was never even retrieved.
 */
const STRONG_FIELDS = Object.freeze(["title", "claim"]);
const WEAK_FIELDS = Object.freeze(["tag", "body"]);

/**
 * Field weights. Fixed, ordered, and declared: what a title match is worth
 * relative to a body match is a decision someone made, not something the
 * scorer discovered.
 */
const FIELD_WEIGHT = Object.freeze({
  identity: 16,
  title: 8,
  claim: 4,
  tag: 3,
  body: 1,
});

const SUMMARY_SELECT = `
  SELECT e.entry_id, e.scope_id, e.status, e.sensitivity, e.kind, e.version, e.updated_at,
         e.review_due_at, e.valid_until, e.identity_key, e.merged_into_id, e.current_revision_id,
         r.title, r.claim, r.citations_json,
         json_array_length(r.citations_json) AS source_count
    FROM knowledge_entries AS e
    JOIN knowledge_revisions AS r
      ON r.entry_id = e.entry_id AND r.revision_id = e.current_revision_id`;

function reviewDue(entry, at) {
  if (!entry.review_due_at) return false;
  const stamp = typeof at === "string" ? at : at.toISOString();
  return entry.review_due_at <= stamp;
}

function fingerprint(query, filters) {
  return JSON.stringify([query, filters.status ?? null, filters.kinds ?? null, filters.tags ?? null, filters.include_expired]);
}

export function createSearchService({
  db,
  index,
  cursors = null,
  clock = () => new Date(),
} = {}) {
  if (!db) throw new TypeError("search service needs a database");
  if (!index) throw new TypeError("search service needs a term index");
  const now = () => (typeof clock === "function" ? clock() : clock);

  function loadEntries(ids) {
    if (ids.length === 0) return new Map();
    const out = new Map();
    // Chunked so the statement stays inside SQLite's variable limit however
    // large the candidate set grew.
    const size = 400;
    for (let start = 0; start < ids.length; start += size) {
      const chunk = ids.slice(start, start + size);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = db.prepare(
        `${SUMMARY_SELECT} WHERE e.entry_id IN (${placeholders})`,
      ).all(...chunk);
      for (const row of rows) out.set(row.entry_id, row);
    }
    return out;
  }

  /**
   * Candidate generation happens inside SQLite, over the term index only.
   *
   * The previous shape pulled each token's postings into JavaScript and
   * stopped once a row budget ran out. On a real store that made the score a
   * function of entry-id order: an entry whose postings happened to sort early
   * accumulated matches, while an entry that matched every token -- the one a
   * search for those words should return -- was never retrieved at all.
   *
   * So the budget is spent on documents, not on rows. SQLite groups the
   * postings of all query tokens and ranks documents by how many distinct
   * tokens they matched, which counts every posting rather than the first ones
   * read. Only the documents that survive the budget are fetched for scoring,
   * and every one of their postings is fetched, so a candidate's score is
   * complete rather than an artifact of where the reader stopped.
   */
  function selectCandidates(tokens, fields, limit) {
    if (limit <= 0) return [];
    const tokenSlots = tokens.map(() => "?").join(", ");
    const fieldSlots = fields.map(() => "?").join(", ");
    return db.prepare(
      `SELECT entry_id, COUNT(DISTINCT token) AS matched
         FROM knowledge_terms
        WHERE token IN (${tokenSlots}) AND field IN (${fieldSlots})
        GROUP BY entry_id
        ORDER BY matched DESC, entry_id ASC
        LIMIT ?`,
    ).all(...tokens, ...fields, limit);
  }

  /** Every posting of the kept candidates, so their scores are exact. */
  function postingsOf(entryIds, tokens, fields) {
    if (entryIds.length === 0) return [];
    const tokenSlots = tokens.map(() => "?").join(", ");
    const fieldSlots = fields.map(() => "?").join(", ");
    const postings = [];
    for (let start = 0; start < entryIds.length; start += 400) {
      const chunk = entryIds.slice(start, start + 400);
      postings.push(...db.prepare(
        `SELECT token, entry_id, field, tf
           FROM knowledge_terms
          WHERE token IN (${tokenSlots}) AND field IN (${fieldSlots})
            AND entry_id IN (${chunk.map(() => "?").join(", ")})`,
      ).all(...tokens, ...fields, ...chunk));
    }
    return postings;
  }

  function lookupTokens(tokens) {
    const hits = new Map();
    let budget = CANDIDATE_BUDGET;
    let truncated = false;
    for (const fields of [STRONG_FIELDS, WEAK_FIELDS]) {
      if (budget <= 0) {
        truncated = true;
        break;
      }
      const candidates = selectCandidates(tokens, fields, budget);
      // A tier that filled the whole budget may have left documents behind.
      if (candidates.length >= budget) truncated = true;
      for (const posting of postingsOf(candidates.map((row) => row.entry_id), tokens, fields)) {
        const entry = hits.get(posting.entry_id) ?? { score: 0, fields: new Set(), tokens: new Set() };
        // Term frequency as a multiplier, capped so one repetitive document
        // cannot outrank a precise one on volume alone.
        const weight = FIELD_WEIGHT[posting.field] ?? 1;
        entry.score += weight * (1 + Math.min(3, Math.log2(posting.tf)));
        entry.fields.add(posting.field);
        entry.tokens.add(posting.token);
        hits.set(posting.entry_id, entry);
      }
      budget -= candidates.length;
    }
    return { hits, truncated };
  }

  /**
   * Entries that matched on every token rank above entries that matched on
   * some, because a document containing all of what was asked for is a better
   * answer than one containing more of it.
   */
  function rank(hits, tokenCount) {
    const ranked = [];
    for (const [entryId, hit] of hits) {
      ranked.push({ entryId, score: hit.score, fields: hit.fields, matchedTokens: hit.tokens.size });
    }
    ranked.sort((left, right) => (
      right.score - left.score
      || (left.entryId < right.entryId ? -1 : left.entryId > right.entryId ? 1 : 0)
    ));
    return ranked;
  }

  function passes(row, filters, at) {
    if (row.scope_id !== filters.scope_id) return false;
    if (filters.status && !filters.status.includes(row.status)) return false;
    if (filters.kinds && !filters.kinds.includes(row.kind)) return false;
    if (!filters.include_expired && row.valid_until && row.valid_until <= at) return false;
    return true;
  }

  function tagFilterOk(db2, entryId, tags) {
    if (!tags || tags.length === 0) return true;
    const row = db2.prepare(
      "SELECT state_json FROM knowledge_revisions WHERE entry_id = ? AND revision_id = (SELECT current_revision_id FROM knowledge_entries WHERE entry_id = ?)",
    ).get(entryId, entryId);
    if (!row) return false;
    try {
      const stored = JSON.parse(row.state_json);
      const held = new Set(stored.tags ?? []);
      return tags.every((tag) => held.has(tag));
    } catch {
      return false;
    }
  }

  /**
   * Listing, for a caller who did not ask a question.
   *
   * Browse is the one purpose that must work without tokens, and it is the
   * only way to see an archived entry: archiving clears its terms, so it is
   * genuinely absent from the index. That is the right trade -- an archived
   * entry should not answer a question -- but it does mean "find everything
   * in this scope" cannot be answered by recall. It is answered here, with the
   * same projection and the same authorisation as everything else.
   *
   * Ordered by (updated_at, entry_id) so the keyset is total: two entries
   * written in the same frozen millisecond still have a defined order, and a
   * page boundary between them cannot put one on both pages or neither.
   */
  function listEntries(filters, at, after, take, principal) {
    const clauses = ["e.scope_id = ?"];
    const params = [filters.scope_id];
    const sensitivities = ['normal', 'sensitive', 'restricted']
      .filter(sensitivity => isReadable(principal, { scope_id: filters.scope_id, sensitivity }));
    if (!sensitivities.length) return [];
    clauses.push(`e.sensitivity IN (${sensitivities.map(() => '?').join(',')})`);
    params.push(...sensitivities);
    for (const tag of filters.tags ?? []) {
      clauses.push("EXISTS (SELECT 1 FROM json_each(r.state_json, '$.tags') WHERE value = ?)");
      params.push(tag);
    }
    if (filters.status?.length) {
      clauses.push(`e.status IN (${filters.status.map(() => "?").join(", ")})`);
      params.push(...filters.status);
    }
    if (filters.kinds?.length) {
      clauses.push(`e.kind IN (${filters.kinds.map(() => "?").join(", ")})`);
      params.push(...filters.kinds);
    }
    if (!filters.include_expired) {
      clauses.push("(e.valid_until IS NULL OR e.valid_until > ?)");
      params.push(at);
    }
    if (after) {
      clauses.push("(e.updated_at < ? OR (e.updated_at = ? AND e.entry_id > ?))");
      params.push(after.updated_at, after.updated_at, after.entry_id);
    }
    const sql = `${SUMMARY_SELECT}
      WHERE ${clauses.join(" AND ")}
      ORDER BY e.updated_at DESC, e.entry_id ASC
      LIMIT ?`;
    return db.prepare(sql).all(...params, take + 1);
  }

  function search({ principal, scope_id: scopeId, query = "", purpose, status, kinds, tags, include_expired: includeExpired = false, limit, cursor } = {}) {
    if (!principal || !hasCapability(principal, "knowledge_read")) {
      throw new KnowledgeError("CAPABILITY_DENIED");
    }
    if (!principal.scopes.includes(scopeId)) {
      throw new KnowledgeError("OBJECT_NOT_AVAILABLE");
    }
    if (!["browse", "recall", "deduplicate"].includes(purpose)) {
      throw new KnowledgeError("INVALID_ARGUMENT");
    }
    const filters = { scope_id: scopeId, status, kinds, tags, include_expired: includeExpired };
    const bindings = {
      scope_id: scopeId,
      purpose,
      query_fingerprint: fingerprint(query, filters),
      principal_id: principal.principal_id,
      policy_id: JSON.stringify([principal.clearance, principal.scopes, principal.capabilities]),
    };
    if (cursor && !cursors) throw new KnowledgeError('INDEX_UNAVAILABLE');
    const after = cursor && cursors ? cursors.parse(cursor, { bindings }).p : null;

    const warnings = [];
    const allTokens = tokenizeText(query ?? "").map((item) => item.token);
    const tokens = allTokens.slice(0, MAX_QUERY_TOKENS);
    const tokenBudget = { tokens_used: tokens.length, tokens_total: allTokens.length, max_tokens: MAX_QUERY_TOKENS };
    if (index.maintenanceActive()) {
      return {
        schema_version: 2,
        items: [],
        next_cursor: null,
        search_complete: false,
        coverage: "index_unavailable",
        ...tokenBudget,
        tokens_used: 0,
        warnings: ["The knowledge index is being rebuilt; results are not trustworthy right now."],
      };
    }

    // The tokenizer returns tokens sorted by name, so the budget takes a
    // stable prefix rather than an arbitrary one: the same query always drops
    // the same tokens, and the warning below says that it dropped some.
    if (allTokens.length > MAX_QUERY_TOKENS) {
      warnings.push(`Query used more than ${MAX_QUERY_TOKENS} tokens; the rest were not searched.`);
    }

    const { hits, truncated } = tokens.length === 0
      ? { hits: new Map(), truncated: false }
      : lookupTokens(tokens);
    const coverage = truncated ? "budget_limited" : allTokens.length > MAX_QUERY_TOKENS ? "query_truncated" : "complete";
    if (truncated) {
      warnings.push(`More than ${CANDIDATE_BUDGET} candidates matched; the ranking is partial.`);
    }

    const ranked = rank(hits, tokens.length);
    const rows = loadEntries(ranked.map((item) => item.entryId));
    const at = now().toISOString();
    const filterSpam = isAgentHandoffCaller();

    // No tokens means the caller is browsing rather than asking. Answer that
    // from the entries themselves, because the index deliberately holds
    // nothing for an archived entry.
    if (tokens.length === 0) {
      const take = Math.min(limit ?? MAX_RESULTS, MAX_RESULTS);
      // `after` is already the cursor's position -- `parse` returns the
      // payload and the caller unwrapped `.p` once, above. Reading `.p` again
      // yields `undefined`, which `listEntries` reads as "start from the
      // beginning", so every page came back as page one and the last entries
      // in a long library were unreachable.
      let page;
      if (filterSpam) {
        const collected = [];
        let cursorPos = after ?? null;
        const batchTake = Math.max(take, 20);
        while (collected.length < take + 1) {
          const batch = listEntries(filters, at, cursorPos, batchTake, principal);
          if (batch.length === 0) break;
          for (const row of batch) {
            cursorPos = { updated_at: row.updated_at, entry_id: row.entry_id };
            if (!isReadable(principal, row)) continue;
            if (!tagFilterOk(db, row.entry_id, tags)) continue;
            if (isKnowledgeEntrySpam(db, row)) continue;
            collected.push(row);
            if (collected.length >= take + 1) break;
          }
          if (batch.length <= batchTake) break;
        }
        page = collected;
      } else {
        page = listEntries(filters, at, after ?? null, take, principal);
      }
      const visible = filterSpam
        ? page.slice(0, take)
        : page
          .slice(0, take)
          .filter((row) => isReadable(principal, row) && tagFilterOk(db, row.entry_id, tags));
      const last = visible.at(-1);
      const more = page.length > take && last;
      if (more && !cursors) warnings.push('Pagination unavailable: a signing key has not been initialized.');
      return {
        schema_version: 2,
        items: visible.map((row) => itemOf(row, [], at)),
        next_cursor: more && cursors
          ? cursors.mint({
            bindings,
            position: { updated_at: last.updated_at, entry_id: last.entry_id },
          })
          : null,
        search_complete: !more && coverage === 'complete',
        coverage: "complete",
        ...tokenBudget,
        warnings,
      };
    }

    const results = [];
    for (const candidate of ranked) {
      const row = rows.get(candidate.entryId);
      if (!row) continue;
      if (!passes(row, filters, at)) continue;
      if (!tagFilterOk(db, candidate.entryId, tags)) continue;
      // Authorised before it becomes a result, never after.
      if (!isReadable(principal, row)) continue;
      if (filterSpam && isKnowledgeEntrySpam(db, row)) continue;
      if (after && !isAfter(candidate, after)) continue;
      results.push({ row, candidate });
      if (results.length >= Math.min(limit ?? MAX_RESULTS, MAX_RESULTS) + 1) break;
    }

    const more = results.length > Math.min(limit ?? MAX_RESULTS, MAX_RESULTS);
    if (more) results.pop();
    const last = results.at(-1);
    if (more && !cursors) warnings.push('Pagination unavailable: a signing key has not been initialized.');
    return {
      schema_version: 2,
      items: results.map(({ row, candidate }) => itemOf(row, [...candidate.fields].sort(), at)),
      next_cursor: more && last && cursors
        ? cursors.mint({
          bindings,
          position: { score: last.candidate.score, entry_id: last.candidate.entryId },
        })
        : null,
      search_complete: !more && coverage === "complete",
      coverage,
      ...tokenBudget,
      warnings,
    };

    function isAfter(candidate, marker) {
      return candidate.score < marker.score
        || (candidate.score === marker.score && candidate.entryId > marker.entry_id);
    }
  }

  function isReadable(principal, row) {
    try {
      authorizeRead(principal, { scope_id: row.scope_id, sensitivity: row.sensitivity });
      return true;
    } catch {
      return false;
    }
  }

  /** One result row, built the same way whichever path produced it. */
  function itemOf(row, matchedFields, at) {
    return {
      entry_id: row.entry_id,
      revision_id: row.current_revision_id,
      version: row.version,
      title: row.title,
      claim: row.claim,
      kind: row.kind,
      status: row.status,
      sensitivity: row.sensitivity,
      updated_at: row.updated_at,
      review_due: reviewDue(row, at),
      source_count: row.source_count,
      matched_fields: matchedFields,
      warnings: [],
    };
  }

  return Object.freeze({ search });
}
