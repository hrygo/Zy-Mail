/**
 * Terms belong to one entry and one current revision.
 *
 * That sentence is the whole of R05. The old index kept an entry's terms for
 * every revision it had ever had, so a search for wording that had been
 * deleted months ago still returned the entry -- and an agent, seeing the
 * title, reasonably concluded the knowledge still said it. Here indexing one
 * entry deletes its previous terms and inserts the current revision's in the
 * same transaction, so there is no window in which both are true and no path
 * by which history answers a present-tense question.
 *
 * Two refusals matter as much as the writing. Indexing a revision that is not
 * the entry's current one is refused, because that is the other half of the
 * same bug. Indexing an archived entry is refused, because an archived entry
 * is not searchable knowledge and indexing it would make it so again.
 *
 * And when the index cannot answer -- a different tokenizer version, or a
 * rebuild in progress -- it says so. The alternative, quietly reading every
 * body to answer the query, is both slow and a lie about what the index is
 * for.
 */
import { KnowledgeError } from "./errors.js";
import { TOKENIZER_VERSION, tokenizeText } from "./tokenizer.js";

/**
 * Only an active entry is searchable knowledge.
 *
 * `draft` used to be in this list, and that was wrong twice over: the DDL
 * trigger `v2_terms_current_only` admits terms only for `status = 'active'`,
 * so indexing a draft collided with it and made the create fail outright; and
 * the migration contract keeps undecided candidates as drafts precisely so
 * they do not answer questions yet. A draft keeps zero terms and a current
 * version stamp, which reads as "deliberately unsearchable" rather than as an
 * entry whose index somebody forgot.
 */
const INDEXABLE_STATUSES = Object.freeze(["active"]);

function parseDocument(documentJson) {
  try {
    const parsed = JSON.parse(documentJson);
    return Array.isArray(parsed?.blocks) ? parsed.blocks : [];
  } catch {
    return [];
  }
}

function tokensForField(text) {
  return new Map(tokenizeText(text).map((entry) => [entry.token, entry.tf]));
}

