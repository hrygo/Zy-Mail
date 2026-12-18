import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { buildWebuiServer } from "../src/webui/server.js";

let db;
let app;

beforeEach(async () => {
  db = createDatabase(":memory:");
  initSchema(db);
  db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, date) VALUES (7, ?, ?, ?, ?, ?)")
    .run("<action-api@example.invalid>", "Action API source", "Alice", "alice@example.com", "2026-08-09T10:00:00+08:00");
  db.prepare("INSERT INTO action_items (id, email_id, description, deadline, priority, status, feishu_task_id) VALUES (1, 7, ?, ?, ?, ?, ?)")
    .run("Pending high", "2026-08-10", "high", "pending", "task-1");
  db.prepare("INSERT INTO action_items (id, email_id, description, deadline, priority, status) VALUES (2, 7, ?, ?, ?, ?)")
    .run("Skipped", "2026-08-09", "normal", "skipped");
  app = await buildWebuiServer({ db });
});

afterEach(async () => {
  await app.close();
  db.close();
});

test("action-item GET filters pending by default and omits internal fields", async () => {
  const pending = await app.inject({ method: "GET", url: "/api/action-items" });
  assert.equal(pending.statusCode, 200);
  assert.deepEqual(pending.json().items.map((item) => item.id), [1]);
  assert.equal("feishu_task_id" in pending.json().items[0], false);
  assert.equal("parsed_path" in pending.json().items[0], false);

  const filtered = await app.inject({ method: "GET", url: "/api/action-items?status=all&priority=high" });
  assert.deepEqual(filtered.json().items.map((item) => item.id), [1]);
});

test("action-item completion enforces same-origin and transition rules", async () => {
  const absentHeader = await app.inject({ method: "POST", url: "/api/action-items/1/complete", payload: {} });
  assert.equal(absentHeader.statusCode, 403);
  const crossSite = await app.inject({ method: "POST", url: "/api/action-items/1/complete", headers: { "x-zymail-ui": "1", origin: "https://attacker.invalid" }, payload: {} });
  assert.equal(crossSite.statusCode, 403);

  const skipped = await app.inject({ method: "POST", url: "/api/action-items/2/complete", headers: { "x-zymail-ui": "1", host: "127.0.0.1:12345", origin: "http://127.0.0.1:12345" }, payload: { version: 0 } });
  assert.equal(skipped.statusCode, 400);
  assert.equal(skipped.json().code, "INVALID_TRANSITION");

  const localOnly = await app.inject({ method: "POST", url: "/api/action-items/1/complete", headers: { "x-zymail-ui": "1", host: "127.0.0.1:12345", origin: "http://127.0.0.1:12345" }, payload: { version: 0 } });
  assert.equal(localOnly.statusCode, 200);
  assert.equal(localOnly.json().feishu, "not_attempted");
  assert.equal(localOnly.json().warning, null);
  assert.equal(db.prepare("SELECT status FROM action_items WHERE id=1").get().status, "done");
});

test("action-item 409 VERSION_CONFLICT never exposes fields stripped by the public shape", async () => {
  const sameOriginHeaders = { "x-zymail-ui": "1", host: "127.0.0.1:12345", origin: "http://127.0.0.1:12345" };

  // Success-path public shape reference: item 1 carries feishu_task_id='task-1' in the DB.
  const publicShape = (await app.inject({ method: "GET", url: "/api/action-items" })).json().items[0];
  assert.equal(publicShape.feishu_linked, true);

  const conflict = await app.inject({
    method: "PATCH",
    url: "/api/action-items/1",
    headers: sameOriginHeaders,
    payload: { description: "stale edit", version: 99 },
  });
  assert.equal(conflict.statusCode, 409);
  const body = conflict.json();
  assert.equal(body.code, "VERSION_CONFLICT");
  assert.equal(body.details.current_version, 0);
  // No internal field name or value anywhere in the serialized response.
  assert.equal(conflict.payload.includes("feishu_task_id"), false);
  assert.equal(conflict.payload.includes("task-1"), false);
  // The carried item keeps the exact public shape: feishu_linked replaces the raw id.
  assert.equal("feishu_task_id" in body.details.item, false);
  assert.equal(body.details.item.feishu_linked, true);
  assert.deepEqual(Object.keys(body.details.item).sort(), Object.keys(publicShape).sort());

  // Same guarantee on the /complete stale-version conflict path.
  const staleComplete = await app.inject({
    method: "POST",
    url: "/api/action-items/1/complete",
    headers: sameOriginHeaders,
    payload: { version: 99 },
  });
  assert.equal(staleComplete.statusCode, 409);
  assert.equal(staleComplete.json().code, "VERSION_CONFLICT");
  assert.equal(staleComplete.json().details.current_version, 0);
  assert.equal(staleComplete.payload.includes("feishu_task_id"), false);
  assert.equal(staleComplete.payload.includes("task-1"), false);
});

