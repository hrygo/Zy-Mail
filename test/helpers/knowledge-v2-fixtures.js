/**
 * Knowledge entries for the consumer tests that are not about writing.
 *
 * Epoch 2 replaced the hand-written knowledge rows with a shape that owes a
 * `scope_id`, a `document_json`/`state_json` pair and a revision hash. The
 * suites below read counts, links and titles out of those tables -- a context
 * digest, a context pack bound, a topic link -- and the entry only has to be a
 * row the shipping schema accepts. Inserting it here, with the columns and
 * CHECK constraints the schema actually has, keeps the fixture honest about the
 * shape without pretending to exercise the write service.
 *
 * A test that needs the entry to be *findable* (search, recall, export) must
 * write it through `createWriteService` instead: an entry without its search
 * terms and projection rows is a row the product cannot produce, and a fixture
 * that skipped them would pass while the read path it claims to test stays
 * untested.
 */
import { createDatabase } from "../../src/db/driver.js";
import { createSchemaV2 } from "../../src/db/schema-v2.js";

export const KNOWLEDGE_SCOPE_ID = "personal";

/** An in-memory database at the shipping epoch. */
export function createKnowledgeTestDb({ appVersion = "test" } = {}) {
  const db = createDatabase(":memory:");
  createSchemaV2(db, { appVersion });
  return db;
}

/**
 * The document a revision must carry: `schema_version` 1 and a block array.
 *
 * `texts` become paragraphs, so a consumer that reads the body sees the words
 * the test wrote rather than a placeholder.
 */
export function documentBlocks(...texts) {
  return {
    schema_version: 1,
    blocks: texts.map((text, index) => ({
      id: `bk_${index + 1}`,
      kind: "paragraph",
      text,
      citation_ids: [],
    })),
  };
}

/**
 * Insert one entry and its current revision with the columns epoch 2 defines.
 *
 * `entry_id` and `revision_id` stay the caller's, so a test that links the
 * entry into a context, a situation or a topic keeps naming the same row.
 */
export function insertKnowledgeEntry(db, {
  entry_id,
  revision_id,
  kind = "analysis",
  title = "分析标题",
  claim = "结论",
  texts = [claim],
  sensitivity = "normal",
  status = "active",
  created_at = "2026-09-01T00:00:00.000Z",
  updated_at = created_at,
  revision_created_at = created_at,
  created_by = "agent:test",
} = {}) {
  if (!entry_id || !revision_id) {
    throw new Error("insertKnowledgeEntry needs both entry_id and revision_id");
  }
  // Both rows in one transaction: the entry's foreign key to its current
  // revision is declared `DEFERRABLE INITIALLY DEFERRED`, so it is checked at
  // commit -- and an entry cannot honestly be written before the revision it
  // names exists.
  db.transaction(() => {
    db.prepare(`
      INSERT INTO knowledge_entries
        (entry_id, scope_id, kind, identity_key, status, sensitivity, current_revision_id,
         version, index_version, created_at, updated_at)
      VALUES (?, ?, ?, NULL, ?, ?, ?, 1, 0, ?, ?)
    `).run(entry_id, KNOWLEDGE_SCOPE_ID, kind, status, sensitivity, revision_id, created_at, updated_at);
    db.prepare(`
      INSERT INTO knowledge_revisions
        (revision_id, entry_id, revision_no, parent_revision_id, action, title, claim,
         document_json, citations_json, state_json, content_hash, revision_hash, created_by, created_at)
      VALUES (?, ?, 1, NULL, 'create', ?, ?, ?, '[]', ?, ?, ?, ?, ?)
    `).run(
      revision_id,
      entry_id,
      title,
      claim,
      JSON.stringify(documentBlocks(...texts)),
      JSON.stringify({ kind, sensitivity, status }),
      `sha256:${"d".repeat(64)}`,
      `sha256:${"e".repeat(64)}`,
      created_by,
      revision_created_at,
    );
  })();
  return { entry_id, revision_id };
}
