/**
 * Rebuild the knowledge index -- a maintenance job, and only a maintenance job.
 *
 * The index is derived data, so rebuilding it has to be safe to do while the
 * product is running and obvious when it is not. Three things make it so.
 *
 * It refuses to start unless maintenance mode is asked for by name. A rebuild
 * rewrites every entry's terms, and nobody should be able to trigger that from
 * a stray command line without having said what they are doing.
 *
 * It streams. Entries are read in batches ordered by id with a cursor, so
 * memory stays flat no matter how much knowledge exists; at no point are all
 * the bodies in the process at once.
 *
 * And it adds nothing. The rebuild writes rows into `knowledge_terms` and
 * stamps `knowledge_entries.index_version`. It does not create an FTS table, a
 * shadow table or an `index_meta` sidecar, because each of those would make
 * the table count a thing that drifts upward every time somebody needs a
 * feature -- and a count that drifts is not a count.
 */
import { KnowledgeError } from "../../src/knowledge/errors.js";
import { createTermService } from "../../src/knowledge/terms.js";
import { TOKENIZER_VERSION } from "../../src/knowledge/tokenizer.js";

function countTables(db) {
  return db.prepare(
    "SELECT COUNT(*) AS total FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  ).get().total;
}

export function rebuildIndex({ db, batchSize = 100, onBatch = null } = {}) {
  if (!db) throw new TypeError("rebuild needs a database");
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new TypeError("rebuild batch size must be a positive integer");
  }

  const index = createTermService({ db });
  const tablesBefore = countTables(db);
  const startedAt = Date.now();
  let entries = 0;
  let tokens = 0;
  let cursor = "";

  for (;;) {
    const batch = db.prepare(
      "SELECT entry_id FROM knowledge_entries WHERE entry_id > ? ORDER BY entry_id ASC LIMIT ?",
    ).all(cursor, batchSize);
    if (batch.length === 0) break;
    for (const row of batch) {
      cursor = row.entry_id;
      entries += 1;
      tokens += index.rebuildEntry(row.entry_id).tokens;
    }
    if (typeof onBatch === "function") onBatch(batch.length);
  }

  return Object.freeze({
    entries,
    tokens,
    bytes: index.stats().token_bytes,
    elapsed_ms: Date.now() - startedAt,
    tables_before: tablesBefore,
    tables_after: countTables(db),
  });
}

/**
 * Check the index against the entries it claims to describe.
 *
 * Run after a rebuild, this is what turns "the command finished" into "the
 * index is correct": every entry stamped with this tokenizer version, and no
 * term row still pointing at a revision the entry has moved past.
 */
export function verifyIndex({ db, tokenizerVersion = TOKENIZER_VERSION } = {}) {
  if (!db) throw new TypeError("verify needs a database");
  const mismatched = db.prepare(
    "SELECT entry_id FROM knowledge_entries WHERE index_version <> ? ORDER BY entry_id",
  ).all(tokenizerVersion).map((row) => row.entry_id);
  const staleTerms = db.prepare(
    `SELECT DISTINCT t.entry_id, t.revision_id FROM knowledge_terms AS t
       JOIN knowledge_entries AS e ON e.entry_id = t.entry_id
      WHERE t.revision_id <> e.current_revision_id
      ORDER BY t.entry_id, t.revision_id`,
  ).all().map((row) => ({ entry_id: row.entry_id, revision_id: row.revision_id }));
  return Object.freeze({
    ok: mismatched.length === 0 && staleTerms.length === 0,
    mismatched_entries: Object.freeze(mismatched),
    stale_terms: Object.freeze(staleTerms),
  });
}

/**
 * The command. Maintenance mode is not a default; it has to be asked for.
 */
export function reindexMain({ db, argv = [], batchSize, onBatch } = {}) {
  const args = Array.isArray(argv) ? argv : [];
  if (!args.includes("--maintenance") || !args.includes("--reindex")) {
    throw new KnowledgeError("INVALID_ARGUMENT");
  }
  return rebuildIndex({ db, batchSize, onBatch });
}
