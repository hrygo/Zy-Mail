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
  db.prepare(`INSERT INTO emails
    (id, message_id, subject, from_addr, from_name, to_addr, date, text_body, thread_id, direction)
    VALUES (7, '<route-7>', 'Route thread', 'alice@example.com', 'Alice', 'me@example.com',
             '2026-08-10T09:00:00+08:00', 'route body', 'route-thread', 'inbound')`).run();
  db.prepare("INSERT INTO email_triage (email_id, state, version) VALUES (7, 'open', 1)").run();
  app = await buildWebuiServer({ db });
});

afterEach(async () => {
  await app.close();
  db.close();
});

test("mail APIs expose dashboard and reject malformed mail IDs", async () => {
  const dashboard = await app.inject({ method: "GET", url: "/api/dashboard" });
  assert.equal(dashboard.statusCode, 200);
  assert.equal(typeof dashboard.json().total, "number");
  const bad = await app.inject({ method: "GET", url: "/api/emails/nope" });
  assert.equal(bad.statusCode, 400);
});

test("thread list route returns summaries and rejects invalid queries", async () => {
  const ok = await app.inject({ method: "GET", url: "/api/threads?direction=inbound&read_status=unread&triage_state=open&sort=attention&page=1&limit=30" });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().results[0].anchor_email_id, 7);
  assert.equal(ok.json().results[0].message_count, 1);

  for (const url of [
    "/api/threads?direction=sideways",
    "/api/threads?level=P9",
    "/api/threads?read_status=pending",
    "/api/threads?triage_state=closed",
    "/api/threads?sort=oldest",
    "/api/threads?page=0",
    "/api/threads?limit=abc",
  ]) {
    const response = await app.inject({ method: "GET", url });
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().code, "INVALID_QUERY");
    assert.equal(response.json().message, "Invalid thread query");
  }

  db.prepare(`INSERT INTO emails
    (id, message_id, subject, from_addr, from_name, to_addr, date, text_body, thread_id, direction)
    VALUES (8, '<route-spam-8>', 'Spam thread', 'spam@example.invalid', 'Spammer', 'me@example.com',
            '2026-08-10T10:00:00+08:00', 'spam body', 'spam-thread', 'inbound')`).run();
  db.prepare("INSERT INTO email_triage (email_id, state, version) VALUES (8, 'spam', 1)").run();

  const spamOnly = await app.inject({ method: "GET", url: "/api/threads?direction=inbound&triage_state=spam&page=1&limit=30" });
  assert.equal(spamOnly.statusCode, 200);
  assert.equal(spamOnly.json().total, 1);
  assert.equal(spamOnly.json().results[0].anchor_email_id, 8);
});

test("email route supports global direction and bounded sender/date/attachment filters", async () => {
  db.prepare(`
    INSERT INTO emails
      (message_id, subject, from_addr, from_name, to_addr, date, text_body, direction, has_attachment, is_read)
    VALUES ('<route-outbound>', 'Project answer', 'me@example.com', 'Me', 'alice@example.com',
            '2026-08-10T10:00:00+08:00', 'Project answer body', 'outbound', 1, 0)
  `).run();

  const all = await app.inject({ method: "GET", url: "/api/emails?direction=all&keyword=Project&has_attachment=true" });
  assert.equal(all.statusCode, 200);
  assert.equal(all.json().total, 1);
  assert.equal(all.json().results[0].direction, "outbound");
  assert.equal(typeof all.json().search.degraded, "boolean");

  const invalidDate = await app.inject({ method: "GET", url: "/api/emails?direction=all&since=not-a-date" });
  assert.equal(invalidDate.statusCode, 400);
  assert.equal(invalidDate.json().code, "INVALID_DATE_FILTER");
  assert.equal(invalidDate.json().retryable, false);
  assert.match(invalidDate.json().request_id, /^req_[a-z2-7]{26}$/);
});

test("email keyword validation caps input and treats LIKE wildcards literally", async () => {
  db.prepare(`
    INSERT INTO emails
      (message_id, subject, from_addr, from_name, to_addr, date, text_body, direction)
    VALUES ('<route-wildcard>', '100%_ready', 'alice@example.com', 'Alice', 'me@example.com',
            '2026-08-10T10:00:00+08:00', 'literal wildcard', 'inbound')
  `).run();
  db.prepare(`
    INSERT INTO emails
      (message_id, subject, from_addr, from_name, to_addr, date, text_body, direction)
    VALUES ('<route-wildcard-near-miss>', '100Xready', 'alice@example.com', 'Alice', 'me@example.com',
            '2026-08-10T11:00:00+08:00', 'near miss', 'inbound')
  `).run();

  const literal = await app.inject({ method: "GET", url: "/api/emails?keyword=100%25_" });
  assert.equal(literal.statusCode, 200);
  assert.equal(literal.json().total, 1);

  const tooLong = await app.inject({ method: "GET", url: `/api/emails?keyword=${"字".repeat(201)}` });
  assert.equal(tooLong.statusCode, 400);
  assert.equal(tooLong.json().code, "INVALID_SEARCH_QUERY");
});

