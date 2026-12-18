import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { migrationDefinitions } from "../src/db/migrations/definitions.js";
import { safeMigrationDiagnostic } from "../src/db/migrations/diagnostics.js";
import { runMigrationsUnlocked } from "../src/db/migrations/runner.js";
import { safeKnowledgeError } from "../src/services/knowledge-requests.js";
import { safeTopicError } from "../src/services/topic-requests.js";

const DIRECT_MIGRATION_ID = "015-direct-knowledge-foundation";
const HASH = (letter) => `sha256:${letter.repeat(64)}`;

function definitionsThrough(id) {
  const definitions = migrationDefinitions();
  const index = definitions.findIndex((definition) => definition.id === id);
  assert.notEqual(index, -1, `missing ${id} migration`);
  return definitions.slice(0, index + 1);
}

function seedLegacyKnowledge(db) {
  const timestamp = "2026-09-05T00:00:00.000Z";
  db.prepare(`INSERT INTO workspace_sources
    (source_id, source_kind, version, lifecycle_state, sensitivity, created_at, updated_at)
    VALUES (?, 'email', 1, 'active', 'normal', ?, ?)`)
    .run("src_legacy", timestamp, timestamp);
  db.prepare(`INSERT INTO workspace_resources
    (resource_id, version, kind, storage_class, object_hash, object_key, media_type, size, sensitivity, availability, lifecycle_state, created_at, updated_at)
    VALUES (?, 1, 'email', 'database_native', ?, NULL, 'message/rfc822', 10, 'normal', 'available', 'active', ?, ?)`)
    .run("res_legacy", HASH("r"), timestamp, timestamp);
  db.prepare(`INSERT INTO source_versions
    (source_version_id, source_id, version_no, canonical_hash, canonicalization_version, content_resource_id, verification_state, availability, captured_at, created_at)
    VALUES (?, ?, 1, ?, 1, ?, 'verified', 'available', ?, ?)`)
    .run("sv_legacy", "src_legacy", HASH("s"), "res_legacy", timestamp, timestamp);
  db.prepare(`INSERT INTO evidence_refs
    (evidence_id, source_id, source_version_id, resource_id, locator_type, locator_json, source_hash, display_excerpt, sensitivity, availability, created_by, created_at)
    VALUES (?, ?, ?, ?, 'message_header', '{}', ?, 'legacy excerpt', 'normal', 'available', 'fixture', ?)`)
    .run("ev_legacy", "src_legacy", "sv_legacy", "res_legacy", HASH("e"), timestamp);
  db.prepare(`INSERT INTO knowledge_entries
    (entry_id, version, kind, identity_key, sensitivity, status, current_revision_id, created_at, updated_at)
    VALUES (?, 2, 'fact', ?, 'normal', 'active', ?, ?, ?)`)
    .run("ke_legacy", "legacy.identity", "kr_legacy", timestamp, timestamp);
  db.prepare(`INSERT INTO knowledge_revisions
    (revision_id, entry_id, revision_no, content_hash, title, claim, context, implications_json, facts_json, created_by, created_at)
    VALUES (?, ?, 1, ?, 'Legacy title', 'Legacy claim', 'Legacy context', '[]', '{}', 'candidate', ?)`)
    .run("kr_legacy", "ke_legacy", HASH("k"), timestamp);
  db.prepare("INSERT INTO knowledge_evidence (revision_id, evidence_id) VALUES (?, ?)")
    .run("kr_legacy", "ev_legacy");
  db.prepare(`INSERT INTO knowledge_candidate_batches
    (candidate_batch_id, fingerprint, pipeline, proposal_schema_version, expected_count, status, created_at, updated_at)
    VALUES (?, ?, 'manual', 1, 1, 'succeeded', ?, ?)`)
    .run("kb_legacy", HASH("b"), timestamp, timestamp);
  db.prepare(`INSERT INTO knowledge_candidates
    (candidate_id, candidate_batch_id, fingerprint, version, pipeline, operation, target_entry_id, proposal_schema_version, proposal_json, status, created_at, updated_at)
    VALUES (?, ?, ?, 1, 'manual', 'append_revision', ?, 1, '{}', 'accepted', ?, ?)`)
    .run("kc_legacy", "kb_legacy", HASH("c"), "ke_legacy", timestamp, timestamp);
  db.prepare("INSERT INTO candidate_evidence (candidate_id, evidence_id) VALUES (?, ?)")
    .run("kc_legacy", "ev_legacy");
  db.prepare(`INSERT INTO workspace_events
    (event_id, event_type, aggregate_type, aggregate_id, payload_hash, payload_json, actor, created_at)
    VALUES (?, 'knowledge_revision_created', 'knowledge', ?, ?, '{}', 'candidate', ?)`)
    .run("evt_legacy", "ke_legacy", HASH("t"), timestamp);
}

