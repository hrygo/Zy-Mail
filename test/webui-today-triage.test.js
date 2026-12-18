import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { buildWebuiServer } from "../src/webui/server.js";

describe("Today Workspace & Explicit Triage Model (Subproject E)", () => {
  it("GET /api/today returns categorized summary bounded at max 5 items per block", async () => {
    const db = createDatabase(":memory:");
    initSchema(db);

    // Insert test emails
    const now = new Date().toISOString();
    const insertEmail = db.prepare(`
      INSERT INTO emails (subject, from_addr, from_name, to_addr, date, direction, is_read, has_attachment, thread_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const id1 = insertEmail.run("Urgent Bug", "boss@example.invalid", "Boss", "me@example.invalid", now, "inbound", 0, 1, "thread-1").lastInsertRowid;
    const id2 = insertEmail.run("Routine Report", "colleague@example.invalid", "Colleague", "me@example.invalid", now, "inbound", 1, 0, "thread-2").lastInsertRowid;

    // Insert classifications
    db.prepare("INSERT INTO classifications (email_id, level, classified_by) VALUES (?, 'P0', 'rule')").run(id1);
    db.prepare("INSERT INTO classifications (email_id, level, classified_by) VALUES (?, 'P2', 'rule')").run(id2);

    // Insert action items
    db.prepare("INSERT INTO action_items (email_id, description, deadline, status, priority) VALUES (?, 'Fix production leak', date('now', '+1 day'), 'pending', 'high')").run(id1);

    const insertJob = db.prepare("INSERT INTO webui_jobs (type, status, started_at, error) VALUES (?, 'failed', ?, ?)");
    for (let index = 0; index < 7; index += 1) {
      insertJob.run(index % 2 === 0 ? "fetch" : "fetchSent", `2026-08-25T0${index}:00:00+08:00`, `failure-${index}`);
    }

    const app = await buildWebuiServer({ db, backgroundSync: false });

    try {
      const res = await app.inject({ method: "GET", url: "/api/today" });
      assert.equal(res.statusCode, 200);
      const json = res.json();

      assert.ok(json.generated_at);
      assert.equal(json.actions.total, 1);
      assert.equal(json.actions.items.length, 1);
      assert.equal(json.actions.items[0].description, "Fix production leak");

      assert.equal(json.open_p0.total, 1);
      assert.equal(json.open_p0.items[0].id, Number(id1));

      assert.equal(json.unread_threads.total, 1);
      assert.equal(json.failures.total, 7);
      assert.equal(json.failures.items.length, 5);
      assert.equal(json.failures.items[0].component, "sync.inbound");
      assert.equal(json.failures.items[0].message, "failure-6");
      assert.ok(json.system_status);
      assert.ok(Array.isArray(json.system_status.components));
    } finally {
      await app.close();
      db.close();
    }
  });

  it("PATCH /api/emails/:id/triage supports optimistic locking and handles version conflict", async () => {
    const db = createDatabase(":memory:");
    initSchema(db);

    const now = new Date().toISOString();
    const id = db.prepare(`
      INSERT INTO emails (subject, from_addr, from_name, to_addr, date, direction, is_read)
      VALUES ('Important Mail', 'vip@example.invalid', 'VIP', 'me@example.invalid', ?, 'inbound', 0)
    `).run(now).lastInsertRowid;

    const app = await buildWebuiServer({ db, backgroundSync: false });

    try {
      // 1. First triage update with version 0 -> success
      const res1 = await app.inject({
        method: "PATCH",
        url: `/api/emails/${id}/triage`,
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: { state: "handled", version: 0 },
      });
      assert.equal(res1.statusCode, 200);
      const json1 = res1.json();
      assert.equal(json1.success, true);
      assert.equal(json1.triage.state, "handled");
      assert.equal(json1.triage.version, 1);

      // 2. Conflicting update with stale version 0 -> 409
      const resConflict = await app.inject({
        method: "PATCH",
        url: `/api/emails/${id}/triage`,
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: { state: "snoozed", snoozed_until: "2026-08-30T10:00:00+08:00", version: 0 },
      });
      assert.equal(resConflict.statusCode, 409);
      const errJson = resConflict.json();
      assert.equal(errJson.code, "VERSION_CONFLICT");
      assert.equal(errJson.details.current_version, 1);

      // 3. Snooze with version 1 -> success
      const resSnooze = await app.inject({
        method: "PATCH",
        url: `/api/emails/${id}/triage`,
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: { state: "snoozed", snoozed_until: "2026-08-30T10:00:00+08:00", version: 1 },
      });
      assert.equal(resSnooze.statusCode, 200);
      assert.equal(resSnooze.json().triage.state, "snoozed");
      assert.equal(resSnooze.json().triage.version, 2);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("PATCH /api/emails/:id/triage rejects timezone-less snoozed_until with 400 (ISS-024)", async () => {
    const db = createDatabase(":memory:");
    initSchema(db);

    const now = new Date().toISOString();
    const id = db.prepare(`
      INSERT INTO emails (subject, from_addr, from_name, to_addr, date, direction, is_read)
      VALUES ('Snooze Validation', 'sender@example.invalid', 'Sender', 'me@example.invalid', ?, 'inbound', 0)
    `).run(now).lastInsertRowid;

    const app = await buildWebuiServer({ db, backgroundSync: false });

    try {
      const resNoTz = await app.inject({
        method: "PATCH",
        url: `/api/emails/${id}/triage`,
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: { state: "snoozed", snoozed_until: "2026-08-30T10:00:00", version: 0 },
      });
      assert.equal(resNoTz.statusCode, 400);
      assert.equal(resNoTz.json().code, "INVALID_SNOOZE_UNTIL");
      assert.equal(db.prepare("SELECT COUNT(*) AS c FROM email_triage").get().c, 0);

      const resUtc = await app.inject({
        method: "PATCH",
        url: `/api/emails/${id}/triage`,
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: { state: "snoozed", snoozed_until: "2026-08-30T10:00:00Z", version: 0 },
      });
      assert.equal(resUtc.statusCode, 200);
      assert.equal(resUtc.json().triage.state, "snoozed");
    } finally {
      await app.close();
      db.close();
    }
  });

  it("GET /api/emails rejects an unparseable since/until with 400 instead of widening the window", async () => {
    const db = createDatabase(":memory:");
    initSchema(db);

    db.prepare(`
      INSERT INTO emails (subject, from_addr, to_addr, date, direction, is_read)
      VALUES ('Window probe', 'sender@example.invalid', 'me@example.invalid', '2026-08-25T10:00:00+08:00', 'inbound', 0)
    `).run();

    const app = await buildWebuiServer({ db, backgroundSync: false });

    try {
      for (const params of ["since=2026-02-31", "until=2026-02-31", "since=2026-09-12T10%3A00%3A00&until=garbage"]) {
        const res = await app.inject({ method: "GET", url: `/api/emails?${params}` });
        assert.equal(res.statusCode, 400, `expected 400 for ${params}, got ${res.statusCode}`);
      }
      const valid = await app.inject({ method: "GET", url: "/api/emails?since=2026-08-25&until=2026-08-25" });
      assert.equal(valid.statusCode, 200);
      assert.equal(valid.json().total, 1);
      const noBounds = await app.inject({ method: "GET", url: "/api/emails" });
      assert.equal(noBounds.statusCode, 200);
      assert.equal(noBounds.json().total, 1);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("PATCH /api/emails/:id/read marks email read and unread with same-origin protection", async () => {
    const db = createDatabase(":memory:");
    initSchema(db);

    const now = new Date().toISOString();
    const id = db.prepare(`
      INSERT INTO emails (subject, from_addr, from_name, to_addr, date, direction, is_read)
      VALUES ('Read Test', 'sender@example.invalid', 'Sender', 'me@example.invalid', ?, 'inbound', 0)
    `).run(now).lastInsertRowid;

    const app = await buildWebuiServer({ db, backgroundSync: false });

    try {
      // 1. Missing same-origin header -> 403
      const resForbidden = await app.inject({
        method: "PATCH",
        url: `/api/emails/${id}/read`,
        payload: { is_read: 1 },
      });
      assert.equal(resForbidden.statusCode, 403);

      // 2. Valid mark as read -> 200
      const resRead = await app.inject({
        method: "PATCH",
        url: `/api/emails/${id}/read`,
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: { is_read: 1 },
      });
      assert.equal(resRead.statusCode, 200);
      assert.equal(resRead.json().success, true);
      assert.equal(resRead.json().is_read, 1);

      // Verify DB
      const inDbRead = db.prepare("SELECT is_read FROM emails WHERE id = ?").get(id);
      assert.equal(inDbRead.is_read, 1);

      // 3. Mark back as unread -> 200
      const resUnread = await app.inject({
        method: "PATCH",
        url: `/api/emails/${id}/read`,
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: { is_read: 0 },
      });
      assert.equal(resUnread.statusCode, 200);
      assert.equal(resUnread.json().is_read, 0);

      // Verify DB
      const inDbUnread = db.prepare("SELECT is_read FROM emails WHERE id = ?").get(id);
      assert.equal(inDbUnread.is_read, 0);

      const localOverride = db.prepare("SELECT local_read_override FROM emails WHERE id = ?").get(id);
      assert.equal(localOverride.local_read_override, 1);

      // 4. Non-existent email -> 404
      const res404 = await app.inject({
        method: "PATCH",
        url: "/api/emails/99999/read",
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: { is_read: 1 },
      });
      assert.equal(res404.statusCode, 404);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("PATCH /api/emails/read updates a conversation locally as one batch", async () => {
    const db = createDatabase(":memory:");
    initSchema(db);
    const now = new Date().toISOString();
    const insertEmail = db.prepare(`
      INSERT INTO emails (subject, from_addr, to_addr, date, direction, is_read, thread_id)
      VALUES (?, ?, ?, ?, 'inbound', 0, 'thread-batch')
    `);
    const firstId = insertEmail.run("Batch one", "one@example.com", "me@example.com", now).lastInsertRowid;
    const secondId = insertEmail.run("Batch two", "two@example.com", "me@example.com", now).lastInsertRowid;
    const app = await buildWebuiServer({ db, backgroundSync: false });

    try {
      const forbidden = await app.inject({
        method: "PATCH",
        url: "/api/emails/read",
        payload: { email_ids: [firstId, secondId], is_read: 1 },
      });
      assert.equal(forbidden.statusCode, 403);

      const response = await app.inject({
        method: "PATCH",
        url: "/api/emails/read",
        headers: { "x-zymail-ui": "1", "content-type": "application/json" },
        payload: { email_ids: [firstId, secondId], is_read: 1 },
      });
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), {
        success: true,
        ids: [Number(firstId), Number(secondId)],
        is_read: 1,
        count: 2,
      });

      const rows = db.prepare("SELECT is_read, local_read_override FROM emails ORDER BY id").all();
      assert.deepEqual(rows.map((row) => ({ ...row })), [
        { is_read: 1, local_read_override: 1 },
        { is_read: 1, local_read_override: 1 },
      ]);

      const threads = await app.inject({ method: "GET", url: "/api/threads?direction=inbound" });
      assert.equal(threads.statusCode, 200);
      assert.equal(threads.json().results[0].unread_count, 0);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("GET /api/emails returns enhanced row fields and supports advanced filters", async () => {
    const db = createDatabase(":memory:");
    initSchema(db);

    const now = new Date().toISOString();
    const insertEmail = db.prepare(`
      INSERT INTO emails (subject, from_addr, from_name, to_addr, date, direction, is_read, has_attachment, text_body, thread_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // Inbound mail 1 (unreplied)
    const id1 = insertEmail.run("Subject One", "user1@example.invalid", "User One", "me@example.invalid", "2026-08-20T10:00:00+08:00", "inbound", 0, 1, "Hello world snippet text", "thread-abc").lastInsertRowid;
    // Inbound mail 2 (replied by outbound later)
    const id2 = insertEmail.run("Subject Two", "user2@example.invalid", "User Two", "me@example.invalid", "2026-08-21T10:00:00+08:00", "inbound", 1, 0, "Second email body", "thread-xyz").lastInsertRowid;
    // Outbound reply to thread-xyz
    insertEmail.run("Re: Subject Two", "me@example.invalid", "Me", "user2@example.invalid", "2026-08-21T11:00:00+08:00", "outbound", 1, 0, "Reply text", "thread-xyz");

    db.prepare("INSERT INTO classifications (email_id, level, classified_by) VALUES (?, 'P0', 'rule')").run(id1);
    db.prepare("INSERT INTO classifications (email_id, level, classified_by) VALUES (?, 'P1', 'rule')").run(id2);

    const app = await buildWebuiServer({ db, backgroundSync: false });

    try {
      // 1. List all inbound
      const resAll = await app.inject({ method: "GET", url: "/api/emails?direction=inbound" });
      assert.equal(resAll.statusCode, 200);
      const jsonAll = resAll.json();
      assert.equal(jsonAll.total, 2);

      const item1 = jsonAll.results.find((r) => r.id === Number(id1));
      assert.equal(item1.reply_status, "unreplied");
      assert.equal(item1.snippet, "Hello world snippet text");
      assert.equal(item1.has_attachment, 1);
      assert.equal(item1.is_read, 0);

      const item2 = jsonAll.results.find((r) => r.id === Number(id2));
      assert.equal(item2.reply_status, "replied");
      assert.equal(item2.is_read, 1);

      // 2. Filter by read_status=unread
      const resUnread = await app.inject({ method: "GET", url: "/api/emails?direction=inbound&read_status=unread" });
      assert.equal(resUnread.json().total, 1);
      assert.equal(resUnread.json().results[0].id, Number(id1));

      // 3. Filter by reply_status=replied
      const resReplied = await app.inject({ method: "GET", url: "/api/emails?direction=inbound&reply_status=replied" });
      assert.equal(resReplied.json().total, 1);
      assert.equal(resReplied.json().results[0].id, Number(id2));
    } finally {
      await app.close();
      db.close();
    }
  });
});
