import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { migrationDefinitions } from "../src/db/migrations/definitions.js";
import { runMigrationsUnlocked } from "../src/db/migrations/runner.js";

test("019-today-focus migration adds attribution and focus columns, initializes reviewed watermark, and preserves existing data", () => {
  const db = createDatabase(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");

  const allDefinitions = migrationDefinitions();
  const beforeFocusDefinitions = allDefinitions.filter((d) => d.id !== "019-today-focus");

  // Step 1: Run all previous migrations
  runMigrationsUnlocked(db, { appVersion: "2.1.0", definitions: beforeFocusDefinitions });

  // Step 2: Seed test data (emails, situations, action_items, action_item_events, cursors)
  db.prepare(`
    INSERT INTO emails (id, message_id, subject, direction, date, is_read)
    VALUES
      (101, 'mid-101', '架构方案评审', 'inbound', '2026-09-08 09:00:00', 0),
      (102, 'mid-102', 'Re: 架构方案评审', 'outbound', '2026-09-08 09:30:00', 1),
      (103, 'mid-103', '周例会纪要', 'inbound', '2026-09-08 10:00:00', 1)
  `).run();

  db.prepare(`
    INSERT INTO situations (
      situation_id, version, title, description, priority, status, waiting_on, created_at, updated_at
    ) VALUES (
      'sit_waiting_1', 1, '核心网关评审', '网关架构重构', 'P1', 'waiting', '架构室确认',
      '2026-09-08 09:00:00', '2026-09-08 09:00:00'
    )
  `).run();

  db.prepare(`
    INSERT INTO situation_emails (situation_id, email_id, created_at)
    VALUES
      ('sit_waiting_1', 101, '2026-09-08 09:05:00'),
      ('sit_waiting_1', 102, '2026-09-08 09:35:00')
  `).run();

  db.prepare(`
    INSERT INTO action_items (id, email_id, description, deadline, status, version, feishu_task_id)
    VALUES
      (1, 101, '确认网关配置参数', '2026-09-09', 'pending', 1, 'feishu_task_1'),
      (2, 103, '归档周例会记录', '2026-09-10', 'pending', 0, NULL)
  `).run();

  db.prepare(`
    INSERT INTO action_item_events (
      action_item_id, email_id, event_type, before_json, after_json, actor, external_sync_status, created_at
    ) VALUES (
      1, 101, 'create', NULL, '{"description":"确认网关配置参数"}', 'agent', 'synced', '2026-09-08 09:10:00'
    )
  `).run();

  // Save baseline snapshot of existing records
  const emailsBefore = db.prepare("SELECT id, is_read, direction FROM emails ORDER BY id").all();
  const actionsBefore = db.prepare("SELECT id, email_id, description, status, feishu_task_id, version FROM action_items ORDER BY id").all();
  const eventsBefore = db.prepare("SELECT id, action_item_id, event_type, actor FROM action_item_events ORDER BY id").all();
  const cursorsBefore = db.prepare("SELECT pipeline, committed_index FROM pipeline_cursors ORDER BY pipeline").all();

  // Step 3: Run migrations including 019-today-focus
  const migrationResult = runMigrationsUnlocked(db, { appVersion: "2.1.0" });
  assert.ok(migrationResult.applied_ids.includes("019-today-focus"), "019-today-focus must be applied");

  // Step 4: Verify columns exist and index exists
  const actionCols = db.prepare("PRAGMA table_info(action_items)").all().map((c) => c.name);
  assert.ok(actionCols.includes("situation_id"), "action_items.situation_id must exist");
  assert.ok(actionCols.includes("planned_for"), "action_items.planned_for must exist");
  assert.ok(actionCols.includes("snoozed_until"), "action_items.snoozed_until must exist");

  const situationCols = db.prepare("PRAGMA table_info(situations)").all().map((c) => c.name);
  assert.ok(situationCols.includes("reviewed_inbound_id"), "situations.reviewed_inbound_id must exist");

  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((i) => i.name);
  assert.ok(indexes.includes("idx_action_items_situation_status"), "idx_action_items_situation_status must exist");

  // Step 5: Verify backfilled values
  const actionsAfter = db.prepare("SELECT id, email_id, description, status, feishu_task_id, version, situation_id, planned_for, snoozed_until FROM action_items ORDER BY id").all();
  for (const action of actionsAfter) {
    assert.equal(action.situation_id, null, "Existing action situation_id must be null");
    assert.equal(action.planned_for, null, "Existing action planned_for must be null");
    assert.equal(action.snoozed_until, null, "Existing action snoozed_until must be null");
  }

  // Pre-existing columns must remain unchanged
  const projectAction = (a) => ({ id: a.id, email_id: a.email_id, description: a.description, status: a.status, feishu_task_id: a.feishu_task_id, version: a.version });
  assert.deepEqual(actionsAfter.map(projectAction), actionsBefore.map(projectAction));

  const emailsAfter = db.prepare("SELECT id, is_read, direction FROM emails ORDER BY id").all();
  assert.deepEqual(emailsAfter, emailsBefore, "Emails must not be modified by migration");

  const eventsAfter = db.prepare("SELECT id, action_item_id, event_type, actor FROM action_item_events ORDER BY id").all();
  assert.deepEqual(eventsAfter, eventsBefore, "Events must not be modified by migration");

  const cursorsAfter = db.prepare("SELECT pipeline, committed_index FROM pipeline_cursors ORDER BY pipeline").all();
  assert.deepEqual(cursorsAfter, cursorsBefore, "Pipeline cursors must not be modified by migration");

  // Reviewed watermark backfill: sit_waiting_1 linked 101 (inbound) and 102 (outbound) -> max inbound is 101
  const sit = db.prepare("SELECT situation_id, reviewed_inbound_id FROM situations WHERE situation_id = 'sit_waiting_1'").get();
  assert.equal(sit.reviewed_inbound_id, 101, "reviewed_inbound_id must equal max linked inbound email id (101)");

  // Step 6: Idempotent rerun check
  const rerunResult = runMigrationsUnlocked(db, { appVersion: "2.1.0" });
  assert.deepEqual(rerunResult.applied_ids, [], "Rerun should apply no new migrations");

  // Step 7: Foreign key check and constraint validation
  const fkIssues = db.prepare("PRAGMA foreign_key_check").all();
  assert.deepEqual(fkIssues, [], "PRAGMA foreign_key_check must have no violations");

  // Foreign key on action_items.situation_id restricts invalid parent
  assert.throws(() => {
    db.prepare("UPDATE action_items SET situation_id = 'non_existent_sit' WHERE id = 1").run();
  }, /FOREIGN KEY constraint failed/);

  db.close();
});