function tableColumns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
}

test("Direct Knowledge migration preserves legacy rows and enables analysis/source refs", () => {
  const db = createDatabase(":memory:");
  runMigrationsUnlocked(db, { appVersion: "2.1.0", definitions: definitionsThrough("014-agent-situations") });
  seedLegacyKnowledge(db);

  const before = {
    entry: db.prepare("SELECT * FROM knowledge_entries WHERE entry_id = 'ke_legacy'").get(),
    revision: db.prepare("SELECT * FROM knowledge_revisions WHERE revision_id = 'kr_legacy'").get(),
    knowledgeEvidence: db.prepare("SELECT * FROM knowledge_evidence WHERE revision_id = 'kr_legacy'").get(),
    candidate: db.prepare("SELECT target_entry_id, status FROM knowledge_candidates WHERE candidate_id = 'kc_legacy'").get(),
    candidateEvidence: db.prepare("SELECT * FROM candidate_evidence WHERE candidate_id = 'kc_legacy'").get(),
    event: db.prepare("SELECT * FROM workspace_events WHERE event_id = 'evt_legacy'").get(),
  };

  const result = runMigrationsUnlocked(db, { appVersion: "2.1.0", definitions: definitionsThrough(DIRECT_MIGRATION_ID) });
  assert.deepEqual(result.applied_ids, [DIRECT_MIGRATION_ID]);
  assert.deepEqual(db.prepare("SELECT * FROM knowledge_entries WHERE entry_id = 'ke_legacy'").get(), before.entry);
  assert.deepEqual(db.prepare("SELECT * FROM knowledge_revisions WHERE revision_id = 'kr_legacy'").get(), Object.assign(Object.create(null), before.revision, {
    body_markdown: null,
    paragraphs_json: null,
  }));
  assert.deepEqual(db.prepare("SELECT * FROM knowledge_evidence WHERE revision_id = 'kr_legacy'").get(), before.knowledgeEvidence);
  assert.deepEqual(db.prepare("SELECT target_entry_id, status FROM knowledge_candidates WHERE candidate_id = 'kc_legacy'").get(), before.candidate);
  assert.deepEqual(db.prepare("SELECT * FROM candidate_evidence WHERE candidate_id = 'kc_legacy'").get(), before.candidateEvidence);
  assert.deepEqual(db.prepare("SELECT * FROM workspace_events WHERE event_id = 'evt_legacy'").get(), before.event);

  assert.deepEqual(tableColumns(db, "knowledge_revisions"), [
    "revision_id", "entry_id", "revision_no", "content_hash", "title", "claim", "context",
    "implications_json", "facts_json", "created_by", "created_at", "body_markdown", "paragraphs_json",
  ]);
  assert.deepEqual(tableColumns(db, "knowledge_revision_sources"), [
    "revision_id", "source_type", "stable_id", "fingerprint", "excerpt", "source_state", "source_version_id", "evidence_id", "created_at",
  ]);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_revision_sources'").get().count, 1);
  for (const index of ["idx_knowledge_revision_sources_revision", "idx_knowledge_revision_sources_stable"]) {
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND name = ?").get(index).count, 1);
  }
  for (const trigger of [
    "workspace_knowledge_revisions_immutable_update",
    "workspace_knowledge_revisions_immutable_delete",
    "knowledge_revision_sources_immutable_update",
    "knowledge_revision_sources_immutable_delete",
  ]) {
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger).count, 1);
  }
  assert.equal(db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");

  assert.doesNotThrow(() => db.prepare(`INSERT INTO knowledge_entries
    (entry_id, version, kind, sensitivity, status, created_at, updated_at)
    VALUES ('ke_analysis', 1, 'analysis', 'normal', 'active', '2026-09-05T00:00:00.000Z', '2026-09-05T00:00:00.000Z')`).run());
  assert.doesNotThrow(() => db.prepare(`INSERT INTO knowledge_revision_sources
    (revision_id, source_type, stable_id, fingerprint, excerpt, source_state, created_at)
    VALUES ('kr_legacy', 'email', 'api-mid-1', ?, 'quoted', 'reference_resolved', '2026-09-05T00:00:00.000Z')`).run(HASH("d")));
  assert.throws(
    () => db.prepare(`INSERT INTO knowledge_revision_sources
      (revision_id, source_type, stable_id, fingerprint, source_state, created_at)
      VALUES ('kr_legacy', 'email', 'api-mid-1', ?, 'reference_resolved', '2026-09-05T00:00:00.000Z')`).run(HASH("e")),
    /UNIQUE constraint failed/,
  );
  assert.throws(
    () => db.prepare("UPDATE knowledge_revision_sources SET excerpt = 'changed' WHERE revision_id = 'kr_legacy'").run(),
    /KNOWLEDGE_REVISION_SOURCE_IMMUTABLE/,
  );
  assert.throws(
    () => db.prepare("DELETE FROM knowledge_revision_sources WHERE revision_id = 'kr_legacy'").run(),
    /KNOWLEDGE_REVISION_SOURCE_IMMUTABLE/,
  );
  assert.throws(
    () => db.prepare("UPDATE knowledge_revisions SET title = 'changed' WHERE revision_id = 'kr_legacy'").run(),
    /KNOWLEDGE_REVISION_IMMUTABLE/,
  );
  assert.throws(
    () => db.prepare("DELETE FROM knowledge_revisions WHERE revision_id = 'kr_legacy'").run(),
    /KNOWLEDGE_REVISION_IMMUTABLE/,
  );
  for (const [eventId, eventType] of [["evt_direct_created", "knowledge_direct_created"], ["evt_direct_updated", "knowledge_direct_updated"]]) {
    assert.doesNotThrow(() => db.prepare(`INSERT INTO workspace_events
      (event_id, event_type, aggregate_type, aggregate_id, payload_hash, payload_json, actor, created_at)
      VALUES (?, ?, 'knowledge', 'ke_analysis', ?, '{}', 'agent', '2026-09-05T00:01:00.000Z')`).run(eventId, eventType, HASH("z")));
  }
  assert.throws(
    () => db.prepare("UPDATE workspace_events SET actor = 'changed' WHERE event_id = 'evt_legacy'").run(),
    /WORKSPACE_EVENT_IMMUTABLE/,
  );
  db.close();
});