export function createTermService({ db, tokenizerVersion = TOKENIZER_VERSION } = {}) {
  if (!db) throw new TypeError("term service needs a database");

  const entryById = (entryId) => db.prepare(
    "SELECT entry_id, status, current_revision_id, index_version FROM knowledge_entries WHERE entry_id = ?",
  ).get(entryId) ?? null;

  const revisionById = (entryId, revisionId) => db.prepare(
    "SELECT revision_id, title, claim, document_json FROM knowledge_revisions WHERE entry_id = ? AND revision_id = ?",
  ).get(entryId, revisionId) ?? null;

  /**
   * Is a rebuild holding the database?
   *
   * The maintenance operation is the lock. It lives in a table both processes
   * can see, survives a crash as a stale running row a person can clear, and
   * needs no second locking scheme for one job.
   */
  function maintenanceActive() {
    return Boolean(db.prepare(
      "SELECT 1 AS held FROM workspace_operations WHERE kind = 'maintenance' AND status = 'running' LIMIT 1",
    ).get());
  }

  function assertWritable() {
    if (maintenanceActive()) {
      throw new KnowledgeError("INDEX_UNAVAILABLE");
    }
  }

  /** What a caller is allowed to conclude about this entry's index. */
  function entryState(entryId) {
    const entry = entryById(entryId);
    const maintenance = maintenanceActive();
    if (!entry) return Object.freeze({ entry_id: entryId, status: "absent", index_version: null, maintenance });
    let status = "current";
    if (entry.index_version !== tokenizerVersion) {
      status = entry.index_version === 0 ? "unindexed" : "unavailable";
    }
    return Object.freeze({
      entry_id: entry.entry_id,
      status,
      index_version: entry.index_version,
      maintenance,
    });
  }

  /**
   * Write one entry's terms, replacing whatever was there.
   *
   * Delete and insert share a transaction with the version stamp, so a reader
   * never sees an entry marked current against terms that are not its own.
   */
  function writeTerms(entry, revision) {
    const body = parseDocument(revision.document_json).map((block) => block?.text ?? "").join("\n");
    const fields = [
      ["title", tokensForField(revision.title)],
      ["claim", tokensForField(revision.claim)],
      ["body", tokensForField(body)],
    ];
    const rows = fields.flatMap(([field, counts]) =>
      [...counts.entries()].map(([token, tf]) => [token, entry.entry_id, revision.revision_id, field, tf]));
    // Insert in primary-key order. `knowledge_terms` is a WITHOUT ROWID table
    // keyed by (token, entry_id, field), so token order is leaf order; on a
    // multi-million-row index, inserting in input order touches a different
    // leaf page per row and the write cost grows with the store. Sorting the
    // batch keeps the same statements while walking the tree forward.
    rows.sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
    db.transaction(() => {
      db.prepare("DELETE FROM knowledge_terms WHERE entry_id = ?").run(entry.entry_id);
      // One statement per entry rather than one per token: a 4 KiB Chinese
      // entry is ~350 tokens, and 350 single-row inserts inside the write
      // transaction is most of the write cost. The batch is chunked so the
      // bound-parameter count stays far below SQLite's limit.
      const BATCH = 100;
      for (let start = 0; start < rows.length; start += BATCH) {
        const chunk = rows.slice(start, start + BATCH);
        const values = chunk.map(() => "(?, ?, ?, ?, ?)").join(", ");
        db.prepare(
          `INSERT INTO knowledge_terms (token, entry_id, revision_id, field, tf) VALUES ${values}`,
        ).run(...chunk.flat());
      }
      db.prepare("UPDATE knowledge_entries SET index_version = ? WHERE entry_id = ?").run(tokenizerVersion, entry.entry_id);
    })();
    return Object.freeze({ entry_id: entry.entry_id, revision_id: revision.revision_id, tokens: rows.length });
  }

  /**
   * Index one entry from the revision it is currently at.
   *
   * Refuses anything that is not searchable knowledge -- an archived entry and
   * a draft both land here. The write path is the caller that has to make the
   * distinction: a create that asks for a draft goes through `rebuildEntry`,
   * which stamps the entry as unindexed on purpose instead of failing.
   */
  function indexEntry(entryId, revisionId) {
    assertWritable();
    const entry = entryById(entryId);
    if (!entry) throw new KnowledgeError("OBJECT_NOT_AVAILABLE", { details: { entry_id: entryId } });
    if (!INDEXABLE_STATUSES.includes(entry.status)) throw new KnowledgeError("INVALID_ARGUMENT");
    if (revisionId !== undefined && revisionId !== null && revisionId !== entry.current_revision_id) {
      throw new KnowledgeError("REVISION_CONFLICT", {
        details: { entry_id: entryId, current_revision_id: entry.current_revision_id },
      });
    }
    const revision = revisionById(entryId, entry.current_revision_id);
    if (!revision) throw new KnowledgeError("OBJECT_NOT_AVAILABLE", { details: { entry_id: entryId } });
    return writeTerms(entry, revision);
  }

  /**
   * Rebuild one entry, whatever state it is in.
   *
   * No maintenance guard: this is the maintenance itself. An entry that is no
   * longer searchable keeps an empty term set and a current version stamp, so
   * it reads as deliberately unsearchable rather than as an entry whose index
   * somebody forgot.
   */
  function rebuildEntry(entryId) {
    const entry = entryById(entryId);
    if (!entry) return Object.freeze({ entry_id: entryId, skipped: true, tokens: 0 });
    if (!INDEXABLE_STATUSES.includes(entry.status)) {
      db.transaction(() => {
        db.prepare("DELETE FROM knowledge_terms WHERE entry_id = ?").run(entry.entry_id);
        db.prepare("UPDATE knowledge_entries SET index_version = ? WHERE entry_id = ?").run(tokenizerVersion, entry.entry_id);
      })();
      return Object.freeze({ entry_id: entryId, skipped: true, tokens: 0 });
    }
    const revision = revisionById(entryId, entry.current_revision_id);
    if (!revision) return Object.freeze({ entry_id: entryId, skipped: true, tokens: 0 });
    return writeTerms(entry, revision);
  }

  function removeEntry(entryId) {
    return db.prepare("DELETE FROM knowledge_terms WHERE entry_id = ?").run(entryId).changes;
  }

  function tokensFor(entryId) {
    return db.prepare(
      "SELECT token, entry_id, revision_id, field, tf FROM knowledge_terms WHERE entry_id = ? ORDER BY field, token",
    ).all(entryId);
  }

  /**
   * Which entries carry this token.
   *
   * `requireCurrent` is what keeps a stale index out of an answer: an entry
   * whose terms were built by another tokenizer version is skipped rather than
   * returned with a caveat nobody would read.
   */
  function lookup(token, { requireCurrent = false, limit = 50, fields = null } = {}) {
    if (typeof token !== "string" || token.length === 0) return [];
    const placeholders = INDEXABLE_STATUSES.map(() => "?").join(", ");
    const params = [token, ...INDEXABLE_STATUSES];
    let sql = `SELECT t.token, t.entry_id, t.revision_id, t.field, t.tf
                 FROM knowledge_terms AS t
                 JOIN knowledge_entries AS e ON e.entry_id = t.entry_id
                WHERE t.token = ? AND e.status IN (${placeholders})`;
    if (Array.isArray(fields) && fields.length > 0) {
      sql += ` AND t.field IN (${fields.map(() => "?").join(", ")})`;
      params.push(...fields);
    }
    if (requireCurrent) {
      sql += " AND e.index_version = ?";
      params.push(tokenizerVersion);
    }
    sql += " ORDER BY t.entry_id ASC, t.field ASC LIMIT ?";
    params.push(limit);
    return db.prepare(sql).all(...params);
  }

  /** What the index costs: rows, distinct keys and the bytes they occupy. */
  function stats() {
    const row = db.prepare(
      `SELECT COUNT(*) AS terms, COUNT(DISTINCT token) AS distinct_tokens,
              COALESCE(SUM(LENGTH(token)), 0) AS token_bytes,
              COUNT(DISTINCT entry_id) AS entries
         FROM knowledge_terms`,
    ).get();
    return Object.freeze({
      terms: row.terms,
      distinct_tokens: row.distinct_tokens,
      token_bytes: row.token_bytes,
      entries: row.entries,
      tokenizer_version: tokenizerVersion,
    });
  }

  return Object.freeze({
    indexEntry,
    rebuildEntry,
    removeEntry,
    tokensFor,
    lookup,
    entryState,
    stats,
    maintenanceActive,
  });
}
