/**
 * Phase E: build the search index from the current active revisions.
 *
 * The index is derived data, so the migration rebuilds it instead of copying
 * it: the legacy `workspace_index_documents` rows are archived by the transform
 * and nothing here reads them. What gets written is one entry's terms for the
 * revision that entry is currently at, which is the whole of R05 and the only
 * shape the schema accepts -- the `v2_terms_current_only` trigger refuses terms
 * for anything else.
 *
 * That trigger is also why the status rule is written down twice on purpose.
 * Only `active` entries get terms; a draft, archived, merged or quarantined
 * entry gets an *empty* term set and a current version stamp, which is how the
 * schema says "deliberately not searchable" rather than "somebody forgot this
 * one". Anything else would either abort on insert or leave an entry that the
 * verifier counts as unindexed forever.
 *
 * The step is offline, but it still refuses to run over a database holding a
 * running maintenance operation, and it re-counts the baseline tables at the
 * end: a rebuild that quietly recreated a shadow FTS table would make the
 * 51-table claim false while still reporting success. The count is the baseline
 * bucket only, so a migrated database that carried `oab_contacts` across is
 * still counted as 51 ordinary tables.
 */
import { SCHEMA_V2_TABLE_COUNT, v2TableCounts } from "../db/schema-v2.js";
import { createTermService } from "../knowledge/terms.js";
import { TOKENIZER_VERSION } from "../knowledge/tokenizer.js";
import { MigrationError } from "./errors.js";

export const INDEX_REPORT_FILE = "index-report.json";

/** Statuses whose entries are not searchable knowledge. */
export const UNSEARCHABLE_STATUSES = Object.freeze(["draft", "archived", "merged", "quarantined"]);

/**
 * The three ways an index can be wrong, asked of the database itself.
 *
 * Not "the command finished": every entry stamped with this tokenizer version,
 * no term row pointing at a revision the entry has moved past, and no term at
 * all belonging to an entry that is not searchable.
 */
export function verifyKnowledgeIndex({ db, tokenizerVersion = TOKENIZER_VERSION } = {}) {
  if (!db) throw new TypeError("verifyKnowledgeIndex needs a database");
  const mismatched = db.prepare(
    "SELECT entry_id FROM knowledge_entries WHERE index_version <> ? ORDER BY entry_id",
  ).all(tokenizerVersion).map((row) => row.entry_id);
  const stale = db.prepare(
    `SELECT DISTINCT t.entry_id, t.revision_id
       FROM knowledge_terms AS t
       JOIN knowledge_entries AS e ON e.entry_id = t.entry_id
      WHERE t.revision_id <> e.current_revision_id
      ORDER BY t.entry_id, t.revision_id`,
  ).all().map((row) => ({ entry_id: row.entry_id, revision_id: row.revision_id }));
  const unsearchable = db.prepare(
    `SELECT COUNT(*) AS total
       FROM knowledge_terms AS t
       JOIN knowledge_entries AS e ON e.entry_id = t.entry_id
      WHERE e.status <> 'active'`,
  ).get().total;
  return Object.freeze({
    ok: mismatched.length === 0 && stale.length === 0 && Number(unsearchable) === 0,
    tokenizer_version: tokenizerVersion,
    mismatched_entries: Object.freeze(mismatched),
    stale_terms: Object.freeze(stale),
    unsearchable_terms: Number(unsearchable),
  });
}

/**
 * Rebuild every entry's terms from the revision it is currently at.
 *
 * Entries stream in batches ordered by id, so memory stays flat no matter how
 * much knowledge exists. Re-running is idempotent: an active entry's terms are
 * replaced, and an unsearchable entry stays empty.
 */
export function buildKnowledgeIndex({ db, batchSize = 200, onBatch = null } = {}) {
  if (!db) throw new TypeError("buildKnowledgeIndex needs a database");
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new TypeError("buildKnowledgeIndex batch size must be a positive integer");
  }

  const tableCountsBefore = v2TableCounts(db);
  const tablesBefore = tableCountsBefore.baseline.length;
  if (tablesBefore !== SCHEMA_V2_TABLE_COUNT) {
    throw new MigrationError("IMPORT_ROW_INVALID", null, {
      reason: "staging_table_count",
      expected: SCHEMA_V2_TABLE_COUNT,
      actual: tablesBefore,
      auxiliary_tables: tableCountsBefore.auxiliary,
    });
  }
  const running = db.prepare(
    "SELECT COUNT(*) AS total FROM workspace_operations WHERE status = 'running'",
  ).get().total;
  if (Number(running) > 0) {
    throw new MigrationError("IMPORT_ROW_INVALID", null, { reason: "operation_running", operations: Number(running) });
  }
  const operationsBefore = db.prepare("SELECT COUNT(*) AS total FROM workspace_operations").get().total;

  const index = createTermService({ db });
  const startedAt = Date.now();
  let cursor = "";
  let entries = 0;
  let active = 0;
  let unsearchable = 0;
  let tokens = 0;

  for (;;) {
    const batch = db.prepare(
      "SELECT entry_id, status FROM knowledge_entries WHERE entry_id > ? ORDER BY entry_id ASC LIMIT ?",
    ).all(cursor, batchSize);
    if (batch.length === 0) break;
    for (const row of batch) {
      cursor = row.entry_id;
      entries += 1;
      if (row.status === "active") {
        tokens += index.indexEntry(row.entry_id).tokens;
        active += 1;
        continue;
      }
      // The trigger `v2_terms_current_only` admits terms only for active
      // entries, so a non-searchable entry is emptied and stamped in one
      // transaction instead of being handed to the writer above.
      db.transaction(() => {
        index.removeEntry(row.entry_id);
        db.prepare("UPDATE knowledge_entries SET index_version = ? WHERE entry_id = ?")
          .run(TOKENIZER_VERSION, row.entry_id);
      })();
      unsearchable += 1;
    }
    if (typeof onBatch === "function") onBatch(batch.length);
  }

  const verify = verifyKnowledgeIndex({ db });
  const tableCountsAfter = v2TableCounts(db);
  const tablesAfter = tableCountsAfter.baseline.length;
  const operationsAfter = db.prepare("SELECT COUNT(*) AS total FROM workspace_operations").get().total;
  const stats = index.stats();
  if (verify.ok !== true) {
    throw new MigrationError("IMPORT_ROW_INVALID", null, { reason: "index_verification", verify });
  }
  if (tablesAfter !== tablesBefore) {
    throw new MigrationError("IMPORT_ROW_INVALID", null, { reason: "table_count_drift", before: tablesBefore, after: tablesAfter });
  }
  if (Number(operationsAfter) !== Number(operationsBefore)) {
    throw new MigrationError("IMPORT_ROW_INVALID", null, {
      reason: "operations_changed",
      before: Number(operationsBefore),
      after: Number(operationsAfter),
    });
  }

  return Object.freeze({
    entries,
    active,
    unsearchable,
    tokens,
    terms: stats.terms,
    distinct_tokens: stats.distinct_tokens,
    token_bytes: stats.token_bytes,
    tokenizer_version: TOKENIZER_VERSION,
    operations: Number(operationsAfter),
    tables_before: tablesBefore,
    tables_after: tablesAfter,
    auxiliary_tables: tableCountsAfter.auxiliary,
    elapsed_ms: Date.now() - startedAt,
    verify,
  });
}