test("Direct Knowledge migration is a zero-side-effect no-op when repeated", () => {
  const db = createDatabase(":memory:");
  const definitions = migrationDefinitions();
  const first = runMigrationsUnlocked(db, { appVersion: "2.1.0", definitions });
  const snapshot = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
  const sourceCount = db.prepare("SELECT COUNT(*) AS count FROM knowledge_revision_sources").get().count;
  const second = runMigrationsUnlocked(db, { appVersion: "2.1.0", definitions });
  assert.equal(first.applied_ids.includes(DIRECT_MIGRATION_ID), true);
  assert.deepEqual(second.applied_ids, []);
  assert.deepEqual(second.side_effects, []);
  assert.deepEqual(db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all(), snapshot);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM knowledge_revision_sources").get().count, sourceCount);
  db.close();
});

test("Direct Knowledge migration rejects a pre-existing malformed source table and rolls back 015", () => {
  const db = createDatabase(":memory:");
  runMigrationsUnlocked(db, { appVersion: "2.1.0", definitions: definitionsThrough("014-agent-situations") });
  db.exec(`
    CREATE TABLE knowledge_revision_sources (
      revision_id TEXT,
      source_type TEXT,
      stable_id TEXT,
      fingerprint TEXT,
      excerpt TEXT,
      source_state TEXT,
      source_version_id TEXT,
      evidence_id TEXT,
      created_at TEXT
    );
  `);
  const beforeSchema = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
  const malformedSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_revision_sources'").get().sql;

  let error;
  assert.throws(() => {
    try {
      runMigrationsUnlocked(db, { appVersion: "2.1.0", definitions: migrationDefinitions() });
    } catch (caught) {
      error = caught;
      throw caught;
    }
  }, /Migration verification failed: 015-direct-knowledge-foundation/);
  assert.ok(error);
  assert.equal(error.code, "MIGRATION_VERIFY_FAILED");
  assert.equal(error.migrationId, DIRECT_MIGRATION_ID);
  assert.match(JSON.stringify(error.verification), /knowledge_revision_sources/);
  assert.deepEqual(
    db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all(),
    beforeSchema,
  );
  assert.equal(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_revision_sources'").get().sql, malformedSql);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE id = ?").get(DIRECT_MIGRATION_ID).count, 0);
  for (const table of [
    "knowledge_entries_legacy",
    "knowledge_revisions_legacy",
    "knowledge_evidence_legacy",
    "knowledge_revision_sources_next",
    "workspace_events_next",
  ]) {
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = ?").get(table).count, 0);
  }
  db.close();
});

test("Direct Knowledge migration failure rolls back table rebuilds and keeps foreign keys enabled", () => {
  const db = createDatabase(":memory:");
  runMigrationsUnlocked(db, { appVersion: "2.1.0", definitions: definitionsThrough("014-agent-situations") });
  seedLegacyKnowledge(db);
  db.exec("PRAGMA foreign_keys = OFF");
  db.prepare("INSERT INTO knowledge_evidence (revision_id, evidence_id) VALUES ('kr_orphan', 'ev_legacy')").run();
  db.exec("PRAGMA foreign_keys = ON");

  assert.throws(
    () => runMigrationsUnlocked(db, { appVersion: "2.1.0", definitions: migrationDefinitions() }),
    /FOREIGN KEY constraint failed/,
  );
  assert.equal(db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_entries'").get().count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_entries_legacy'").get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_revision_sources'").get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE id = ?").get(DIRECT_MIGRATION_ID).count, 0);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_list(knowledge_revisions)").all().map((row) => row.table), ["knowledge_entries"]);
  db.close();
});