test("action-item PATCH updates situation_id, planned_for, snoozed_until with optimistic locking", async () => {
  db.prepare("INSERT INTO situations (situation_id, version, title, description, priority, status, created_at, updated_at) VALUES ('sit_active', 1, 'Active', '', 'P1', 'active', '2026-09-08', '2026-09-08')").run();
  db.prepare("INSERT INTO situations (situation_id, version, title, description, priority, status, created_at, updated_at) VALUES ('sit_closed', 1, 'Closed', '', 'P1', 'completed', '2026-09-08', '2026-09-08')").run();

  const sameOriginHeaders = { "x-zymail-ui": "1", host: "127.0.0.1:12345", origin: "http://127.0.0.1:12345" };

  const crossSite = await app.inject({
    method: "PATCH",
    url: "/api/action-items/1",
    headers: { "x-zymail-ui": "1", origin: "https://attacker.invalid" },
    payload: { situation_id: "sit_active" },
  });
  assert.equal(crossSite.statusCode, 403);

  const notFoundSit = await app.inject({
    method: "PATCH",
    url: "/api/action-items/1",
    headers: sameOriginHeaders,
    payload: { situation_id: "sit_nonexistent", version: 0 },
  });
  assert.equal(notFoundSit.statusCode, 404);
  assert.equal(notFoundSit.json().code, "SITUATION_NOT_FOUND");

  const inactiveSit = await app.inject({
    method: "PATCH",
    url: "/api/action-items/1",
    headers: sameOriginHeaders,
    payload: { situation_id: "sit_closed", version: 0 },
  });
  assert.equal(inactiveSit.statusCode, 409);
  assert.equal(inactiveSit.json().code, "SITUATION_INACTIVE");

  const conflict = await app.inject({
    method: "PATCH",
    url: "/api/action-items/1",
    headers: sameOriginHeaders,
    payload: { situation_id: "sit_active", version: 99 },
  });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().code, "VERSION_CONFLICT");

  const valid = await app.inject({
    method: "PATCH",
    url: "/api/action-items/1",
    headers: sameOriginHeaders,
    payload: {
      situation_id: "sit_active",
      planned_for: "2026-09-08",
      snoozed_until: "2026-09-08T18:00:00+08:00",
      version: 0,
    },
  });
  assert.equal(valid.statusCode, 200);
  const updatedItem = valid.json().actionItem;
  assert.equal(updatedItem.situation_id, "sit_active");
  assert.equal(updatedItem.planned_for, "2026-09-08");
  assert.equal(updatedItem.snoozed_until, "2026-09-08T18:00:00+08:00");
  assert.equal(updatedItem.version, 1);

  const staleComplete = await app.inject({
    method: "POST",
    url: "/api/action-items/1/complete",
    headers: sameOriginHeaders,
    payload: { version: 0 },
  });
  assert.equal(staleComplete.statusCode, 409);
  assert.equal(staleComplete.json().code, "VERSION_CONFLICT");

  const validComplete = await app.inject({
    method: "POST",
    url: "/api/action-items/1/complete",
    headers: sameOriginHeaders,
    payload: { version: 1 },
  });
  assert.equal(validComplete.statusCode, 200);
  assert.equal(validComplete.json().actionItem.status, "done");
  assert.equal(validComplete.json().actionItem.version, 2);
});

test("pending action filters support a source email and handled-source review without exposing linked IDs", async () => {
  const sameOriginHeaders = { "x-zymail-ui": "1", host: "127.0.0.1:12345", origin: "http://127.0.0.1:12345" };
  const empty = await app.inject({ method: "GET", url: "/api/action-items?status=pending&source_triage=handled" });
  assert.deepEqual(empty.json().items, []);
  await app.inject({ method: "PATCH", url: "/api/emails/7/triage", headers: sameOriginHeaders, payload: { state: "handled", version: 0 } });
  const review = await app.inject({ method: "GET", url: "/api/action-items?status=pending&source_triage=handled&email_id=7" });
  assert.deepEqual(review.json().items.map((item) => item.id), [1]);
  assert.equal(review.json().items[0].feishu_linked, true);
  assert.equal("feishu_task_id" in review.json().items[0], false);
  const other = await app.inject({ method: "GET", url: "/api/action-items?status=pending&email_id=8" });
  assert.deepEqual(other.json().items, []);
});

test("pending action filters support a replied-only review of answered sources", async () => {
  const sameOriginHeaders = { "x-zymail-ui": "1", host: "127.0.0.1:12345", origin: "http://127.0.0.1:12345" };
  db.prepare("UPDATE emails SET direction = 'inbound', thread_id = '<thread@example.invalid>' WHERE id = 7").run();
  db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, date, direction, thread_id) VALUES (8, '<sent@example.invalid>', 'Re: Action API source', 'Me', 'me@example.com', '2026-08-09T11:00:00+08:00', 'outbound', '<thread@example.invalid>')").run();
  await app.inject({ method: "PATCH", url: "/api/emails/7/triage", headers: sameOriginHeaders, payload: { state: "handled", version: 0 } });

  const replied = await app.inject({ method: "GET", url: "/api/action-items?status=pending&replied_only=true" });
  assert.equal(replied.statusCode, 200);
  assert.deepEqual(replied.json().items.map((item) => item.id), [1]);

  const invalid = await app.inject({ method: "GET", url: "/api/action-items?status=pending&replied_only=yes" });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json().code, "INVALID_FILTER");
});

