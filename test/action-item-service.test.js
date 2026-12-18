import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import {
  ACTION_ITEM_TRANSITIONS,
  assertActionItemTransition,
  completeActionItem,
  createActionItem,
  deleteActionItem,
  listActionItems,
  updateActionItem,
} from "../src/services/action-item-service.js";

let db;

beforeEach(() => {
  db = createDatabase(":memory:");
  initSchema(db);
  db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, date) VALUES (7, ?, ?, ?, ?, ?)")
    .run("<action@example.invalid>", "Action source", "Alice", "alice@example.com", "2026-08-09T10:00:00+08:00");
});

afterEach(() => db.close());

function addAction(id, status = "pending", feishuTaskId = null) {
  db.prepare("INSERT INTO action_items (id, email_id, description, deadline, priority, status, feishu_task_id) VALUES (?, 7, ?, ?, ?, ?, ?)")
    .run(id, `Action ${id}`, "2026-08-10", id === 1 ? "high" : "normal", status, feishuTaskId);
}

function eventsFor(id) {
  return db.prepare("SELECT * FROM action_item_events WHERE action_item_id = ? ORDER BY id ASC").all(id);
}

function auditKeys(json) {
  return Object.keys(JSON.parse(json)).sort();
}

describe("action item service", () => {
  it("completes pending locally and calls a linked task once", () => {
    addAction(1, "pending", "task-1");
    let calls = 0;
    const first = completeActionItem(db, 1, { version: 0, completeLinkedTask: (guid) => { calls++; assert.equal(guid, "task-1"); return true; } });
    assert.equal(first.actionItem.status, "done");
    assert.equal(first.actionItem.version, 1);
    assert.equal(first.feishu, "completed");
    assert.equal(calls, 1);

    const second = completeActionItem(db, 1, { version: 1, completeLinkedTask: () => { calls++; return true; } });
    assert.equal(second.actionItem.status, "done");
    assert.equal(second.actionItem.version, 1, "done is idempotent and does not bump version");
    assert.equal(calls, 1, "done is idempotent and does not call Feishu again");
  });

  it("rejects skipped and missing items", () => {
    addAction(2, "skipped");
    assert.throws(() => completeActionItem(db, 2, { version: 0 }), { code: "INVALID_TRANSITION" });
    assert.throws(() => completeActionItem(db, 999, { version: 0 }), { code: "NOT_FOUND" });
  });

  it("reports unlinked and linked failure without rolling back local completion", () => {
    addAction(3, "pending");
    const unlinked = completeActionItem(db, 3, { version: 0 });
    assert.equal(unlinked.feishu, "not_linked");
    assert.equal(unlinked.actionItem.status, "done");

    addAction(4, "pending", "task-4");
    const failed = completeActionItem(db, 4, { version: 0, completeLinkedTask: () => { throw new Error("Feishu unavailable"); } });
    assert.equal(failed.feishu, "failed");
    assert.equal(failed.actionItem.status, "done");
    assert.match(failed.warning, /sync-tasks|Feishu/i);
  });

  it("can complete locally without invoking the linked Feishu task", () => {
    addAction(6, "pending", "task-6");
    let calls = 0;
    const result = completeActionItem(db, 6, {
      version: 0,
      syncLinkedTask: false,
      completeLinkedTask: () => { calls++; },
    });
    assert.equal(result.actionItem.status, "done");
    assert.equal(result.feishu, "not_attempted");
    assert.equal(result.warning, null);
    assert.equal(calls, 0);
  });

  it("treats a conditional update with no changed row as a version conflict and never calls Feishu", () => {
    addAction(5, "pending", "task-5");
    db.exec(`
      CREATE TRIGGER ignore_pending_action_update
      BEFORE UPDATE OF status ON action_items
      WHEN OLD.id = 5 AND OLD.status = 'pending'
      BEGIN
        SELECT RAISE(IGNORE);
      END
    `);
    let calls = 0;
    assert.throws(
      () => completeActionItem(db, 5, { version: 0, completeLinkedTask: () => { calls++; return true; } }),
      { code: "VERSION_CONFLICT" },
    );
    assert.equal(calls, 0);
    const item = db.prepare("SELECT status, version FROM action_items WHERE id = 5").get();
    assert.equal(item.status, "pending");
    assert.equal(item.version, 0);
  });

  it("lists action items with source mail and priority/deadline ordering", () => {
    addAction(1, "pending");
    addAction(2, "pending");
    const result = listActionItems(db, { status: "pending", priority: "all" });
    assert.deepEqual(result.map((item) => item.id), [1, 2]);
    assert.equal(result[0].subject, "Action source");
    assert.equal(result[0].from_addr, "alice@example.com");
  });

  it("attaches action to active/waiting/snoozed situation and rejects invalid/closed situation", () => {
    addAction(10, "pending");
    db.prepare(`
      INSERT INTO situations (situation_id, version, title, description, priority, status, waiting_on, created_at, updated_at)
      VALUES
        ('sit_act', 1, '活跃事项', '', 'P1', 'active', NULL, '2026-09-08', '2026-09-08'),
        ('sit_closed', 1, '已完成事项', '', 'P1', 'completed', NULL, '2026-09-08', '2026-09-08')
    `).run();

    const attached = updateActionItem(db, 10, { situation_id: "sit_act", version: 0 });
    assert.equal(attached.situation_id, "sit_act");
    assert.equal(attached.version, 1);

    assert.throws(
      () => updateActionItem(db, 10, { situation_id: "sit_non_existent", version: 1 }),
      { code: "SITUATION_NOT_FOUND" }
    );

    assert.throws(
      () => updateActionItem(db, 10, { situation_id: "sit_closed", version: 1 }),
      { code: "SITUATION_INACTIVE" }
    );

    const detached = updateActionItem(db, 10, { situation_id: null, version: 1 });
    assert.equal(detached.situation_id, null);
    assert.equal(detached.email_id, 7);
    assert.equal(detached.description, "Action 10");
  });

  it("validates planned_for and snoozed_until dates and timestamps", () => {
    addAction(20, "pending");

    assert.throws(
      () => updateActionItem(db, 20, { planned_for: "2026/09/08", version: 0 }),
      { code: "INVALID_DATE" }
    );
    assert.throws(
      () => updateActionItem(db, 20, { planned_for: "2026-02-31", version: 0 }),
      { code: "INVALID_DATE" }
    );

    const planned = updateActionItem(db, 20, { planned_for: "2026-09-08", version: 0 });
    assert.equal(planned.planned_for, "2026-09-08");
    assert.equal(planned.version, 1);

    assert.throws(
      () => updateActionItem(db, 20, { snoozed_until: "invalid-time", version: 1 }),
      { code: "INVALID_TIMESTAMP" }
    );
    assert.throws(
      () => updateActionItem(db, 20, { snoozed_until: "2026-09-08T10:00:00", version: 1 }), // missing timezone
      { code: "INVALID_TIMESTAMP" }
    );

    const snoozed = updateActionItem(db, 20, { snoozed_until: "2026-09-08T10:00:00+08:00", version: 1 });
    assert.equal(snoozed.snoozed_until, "2026-09-08T10:00:00+08:00");
    assert.equal(snoozed.version, 2);
  });

  it("rejects version conflicts and completeActionItem advances version and creates events", () => {
    addAction(30, "pending");

    assert.throws(
      () => updateActionItem(db, 30, { description: "New Desc", version: 99 }),
      { code: "VERSION_CONFLICT" }
    );

    assert.throws(
      () => completeActionItem(db, 30, { version: 99 }),
      { code: "VERSION_CONFLICT" }
    );

    const completed = completeActionItem(db, 30, { version: 0 });
    assert.equal(completed.actionItem.status, "done");
    assert.equal(completed.actionItem.version, 1);

    const events = eventsFor(30);
    assert.equal(events.length, 1);
    assert.equal(events[0].event_type, "complete");
  });

  it("encodes exactly the four allowed transitions and rejects every other edge", () => {
    assert.deepEqual(ACTION_ITEM_TRANSITIONS, {
      pending: ["done", "skipped"],
      done: ["pending"],
      skipped: ["pending"],
    });
    for (const [from, to] of [["pending", "done"], ["pending", "skipped"], ["done", "pending"], ["skipped", "pending"]]) {
      assert.doesNotThrow(() => assertActionItemTransition(from, to), `${from} -> ${to} must be allowed`);
    }
    for (const [from, to] of [["done", "skipped"], ["skipped", "done"], ["done", "done"], ["pending", "pending"], ["unknown", "done"]]) {
      assert.throws(() => assertActionItemTransition(from, to), { code: "INVALID_TRANSITION" }, `${from} -> ${to} must be rejected`);
    }
  });

  it("routes PATCH illegal transitions through the dispatcher and keeps done->done as a plain update", () => {
    addAction(50, "pending");
    updateActionItem(db, 50, { status: "done", version: 0 });

    assert.throws(
      () => updateActionItem(db, 50, { status: "skipped", version: 1 }),
      { code: "INVALID_TRANSITION" }
    );

    const doneAgain = updateActionItem(db, 50, { status: "done", description: "Action 50", version: 1 });
    assert.equal(doneAgain.status, "done");
    assert.equal(doneAgain.version, 2);
    assert.equal(eventsFor(50).at(-1).event_type, "update");

    addAction(51, "skipped");
    assert.throws(
      () => updateActionItem(db, 51, { status: "done", version: 0 }),
      { code: "INVALID_TRANSITION" }
    );

    const reopened = updateActionItem(db, 51, { status: "pending", version: 0 });
    assert.equal(reopened.status, "pending");
    assert.equal(reopened.version, 1);
    assert.equal(eventsFor(51).at(-1).event_type, "reopen");
  });

  it("requires an explicit version for update and complete", () => {
    addAction(40, "pending");
    for (const call of [
      () => updateActionItem(db, 40, { description: "x" }),
      () => updateActionItem(db, 40, { description: "x", version: null }),
      () => updateActionItem(db, 40, { description: "x", version: "" }),
      () => completeActionItem(db, 40),
    ]) {
      assert.throws(call, { code: "MISSING_VERSION" });
    }
    for (const bad of ["abc", -1, 1.5]) {
      assert.throws(() => updateActionItem(db, 40, { description: "x", version: bad }), { code: "INVALID_VERSION" });
      assert.throws(() => completeActionItem(db, 40, { version: bad }), { code: "INVALID_VERSION" });
    }
    try {
      updateActionItem(db, 40, { description: "x" });
      assert.fail("missing version must throw");
    } catch (error) {
      assert.equal(error.statusCode, 400);
    }
  });

  it("returns 409 with the current version on conflicts", () => {
    addAction(41, "pending");
    for (const call of [
      () => updateActionItem(db, 41, { description: "x", version: 9 }),
      () => completeActionItem(db, 41, { version: 9 }),
    ]) {
      try {
        call();
        assert.fail("conflict must throw");
      } catch (error) {
        assert.equal(error.code, "VERSION_CONFLICT");
        assert.equal(error.statusCode, 409);
        assert.equal(error.details.current_version, 0);
      }
    }
  });

  it("reports the live row version (not the stale expected one) in conflict details", () => {
    addAction(44, "pending", "task-secret-44");
    updateActionItem(db, 44, { description: "bumped", version: 0 });
    for (const call of [
      () => updateActionItem(db, 44, { description: "stale", version: 0 }),
      () => completeActionItem(db, 44, { version: 0 }),
      () => deleteActionItem(db, 44, { version: 0 }),
    ]) {
      try {
        call();
        assert.fail("stale write must conflict");
      } catch (error) {
        assert.equal(error.code, "VERSION_CONFLICT");
        assert.equal(error.details.current_version, 1);
      }
    }
    assert.equal(db.prepare("SELECT version FROM action_items WHERE id = 44").get().version, 1);
  });

  it("lets at most one of two same-version writes succeed", () => {
    addAction(42, "pending");
    const winner = updateActionItem(db, 42, { description: "Winner", version: 0 });
    assert.equal(winner.version, 1);
    assert.throws(() => updateActionItem(db, 42, { description: "Loser", version: 0 }), { code: "VERSION_CONFLICT" });
    assert.equal(db.prepare("SELECT description, version FROM action_items WHERE id = 42").get().description, "Winner");

    addAction(43, "pending");
    assert.equal(completeActionItem(db, 43, { version: 0 }).actionItem.version, 1);
    assert.throws(() => completeActionItem(db, 43, { version: 0 }), { code: "VERSION_CONFLICT" });
  });

  it("gives PATCH status=done and /complete identical version bumps and audit events", () => {
    addAction(60, "pending");
    addAction(61, "pending");

    const viaPatch = updateActionItem(db, 60, { status: "done", version: 0 });
    const viaComplete = completeActionItem(db, 61, { version: 0, syncLinkedTask: false }).actionItem;

    assert.equal(viaPatch.version, 1);
    assert.equal(viaComplete.version, 1);

    const [patchEvent] = eventsFor(60);
    const [completeEvent] = eventsFor(61);
    assert.equal(patchEvent.event_type, "complete");
    assert.equal(completeEvent.event_type, "complete");
    assert.deepEqual(auditKeys(patchEvent.before_json), ["deadline", "description", "outcome", "priority", "status", "version"]);
    assert.deepEqual(auditKeys(completeEvent.after_json), ["deadline", "description", "outcome", "priority", "status", "version"]);
    const patchAfter = JSON.parse(patchEvent.after_json);
    const completeAfter = JSON.parse(completeEvent.after_json);
    assert.equal(patchAfter.status, "done");
    assert.equal(completeAfter.status, "done");
    assert.equal(patchAfter.version, 1);
    assert.equal(completeAfter.version, 1);
    assert.deepEqual(Object.keys(patchAfter).sort(), Object.keys(completeAfter).sort());
  });

  it("writes only description, deadline, priority, status, outcome and version into audit JSON", () => {
    const created = createActionItem(db, { emailId: 7, description: "Audited", deadline: "2026-09-01", priority: "high" });
    updateActionItem(db, created.id, { description: "Audited v2", version: 0 });

    const rows = db.prepare("SELECT before_json, after_json FROM action_item_events WHERE action_item_id = ?").all(created.id);
    assert.ok(rows.length >= 2);
    for (const row of rows) {
      for (const json of [row.before_json, row.after_json]) {
        if (!json) continue;
        assert.deepEqual(auditKeys(json), ["deadline", "description", "outcome", "priority", "status", "version"]);
        assert.equal("email_id" in JSON.parse(json), false);
        assert.equal("feishu_task_id" in JSON.parse(json), false);
        assert.equal("subject" in JSON.parse(json), false);
      }
    }
  });

  it("keeps audit history queryable after a hard delete", () => {
    const created = createActionItem(db, { emailId: 7, description: "Delete me", deadline: "2026-09-02" });
    completeActionItem(db, created.id, { version: 0, syncLinkedTask: false });

    const result = deleteActionItem(db, created.id, { version: 1 });
    assert.equal(result.success, true);
    assert.equal(db.prepare("SELECT id FROM action_items WHERE id = ?").get(created.id), undefined);

    const events = eventsFor(created.id);
    assert.deepEqual(events.map((event) => event.event_type), ["create", "complete", "delete"]);
    assert.equal(events[2].after_json, null);
    assert.deepEqual(auditKeys(events[2].before_json), ["deadline", "description", "outcome", "priority", "status", "version"]);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  });

  it("lists only replied-but-still-open sources with repliedOnly", () => {
    db.prepare("UPDATE emails SET direction = 'inbound', thread_id = '<thread@example.invalid>' WHERE id = 7").run();
    db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, date, direction, thread_id) VALUES (8, '<sent@example.invalid>', 'Re: Action source', 'Me', 'me@example.com', '2026-08-09T11:00:00+08:00', 'outbound', '<thread@example.invalid>')").run();
    db.prepare("INSERT INTO email_triage (email_id, state, version) VALUES (7, 'handled', 1)").run();
    addAction(70, "pending");

    const replied = listActionItems(db, { status: "pending", repliedOnly: true });
    assert.deepEqual(replied.map((item) => item.id), [70]);

    // Handled without any outbound reply is not "replied": it must not match.
    db.prepare("DELETE FROM emails WHERE id = 8").run();
    assert.deepEqual(listActionItems(db, { status: "pending", repliedOnly: true }), []);

    // An outbound reply without a handled source is not settled either.
    db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, date, direction, thread_id) VALUES (8, '<sent@example.invalid>', 'Re: Action source', 'Me', 'me@example.com', '2026-08-09T11:00:00+08:00', 'outbound', '<thread@example.invalid>')").run();
    db.prepare("DELETE FROM email_triage WHERE email_id = 7").run();
    assert.deepEqual(listActionItems(db, { status: "pending", repliedOnly: true }), []);
  });

  it("persists completion outcome in row, list query, and audit after_json while keeping omitted outcomes null", () => {
    addAction(72, "pending");
    addAction(73, "pending");
    const withOutcome = completeActionItem(db, 72, { version: 0, outcome: "  已与财务确认回款  ", syncLinkedTask: false });
    assert.equal(withOutcome.actionItem.outcome, "已与财务确认回款");
    const withoutOutcome = completeActionItem(db, 73, { version: 0, syncLinkedTask: false });
    assert.equal(withoutOutcome.actionItem.outcome, null);

    const listed = listActionItems(db, { status: "done" });
    assert.equal(listed.find((item) => item.id === 72)?.outcome, "已与财务确认回款");
    assert.equal(listed.find((item) => item.id === 73)?.outcome, null);

    const [event72] = eventsFor(72);
    assert.equal(JSON.parse(event72.before_json).outcome, null);
    assert.equal(JSON.parse(event72.after_json).outcome, "已与财务确认回款");
    const [event73] = eventsFor(73);
    assert.equal(JSON.parse(event73.after_json).outcome, null);
  });

  it("rejects an invalid replied filter", () => {
    addAction(71, "pending");
    assert.throws(() => listActionItems(db, { status: "pending", repliedOnly: "yes" }), { code: "INVALID_FILTER" });
  });
});
