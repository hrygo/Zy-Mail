import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { migrationDefinitions } from "../src/db/migrations/definitions.js";
import { runMigrationsUnlocked } from "../src/db/migrations/runner.js";

const AUDIT_MIGRATION_ID = "020-action-item-audit-durability";

test("020-action-item-audit-durability preserves events, drops the action_items cascade, and allows delete events", () => {
  const db = createDatabase(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");

  const beforeAudit = migrationDefinitions().filter((definition) => definition.id !== AUDIT_MIGRATION_ID);
  runMigrationsUnlocked(db, { appVersion: "1.13.0", definitions: beforeAudit });

  db.prepare(`
    INSERT INTO emails (id, message_id, subject, direction, date)
    VALUES (101, 'mid-101', 'Audit source', 'inbound', '2026-09-08 09:00:00')
  `).run();
  db.prepare(`
    INSERT INTO action_items (id, email_id, description, deadline, status, version)
    VALUES (1, 101, 'Keep history', '2026-09-09', 'pending', 0)
  `).run();
  db.prepare(`
    INSERT INTO action_item_events (id, action_item_id, email_id, event_type, before_json, after_json, actor, external_sync_status, created_at)
    VALUES (9, 1, 101, 'create', NULL, '{"description":"Keep history"}', 'agent', 'synced', '2026-09-08 09:10:00')
  `).run();

  const eventsBefore = db.prepare("SELECT * FROM action_item_events ORDER BY id").all();

  const result = runMigrationsUnlocked(db, { appVersion: "1.13.0" });
  assert.ok(result.applied_ids.includes(AUDIT_MIGRATION_ID), `${AUDIT_MIGRATION_ID} must be applied`);

  const eventsAfter = db.prepare("SELECT * FROM action_item_events ORDER BY id").all();
  assert.deepEqual(eventsAfter, eventsBefore, "existing audit rows must be preserved verbatim");

  const tableSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'action_item_events'").get().sql;
  assert.equal(/'delete'/.test(tableSql), true, "event_type domain must include delete");
  assert.equal(/REFERENCES\s+action_items/i.test(tableSql), false, "action_item_id must no longer cascade from action_items");
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_action_events_item'").get(), "item index must exist");

  db.prepare("DELETE FROM action_items WHERE id = 1").run();
  const surviving = db.prepare("SELECT id, event_type FROM action_item_events WHERE action_item_id = 1 ORDER BY id").all()
    .map((row) => ({ id: row.id, event_type: row.event_type }));
  assert.deepEqual(surviving, [{ id: 9, event_type: "create" }], "history must survive the hard delete");

  db.prepare(`
    INSERT INTO action_item_events (action_item_id, email_id, event_type, before_json, after_json, actor, created_at)
    VALUES (1, 101, 'delete', '{}', NULL, 'local_user', datetime('now'))
  `).run();

  const rerun = runMigrationsUnlocked(db, { appVersion: "1.13.0" });
  assert.deepEqual(rerun.applied_ids, [], "rerun must apply no new migrations");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");

  db.close();
});
