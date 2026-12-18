import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { migrationDefinitions } from "../src/db/migrations/definitions.js";
import { runMigrationsUnlocked } from "../src/db/migrations/runner.js";

const MIGRATION_ID = "017-office-contexts";

function definitionsThrough(id) {
  const definitions = migrationDefinitions();
  const index = definitions.findIndex((definition) => definition.id === id);
  assert.notEqual(index, -1, `missing ${id} migration`);
  return definitions.slice(0, index + 1);
}

function schemaObjects(db) {
  return db.prepare(`
    SELECT type, name, sql
      FROM sqlite_master
     WHERE name NOT LIKE 'sqlite_%'
     ORDER BY type, name
  `).all();
}

test("017 creates append-only Context tables without rebuilding legacy mail", () => {
  const db = createDatabase(":memory:");
  runMigrationsUnlocked(db, { appVersion: "2.3.0", definitions: definitionsThrough("016-mail-drafts") });
  db.prepare("INSERT INTO emails (subject, message_id) VALUES (?, ?)").run("保留的旧邮件", "legacy-context-mail");
  const beforeEmail = db.prepare("SELECT * FROM emails WHERE message_id = ?").get("legacy-context-mail");
  db.exec(`
    CREATE INDEX idx_test_workspace_events_preserved ON workspace_events(created_at, event_id);
    CREATE TRIGGER test_workspace_events_preserved
    BEFORE INSERT ON workspace_events
    BEGIN
      SELECT CASE WHEN NEW.event_id IS NULL THEN RAISE(ABORT, 'TEST_WORKSPACE_EVENT_GUARD') END;
    END;
  `);
  const workspaceObjectsBefore = db.prepare(`
    SELECT type, name, sql FROM sqlite_master
    WHERE name IN ('workspace_events', 'idx_workspace_events_aggregate', 'idx_test_workspace_events_preserved', 'workspace_events_immutable_update', 'workspace_events_immutable_delete', 'test_workspace_events_preserved')
    ORDER BY type, name
  `).all();

  const result = runMigrationsUnlocked(db, { appVersion: "2.3.0", definitions: migrationDefinitions() });
  assert.equal(result.applied_ids[0], MIGRATION_ID);
  assert.equal(result.applied_ids.includes("018-pipeline-observability"), true);
  assert.deepEqual(db.prepare("SELECT * FROM emails WHERE message_id = ?").get("legacy-context-mail"), beforeEmail);

  for (const table of ["office_contexts", "context_situations", "context_knowledge", "context_events", "context_audit_events"]) {
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = ?").get(table).count, 1);
  }
  for (const index of [
    "idx_office_contexts_status_updated",
    "idx_context_situations_situation",
    "idx_context_knowledge_entry",
    "idx_context_events_context_created",
    "idx_context_audit_events_aggregate",
    "idx_context_audit_events_created",
  ]) {
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND name = ?").get(index).count, 1);
  }
  for (const trigger of [
    "context_events_immutable_update",
    "context_events_immutable_delete",
    "context_audit_events_immutable_update",
    "context_audit_events_immutable_delete",
  ]) {
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(trigger).count, 1);
  }
  assert.deepEqual(db.prepare(`
    SELECT type, name, sql FROM sqlite_master
    WHERE name IN ('workspace_events', 'idx_workspace_events_aggregate', 'idx_test_workspace_events_preserved', 'workspace_events_immutable_update', 'workspace_events_immutable_delete', 'test_workspace_events_preserved')
    ORDER BY type, name
  `).all(), workspaceObjectsBefore);
  const workspaceEventsSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_events'").get().sql;
  assert.equal(workspaceEventsSql.includes("context_created"), false);
  assert.equal(workspaceEventsSql.includes("context_situation_linked"), false);

  const contextId = "ctx_abcdefghijklmnopqrstuvwxyz";
  const eventId = "ce_abcdefghijklmnopqrstuvwxyz";
  db.prepare(`INSERT INTO office_contexts
    (context_id, version, kind, title, summary, status, created_at, updated_at)
    VALUES (?, 1, 'project', '迁移验收', '', 'active', ?, ?)`)
    .run(contextId, "2026-09-05T00:00:00.000Z", "2026-09-05T00:00:00.000Z");
  db.prepare(`INSERT INTO context_events
    (event_id, context_id, version, event_type, actor, reason, created_at)
    VALUES (?, ?, 1, 'created', 'test', NULL, ?)`)
    .run(eventId, contextId, "2026-09-05T00:00:00.000Z");
  assert.throws(
    () => db.prepare("UPDATE context_events SET actor = 'changed' WHERE event_id = ?").run(eventId),
    /CONTEXT_EVENT_IMMUTABLE/,
  );
  assert.throws(
    () => db.prepare("DELETE FROM context_events WHERE event_id = ?").run(eventId),
    /CONTEXT_EVENT_IMMUTABLE/,
  );
  const auditEventId = "evt_abcdefghijklmnopqrstuvwxyz";
  db.prepare(`INSERT INTO context_audit_events
    (event_id, event_type, aggregate_type, aggregate_id, payload_hash, payload_json, actor, created_at)
    VALUES (?, 'context_created', 'context', ?, 'sha256:${"b".repeat(64)}', '{"version":1}', 'test', ?)`)
    .run(auditEventId, contextId, "2026-09-05T00:00:00.000Z");
  assert.throws(
    () => db.prepare("UPDATE context_audit_events SET actor = 'changed' WHERE event_id = ?").run(auditEventId),
    /CONTEXT_AUDIT_EVENT_IMMUTABLE/,
  );
  assert.throws(
    () => db.prepare("DELETE FROM context_audit_events WHERE event_id = ?").run(auditEventId),
    /CONTEXT_AUDIT_EVENT_IMMUTABLE/,
  );
  assert.throws(
    () => db.prepare(`INSERT INTO context_audit_events
      (event_id, event_type, aggregate_type, aggregate_id, payload_hash, payload_json, actor, created_at)
      VALUES (?, 'workspace_event', 'context', ?, 'sha256:${"c".repeat(64)}', '{}', 'test', ?)`)
      .run("evt_bcdefghijklmnopqrstuvwxyz", contextId, "2026-09-05T00:00:00.000Z"),
    /CHECK constraint failed/,
  );
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  db.close();
});

test("017 is idempotent and preserves the schema snapshot on repeat", () => {
  const db = createDatabase(":memory:");
  const definitions = migrationDefinitions();
  const first = runMigrationsUnlocked(db, { appVersion: "2.3.0", definitions });
  const snapshot = schemaObjects(db);
  const second = runMigrationsUnlocked(db, { appVersion: "2.3.0", definitions });

  assert.equal(first.applied_ids.includes(MIGRATION_ID), true);
  assert.deepEqual(second.applied_ids, []);
  assert.deepEqual(second.side_effects, []);
  assert.deepEqual(schemaObjects(db), snapshot);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE id = ?").get(MIGRATION_ID).count, 1);
  db.close();
});
