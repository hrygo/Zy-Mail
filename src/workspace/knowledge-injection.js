/**
 * Deciding what may enter an execution context.
 *
 * A context pack, an agent's working context and the daily digest all used to
 * answer "what does this context know" separately. They drifted: one filtered
 * by status, one did not, and a caller comparing the two saw two different
 * answers to the same question. The acceptance rule here is that they cannot
 * drift, because there is only one implementation and the others call it.
 *
 * What that one implementation says is worth stating plainly.
 *
 * Live knowledge is injected. Merged knowledge is not injected as itself --
 * it is a pointer, and following it is how a stale context link still finds
 * the answer. Archived, expired and quarantined knowledge is not injected,
 * because injecting it would put something a person retired in front of an
 * agent about to act. But it is *counted*, not deleted: a context that knows
 * about three retired entries should be able to say so, because "this context
 * has no history" and "this context's history is hidden from you" are very
 * different situations and only one of them is true.
 *
 * Knowledge the caller is not cleared for is dropped without a trace. It is
 * not counted separately from knowledge that does not exist, because a count
 * that moves when an unauthorised entry is linked is a way to learn that the
 * entry exists.
 *
 * Preparing a context writes nothing and fetches nothing remotely. A reader
 * that can cause a write is a reader that can be made to write, and one that
 * reaches the network is one whose latency and failure belong to whoever asked
 * a question. Missing sources are reported as warnings, because a claim whose
 * evidence cannot be opened should say so at the point of use rather than be
 * quietly presented as though it were intact.
 */
import { authorizeRead } from "../knowledge/policy.js";

const MAX_MERGE_CHAIN = 8;
const LIVE_STATUSES = Object.freeze(["active", "draft"]);
const DEFAULT_MAX_ENTRIES = 20;
const HARD_MAX_ENTRIES = 50;
const DEFAULT_MAX_CHARS = 20_000;