test("a schema this build does not know reaches the caller as a usable diagnosis", () => {
  // The shape a user actually hits: the install is ahead of the binary, so the
  // database carries a migration id the running build cannot name. Every
  // command that opens the database refuses, which is correct — and which used
  // to arrive as "knowledge command failed", telling the reader nothing about
  // which of the two sides is out of date.
  const db = createDatabase(":memory:");
  runMigrationsUnlocked(db, { appVersion: "1.17.10" });
  db.prepare(
    "INSERT INTO schema_migrations (id, applied_at, checksum, app_version) VALUES (?, ?, ?, ?)",
  ).run("099-migration-from-the-future", "2026-10-01T00:00:00.000Z", "sha256:deadbeef", "9.9.9");

  let thrown = null;
  try {
    runMigrationsUnlocked(db, { appVersion: "1.17.10" });
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, "an unknown migration must stop the command");
  assert.equal(thrown.code, "UNKNOWN_MIGRATION");
  assert.equal(thrown.migrationId, "099-migration-from-the-future");

  // What crosses the sanitizer boundary is a fixed sentence and a fixed action.
  for (const sanitize of [safeKnowledgeError, safeTopicError]) {
    const safe = sanitize(thrown);
    assert.equal(safe.code, "UNKNOWN_MIGRATION");
    assert.equal(safe.nextAction, "INSPECT_MIGRATION_STATE");
    assert.equal(safe.retryable, false);
    assert.equal(
      safe.message,
      "Database schema is newer than this build understands",
    );
  }

  // The id, the checksum and the SQL stay behind. A receipt is a document an
  // agent may echo, and "099-migration-from-the-future" is the one string that
  // would let it guess at a repair.
  const serialised = JSON.stringify({
    knowledge: safeKnowledgeError(thrown),
    topic: safeTopicError(thrown),
  });
  for (const leak of ["099-migration-from-the-future", "deadbeef", "schema_migrations", "SELECT", "INSERT"]) {
    assert.ok(!serialised.includes(leak), `diagnostic leaked ${leak}: ${serialised}`);
  }

  // Nothing was written while refusing.
  assert.equal(
    db.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE id = ?")
      .get("099-migration-from-the-future").count,
    1,
    "the unknown row is left exactly as found",
  );
  db.close();
});

test("the migration diagnostic whitelist is explicit and does not widen by shape", () => {
  // A code that merely looks like a domain error must not become a diagnosis.
  assert.equal(safeMigrationDiagnostic({ code: "KNOWLEDGE_COMMAND_FAILED" }), null);
  assert.equal(safeMigrationDiagnostic(new Error("no code")), null);
  assert.equal(safeMigrationDiagnostic(null), null);
  // A checksum mismatch is a different problem with a different remedy, and is
  // listed rather than swept in with the unknown case.
  const mismatch = safeMigrationDiagnostic({ code: "MIGRATION_CHECKSUM_MISMATCH" });
  assert.equal(mismatch.code, "MIGRATION_CHECKSUM_MISMATCH");
  assert.equal(mismatch.message, "Database migration history does not match this build");
  // Nothing here runs a repair: both actions are read-only inspections.
  assert.equal(mismatch.nextAction, "INSPECT_MIGRATION_STATE");
  assert.equal(mismatch.retryable, false);
});