test("sent folder shows Chinese names resolved from local directories without rewriting stored mail", async () => {
  db.exec(`
    CREATE TABLE oab_contacts (
      email TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      mobile TEXT DEFAULT '',
      duty TEXT DEFAULT '',
      dept TEXT DEFAULT '',
      oab_id TEXT DEFAULT '',
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);
  db.prepare("INSERT INTO oab_contacts (email, name) VALUES (?, ?)").run("zhangwei@example.test", "张伟");
  db.prepare(`
    INSERT INTO emails
      (id, message_id, subject, from_addr, from_name, to_addr, cc_addr, to_list, cc_list, date, direction)
    VALUES (9001, '<route-sent>', '项目材料', 'me@example.test', '我',
            'zhangwei@example.test', 'lijing@example.test',
            '["zhangwei@example.test"]', '["lijing@example.test"]',
            '2026-09-16T09:11:00+08:00', 'outbound')
  `).run();
  // lijing is not in the address book: the name observed in received mail fills the gap.
  db.prepare(`
    INSERT INTO emails (message_id, subject, from_addr, from_name, to_addr, date, direction)
    VALUES ('<route-history>', '回复：项目材料', 'lijing@example.test', '李静', 'me@example.test',
            '2026-09-16T08:00:00+08:00', 'inbound')
  `).run();

  const detail = await app.inject({ method: "GET", url: "/api/emails/9001" });
  assert.equal(detail.statusCode, 200);
  assert.deepEqual(JSON.parse(detail.json().email.to_list), ["张伟 <zhangwei@example.test>"]);
  assert.deepEqual(JSON.parse(detail.json().email.cc_list), ["李静 <lijing@example.test>"]);
  assert.equal(detail.json().email.to_addr, "张伟 <zhangwei@example.test>");
  assert.equal(detail.json().email.cc_addr, "李静 <lijing@example.test>");

  const list = await app.inject({ method: "GET", url: "/api/emails?direction=outbound" });
  assert.equal(list.statusCode, 200);
  const row = list.json().results.find((item) => item.id === 9001);
  assert.equal(row.to_addr, "张伟 <zhangwei@example.test>");

  // Display-only: the stored row keeps the raw header values sent to the server.
  const stored = db.prepare("SELECT to_list, cc_list, to_addr, cc_addr FROM emails WHERE id = 9001").get();
  assert.equal(stored.to_list, '["zhangwei@example.test"]');
  assert.equal(stored.cc_list, '["lijing@example.test"]');
  assert.equal(stored.to_addr, "zhangwei@example.test");
  assert.equal(stored.cc_addr, "lijing@example.test");
});

test("PATCH /api/emails/triage atomically updates batch triage state and validates input", async () => {
  db.prepare(`
    INSERT INTO emails (id, message_id, subject, from_addr, from_name, to_addr, date, text_body, thread_id, direction, is_read)
    VALUES (8, '<route-8>', 'Second item', 'bob@example.com', 'Bob', 'me@example.com',
            '2026-08-10T09:30:00+08:00', 'second body', 'route-thread-2', 'inbound', 0)
  `).run();

  const headers = { "x-zymail-ui": "1", "sec-fetch-site": "same-origin" };
  const ok = await app.inject({
    method: "PATCH",
    url: "/api/emails/triage",
    headers,
    payload: { email_ids: [7, 8, 7], state: "handled" },
  });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().success, true);
  assert.deepEqual(ok.json().ids, [7, 8]);
  assert.equal(ok.json().state, "handled");
  assert.equal(ok.json().count, 2);

  const row7 = db.prepare("SELECT state, version FROM email_triage WHERE email_id = 7").get();
  const row8 = db.prepare("SELECT state, version FROM email_triage WHERE email_id = 8").get();
  const mail8 = db.prepare("SELECT is_read, local_read_override FROM emails WHERE id = 8").get();
  assert.equal(row7.state, "handled");
  assert.equal(row7.version, 2);
  assert.equal(row8.state, "handled");
  assert.equal(row8.version, 1);
  assert.equal(mail8.is_read, 1);
  assert.equal(mail8.local_read_override, 1);

  const badState = await app.inject({
    method: "PATCH",
    url: "/api/emails/triage",
    headers,
    payload: { email_ids: [7], state: "archived" },
  });
  assert.equal(badState.statusCode, 400);
  assert.equal(badState.json().code, "INVALID_STATE");

  const missingSnooze = await app.inject({
    method: "PATCH",
    url: "/api/emails/triage",
    headers,
    payload: { email_ids: [7], state: "snoozed" },
  });
  assert.equal(missingSnooze.statusCode, 400);
  assert.equal(missingSnooze.json().code, "INVALID_PARAMS");

  const forbidden = await app.inject({
    method: "PATCH",
    url: "/api/emails/triage",
    payload: { email_ids: [7], state: "open" },
  });
  assert.equal(forbidden.statusCode, 403);
  assert.equal(forbidden.json().code, "FORBIDDEN");

  const missing = await app.inject({
    method: "PATCH",
    url: "/api/emails/triage",
    headers,
    payload: { email_ids: [7, 999999], state: "spam" },
  });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().code, "NOT_FOUND");
  assert.deepEqual(missing.json().details, { missing_ids: [999999] });

  // Atomic rollback: 7 was not flipped to spam when 999999 failed.
  assert.equal(db.prepare("SELECT state FROM email_triage WHERE email_id = 7").get().state, "handled");
});