test("email triage completes only selected linked actions atomically with audit and version checks", async () => {
  const headers = { "x-zymail-ui": "1", host: "127.0.0.1:12345", origin: "http://127.0.0.1:12345" };
  db.prepare("INSERT INTO action_items (id, email_id, description, status) VALUES (3, 7, 'Keep for later', 'pending')").run();
  const invalid = await app.inject({ method: "PATCH", url: "/api/emails/7/triage", headers, payload: { state: "handled", version: 0, complete_actions: [{ id: 1, version: 99 }] } });
  assert.equal(invalid.statusCode, 409);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM email_triage WHERE email_id=7").get().count, 0);
  assert.equal(db.prepare("SELECT status FROM action_items WHERE id=1").get().status, "pending");
  assert.equal(invalid.payload.includes("task-1"), false);

  const wrongEmail = await app.inject({ method: "PATCH", url: "/api/emails/7/triage", headers, payload: { state: "handled", version: 0, complete_actions: [{ id: 999, version: 0 }] } });
  assert.equal(wrongEmail.statusCode, 400);
  const duplicate = await app.inject({ method: "PATCH", url: "/api/emails/7/triage", headers, payload: { state: "handled", version: 0, complete_actions: [{ id: 1, version: 0 }, { id: 1, version: 0 }] } });
  assert.equal(duplicate.statusCode, 400);
  const succeeded = await app.inject({ method: "PATCH", url: "/api/emails/7/triage", headers, payload: { state: "handled", version: 0, complete_actions: [{ id: 1, version: 0 }] } });
  assert.equal(succeeded.statusCode, 200);
  assert.equal(succeeded.json().completed_actions.length, 1);
  assert.equal(succeeded.json().completed_actions[0].feishu, "not_attempted");
  assert.equal(succeeded.json().related_pending_count, 1);
  assert.equal(db.prepare("SELECT status FROM action_items WHERE id=1").get().status, "done");
  assert.equal(db.prepare("SELECT status FROM action_items WHERE id=3").get().status, "pending");
  assert.equal(db.prepare("SELECT state FROM email_triage WHERE email_id=7").get().state, "handled");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM action_item_events WHERE action_item_id=1 AND event_type='complete'").get().count, 1);
});

test("handling a mail without selecting work retains pending actions and reports the remainder", async () => {
  const headers = { "x-zymail-ui": "1", host: "127.0.0.1:12345", origin: "http://127.0.0.1:12345" };
  const result = await app.inject({ method: "PATCH", url: "/api/emails/7/triage", headers, payload: { state: "handled", version: 0 } });
  assert.equal(result.statusCode, 200);
  assert.equal(result.json().related_pending_count, 1);
  assert.deepEqual(result.json().completed_actions, []);
  assert.equal(db.prepare("SELECT status FROM action_items WHERE id=1").get().status, "pending");
});

test("work summary counts persisted completed work and global outstanding actions", async () => {
  const before = (await app.inject({ method: "GET", url: "/api/today/work-summary" })).json();
  assert.equal(before.pending_actions_total, 1);
  assert.equal(before.completed_actions_today, 0);
  const headers = { "x-zymail-ui": "1", host: "127.0.0.1:12345", origin: "http://127.0.0.1:12345" };
  await app.inject({ method: "PATCH", url: "/api/emails/7/triage", headers, payload: { state: "handled", version: 0, complete_actions: [{ id: 1, version: 0 }] } });
  const after = (await app.inject({ method: "GET", url: "/api/today/work-summary" })).json();
  assert.equal(after.pending_actions_total, 0);
  assert.equal(after.completed_actions_today, 1);
  assert.equal(after.handled_mails_today, 1);
});

test("a failed later selection rolls back earlier completions and mail triage", async () => {
  db.prepare("INSERT INTO action_items (id, email_id, description, status) VALUES (3, 7, 'Second', 'pending')").run();
  const headers = { "x-zymail-ui": "1", host: "127.0.0.1:12345", origin: "http://127.0.0.1:12345" };
  const res = await app.inject({ method: "PATCH", url: "/api/emails/7/triage", headers, payload: {
    state: "handled", version: 0, complete_actions: [{ id: 1, version: 0 }, { id: 3, version: 999 }],
  } });
  assert.equal(res.statusCode, 409);
  assert.equal(db.prepare("SELECT status FROM action_items WHERE id=1").get().status, "pending");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM action_item_events WHERE action_item_id=1").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM email_triage WHERE email_id=7").get().n, 0);
  assert.equal(db.prepare("SELECT is_read FROM emails WHERE id=7").get().is_read, 0);
});

test("summary never calls a legacy status edit a completion without an audit event", async () => {
  db.prepare("UPDATE action_items SET status='done', updated_at=datetime('now') WHERE id=1").run();
  const summary = (await app.inject({ method: "GET", url: "/api/today/work-summary" })).json();
  assert.equal(summary.pending_actions_total, 0);
  assert.equal(summary.completed_actions_today, 0);
});