function parseJson(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function createKnowledgeInjection({ db, clock = () => new Date() } = {}) {
  if (!db) throw new TypeError("knowledge injection requires a database");
  const now = () => (typeof clock === "function" ? clock() : clock);

  function readable(principal, entry) {
    try {
      authorizeRead(principal, { scope_id: entry.scope_id, sensitivity: entry.sensitivity });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Follow a merged entry to where its content lives now.
   *
   * Bounded for the same reason the merge itself is: a chain nobody can check
   * by reading is not a destination. A dead end is reported as a dead end
   * rather than resolved to a guess.
   */
  function followMerge(entry) {
    let cursor = entry;
    for (let hop = 0; hop <= MAX_MERGE_CHAIN; hop += 1) {
      if (LIVE_STATUSES.includes(cursor.status)) return { target: cursor, depth: hop };
      const next = cursor.merged_into_id ?? null;
      if (next === null) return { target: null, depth: hop };
      const row = db.prepare(
        "SELECT entry_id, scope_id, status, sensitivity, merged_into_id, current_revision_id, version, kind, updated_at"
          + " FROM knowledge_entries WHERE entry_id = ?",
      ).get(next);
      if (!row) return { target: null, depth: hop };
      cursor = row;
    }
    return { target: null, depth: MAX_MERGE_CHAIN + 1 };
  }

  function summaryOf(entry, revision) {
    return {
      entry_id: entry.entry_id,
      revision_id: entry.current_revision_id,
      version: entry.version,
      kind: entry.kind,
      status: entry.status,
      sensitivity: entry.sensitivity,
      title: revision.title,
      claim: revision.claim,
      updated_at: entry.updated_at,
    };
  }

  /**
   * Report the citations of one injected entry that can no longer be opened.
   * This is the whole reason a context pack is allowed to carry warnings.
   */
  function sourceWarnings(entryId, warnings) {
    const revision = db.prepare(
      "SELECT citations_json FROM knowledge_revisions WHERE entry_id = ?"
        + " AND revision_id = (SELECT current_revision_id FROM knowledge_entries WHERE entry_id = ?)",
    ).get(entryId, entryId);
    const citations = parseJson(revision?.citations_json, []);
    let missing = 0;
    let unverifiable = 0;
    for (const citation of citations) {
      if (!citation?.source_version_id) continue;
      const source = db.prepare(
        "SELECT verification FROM knowledge_sources WHERE source_version_id = ?",
      ).get(citation.source_version_id);
      if (!source || source.verification === "missing") missing += 1;
      else if (source.verification === "unverifiable") unverifiable += 1;
    }
    if (unverifiable > 0) {
      warnings.push(`${entryId}: ${unverifiable} cited source(s) no longer match what was cited.`);
    }
    if (missing > 0) {
      warnings.push(`${entryId}: ${missing} cited source(s) could not be resolved.`);
    }
  }

  /**
   * Assemble what may be injected.
   *
   * Read-only by construction: every statement below is a SELECT, and nothing
   * here reaches the network.
   */
  function inject({
    principal,
    scope_id: scopeId,
    entry_ids: entryIds,
    max_entries: maxEntries = DEFAULT_MAX_ENTRIES,
    max_chars: maxChars = DEFAULT_MAX_CHARS,
    include_expired: includeExpired = false,
  } = {}) {
    const requested = Array.isArray(entryIds) ? entryIds : [];
    const entryCap = Math.min(
      Number.isSafeInteger(maxEntries) ? maxEntries : DEFAULT_MAX_ENTRIES,
      HARD_MAX_ENTRIES,
    );
    const charCap = Math.max(0, Number.isSafeInteger(maxChars) ? maxChars : DEFAULT_MAX_CHARS);
    const at = now().toISOString();

    const injected = [];
    const redirects = [];
    const warnings = [];
    const withheld = { archived: 0, expired: 0, quarantined: 0, redirect: 0, not_visible: 0 };
    const seen = new Set();
    let returnedChars = 0;
    let budgetLimited = false;

    for (const entryId of requested) {
      if (seen.has(entryId)) continue;
      seen.add(entryId);

      const row = db.prepare(
        "SELECT entry_id, scope_id, kind, status, sensitivity, current_revision_id, version,"
          + " merged_into_id, updated_at, review_due_at, valid_until"
          + " FROM knowledge_entries WHERE entry_id = ?",
      ).get(entryId);
      // Absent and unauthorised are the same answer on purpose.
      if (!row || row.scope_id !== scopeId || !readable(principal, row)) {
        withheld.not_visible += 1;
        continue;
      }

      if (row.status === "merged") {
        const followed = followMerge(row);
        if (!followed.target) {
          withheld.archived += 1;
          continue;
        }
        if (!readable(principal, followed.target)) {
          withheld.not_visible += 1;
          continue;
        }
        withheld.redirect += 1;
        redirects.push({
          from_entry_id: row.entry_id,
          into_entry_id: followed.target.entry_id,
          depth: followed.depth,
        });
        if (seen.has(followed.target.entry_id)) continue;
        seen.add(followed.target.entry_id);
        emit(followed.target);
        continue;
      }

      if (row.status === "archived") {
        withheld.archived += 1;
        continue;
      }
      if (row.status === "quarantined") {
        withheld.quarantined += 1;
        continue;
      }
      if (!includeExpired && row.valid_until && row.valid_until <= at) {
        withheld.expired += 1;
        continue;
      }
      emit(row);
    }

    function emit(entry) {
      if (injected.length >= entryCap) {
        budgetLimited = true;
        return false;
      }
      const revision = db.prepare(
        "SELECT title, claim FROM knowledge_revisions WHERE entry_id = ? AND revision_id = ?",
      ).get(entry.entry_id, entry.current_revision_id);
      if (!revision) return false;
      const size = revision.title.length + revision.claim.length;
      if (returnedChars + size > charCap) {
        budgetLimited = true;
        return false;
      }
      returnedChars += size;
      injected.push(summaryOf(entry, revision));
      sourceWarnings(entry.entry_id, warnings);
      return true;
    }

    return {
      schema_version: 2,
      injected,
      injected_count: injected.length,
      redirects,
      withheld,
      returned_chars: returnedChars,
      coverage: budgetLimited ? "budget_limited" : "complete",
      warnings,
    };
  }

  return Object.freeze({ inject });
}
