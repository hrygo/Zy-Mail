import assert from "node:assert/strict";
import test from "node:test";

import { buildWebuiServer } from "../src/webui/server.js";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { newPublicId } from "../src/workspace/ids.js";

const AS_OF = "2026-09-05T04:00:00.000Z";
const TIMEZONE = "Asia/Shanghai";
const HOST = "127.0.0.1:12345";

function tableCounts(db) {
  const tables = db.prepare(`
    SELECT name
    FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
    ORDER BY name
  `).all().map(({ name }) => name);
  return Object.fromEntries(tables.map((table) => [
    table,
    Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count),
  ]));
}

function insertEmail(db, {
  subject,
  date,
  direction = "inbound",
  threadId = null,
} = {}) {
  return db.prepare(`
    INSERT INTO emails (subject, date, direction, thread_id)
    VALUES (?, ?, ?, ?)
    RETURNING id
  `).get(subject, date, direction, threadId).id;
}

function insertSituation(db, {
  situationId = newPublicId("sit"),
  title,
  priority = "P1",
  status = "active",
  deadlineAt = null,
  updatedAt = "2026-09-04T12:00:00.000Z",
  emailIds = [],
  threadIds = [],
} = {}) {
  db.prepare(`
    INSERT INTO situations
      (situation_id, version, title, description, priority, status,
       deadline_at, created_at, updated_at)
    VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    situationId,
    title,
    `${title} description`,
    priority,
    status,
    deadlineAt,
    updatedAt,
    updatedAt,
  );

  for (const emailId of emailIds) {
    db.prepare("INSERT INTO situation_emails (situation_id, email_id, created_at) VALUES (?, ?, ?)")
      .run(situationId, emailId, updatedAt);
  }
  for (const threadId of threadIds) {
    db.prepare("INSERT INTO situation_threads (situation_id, thread_id, created_at) VALUES (?, ?, ?)")
      .run(situationId, threadId, updatedAt);
  }
  return situationId;
}

function emptySituationToday() {
  return {
    schema_version: 1,
    as_of: AS_OF,
    timezone: TIMEZONE,
    total: 0,
    items: [],
  };
}

test("GET /api/today includes injected Situation Today results and preserves existing blocks", async (t) => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const calls = [];
  const situationTodayService = {
    list(options) {
      calls.push(options);
      return emptySituationToday();
    },
  };
  const app = await buildWebuiServer({
    db,
    workspaceSituationTodayService: situationTodayService,
    backgroundSync: false,
  });
  t.after(async () => {
    await app.close();
    db.close();
  });

  const response = await app.inject({
    method: "GET",
    url: `/api/today?as_of=${encodeURIComponent(AS_OF)}&timezone=${encodeURIComponent(TIMEZONE)}`,
  });

  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.deepEqual(calls, [{ as_of: AS_OF, timezone: TIMEZONE }]);
  assert.deepEqual(body.situations, emptySituationToday());
  assert.deepEqual(body.actions, { total: 0, items: [] });
  assert.deepEqual(body.open_p0, { total: 0, items: [] });
  assert.deepEqual(body.unread_threads, { total: 0, items: [] });
  assert.deepEqual(body.failures, { total: 0, items: [] });
  assert.ok(body.system_status);
  assert.ok(body.latest_report === null || typeof body.latest_report === "object");
  assert.deepEqual(Object.keys(body).sort(), [
    "actions",
    "failures",
    "generated_at",
    "latest_report",
    "open_p0",
    "situations",
    "system_status",
    "unread_threads",
  ]);
});

test("GET /api/today orders Situations by attention and marks linked new mail", async (t) => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const newMailId = insertEmail(db, {
    subject: "新邮件",
    date: "2026-09-05T00:30:00.000Z",
    threadId: "situation-route-thread",
  });
  const dueId = insertSituation(db, {
    title: "当天到期",
    priority: "P0",
    deadlineAt: "2026-09-05T12:00:00+08:00",
  });
  const newMailSituationId = insertSituation(db, {
    title: "收到新邮件",
    priority: "P0",
    emailIds: [newMailId],
    threadIds: ["situation-route-thread"],
  });
  const openId = insertSituation(db, {
    title: "普通事项",
    priority: "P0",
    updatedAt: "2026-09-04T10:00:00.000Z",
  });
  const app = await buildWebuiServer({ db, backgroundSync: false });
  t.after(async () => {
    await app.close();
    db.close();
  });
  const before = tableCounts(db);

  const response = await app.inject({
    method: "GET",
    url: `/api/today?as_of=${encodeURIComponent(AS_OF)}&timezone=${encodeURIComponent(TIMEZONE)}`,
  });

  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.situations.as_of, AS_OF);
  assert.equal(body.situations.timezone, TIMEZONE);
  assert.equal(body.situations.total, 3);
  assert.deepEqual(body.situations.items.map((item) => item.situation.situation_id), [dueId, newMailSituationId, openId]);
  const newMailItem = body.situations.items[1];
  assert.equal(newMailItem.attention.kind, "new_mail");
  assert.equal(newMailItem.attention.has_new_linked_mail, true);
  assert.equal(newMailItem.attention.latest_linked_inbound_at, "2026-09-05T00:30:00.000Z");
  assert.deepEqual(tableCounts(db), before);
});

test("GET /api/today rejects unknown, duplicate, and invalid query values with safe errors", async (t) => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const app = await buildWebuiServer({ db, backgroundSync: false });
  t.after(async () => {
    await app.close();
    db.close();
  });

  const requests = [
    ["unknown query", "/api/today?unexpected=value", "INVALID_QUERY"],
    ["duplicate as_of", `/api/today?as_of=${encodeURIComponent(AS_OF)}&as_of=${encodeURIComponent(AS_OF)}`, "INVALID_QUERY"],
    ["duplicate timezone", `/api/today?timezone=${encodeURIComponent(TIMEZONE)}&timezone=${encodeURIComponent(TIMEZONE)}`, "INVALID_QUERY"],
    ["invalid timestamp", "/api/today?as_of=2026-09-05", "AS_OF_INVALID"],
    ["invalid timezone", "/api/today?timezone=Not%2FA%20Timezone", "TIMEZONE_INVALID"],
  ];

  for (const [name, url, code] of requests) {
    await t.test(name, async () => {
      const response = await app.inject({ method: "GET", url });
      assert.equal(response.statusCode, 400);
      const body = response.json();
      assert.equal(body.code, code);
      assert.equal(typeof body.message, "string");
      assert.deepEqual(Object.keys(body).sort(), ["code", "message"]);
      assert.doesNotMatch(body.message, /SQL|sqlite|\/Users\/|Zy-Mail|select|insert/i);
    });
  }
});

test("GET /api/today remains loopback-readonly under strict host mode", async (t) => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const app = await buildWebuiServer({
    db,
    strictHost: true,
    localSessionHosts: [HOST],
    backgroundSync: false,
  });
  t.after(async () => {
    await app.close();
    db.close();
  });

  const response = await app.inject({
    method: "GET",
    url: "/api/today",
    headers: { host: HOST },
  });
  assert.equal(response.statusCode, 200);
  assert.ok(response.json().situations);
});
