import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { newPublicId } from "../src/workspace/ids.js";
import { createSituationTodayService } from "../src/workspace/situation-today.js";

const CLOCK_ISO = "2026-09-05T00:00:00.000Z";
const LOCAL_AS_OF = "2026-09-05T00:00:00.000Z";

function fixture(t) {
  const db = createDatabase(":memory:");
  initSchema(db);
  const todayService = createSituationTodayService({ db, clock: () => CLOCK_ISO });
  t.after(() => db.close());
  return { db, todayService };
}

function insertEmail(db, {
  subject = "邮件",
  date = "2026-09-04T00:00:00.000Z",
  direction = "inbound",
  threadId = null,
  from = null,
  to = null,
  text = "PRIVATE BODY MUST NOT ESCAPE",
  emlFile = "/private/mail.eml",
  apiMid = "remote-mid",
} = {}) {
  return db.prepare(`
    INSERT INTO emails
      (subject, from_addr, to_addr, date, text_body, eml_file, api_mid, thread_id, direction)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING id
  `).get(subject, from, to, date, text, emlFile, apiMid, threadId, direction).id;
}

function insertSituation(db, {
  situationId = newPublicId("sit"),
  title = "事项",
  description = "当前情况",
  priority = "P1",
  status = "active",
  deadlineAt = null,
  nextFollowUpAt = null,
  waitingOn = null,
  createdAt = CLOCK_ISO,
  updatedAt = CLOCK_ISO,
  emailIds = [],
  threadIds = [],
} = {}) {
  db.prepare(`
    INSERT INTO situations
      (situation_id, version, title, description, priority, status,
       deadline_at, next_follow_up_at, waiting_on, created_at, updated_at)
    VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    situationId,
    title,
    description,
    priority,
    status,
    deadlineAt,
    nextFollowUpAt,
    waitingOn,
    createdAt,
    updatedAt,
  );
  for (const emailId of emailIds) {
    db.prepare("INSERT INTO situation_emails (situation_id, email_id, created_at) VALUES (?, ?, ?)")
      .run(situationId, emailId, createdAt);
  }
  for (const threadId of threadIds) {
    db.prepare("INSERT INTO situation_threads (situation_id, thread_id, created_at) VALUES (?, ?, ?)")
      .run(situationId, threadId, createdAt);
  }
  return situationId;
}

function tableCounts(db) {
  return Object.fromEntries([
    "situations",
    "situation_emails",
    "situation_threads",
    "situation_status_history",
    "emails",
    "workspace_events",
    "action_items",
    "pipeline_cursors",
  ].map((table) => [table, Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count)]));
}

test("Today returns only actionable states and due snoozes by the requested local calendar date", (t) => {
  const { db, todayService } = fixture(t);
  const oldEmail = insertEmail(db);
  const activeId = insertSituation(db, { status: "active", priority: "P0", title: "进行中" });
  const waitingId = insertSituation(db, { status: "waiting", waitingOn: "财务", priority: "P1", title: "等待中" });
  const dueSnoozeId = insertSituation(db, {
    status: "snoozed",
    nextFollowUpAt: "2026-09-04T16:00:00.000Z",
    priority: "P2",
    title: "当天跟进",
  });
  const futureSnoozeId = insertSituation(db, {
    status: "snoozed",
    nextFollowUpAt: "2026-09-05T16:00:00.000Z",
    title: "明天跟进",
  });
  const completedId = insertSituation(db, { status: "completed", title: "已完成" });
  const ignoredId = insertSituation(db, { status: "ignored", title: "已忽略" });
  db.prepare("INSERT INTO situation_emails (situation_id, email_id, created_at) VALUES (?, ?, ?)")
    .run(activeId, oldEmail, CLOCK_ISO);

  const result = todayService.list({ as_of: LOCAL_AS_OF, timezone: "Asia/Shanghai", limit: 50 });

  assert.equal(result.schema_version, 1);
  assert.equal(result.as_of, LOCAL_AS_OF);
  assert.equal(result.timezone, "Asia/Shanghai");
  assert.equal(result.total, 3);
  assert.deepEqual(result.items.map((item) => item.situation.situation_id).sort(), [activeId, dueSnoozeId, waitingId].sort());
  assert.ok(!result.items.some((item) => [futureSnoozeId, completedId, ignoredId].includes(item.situation.situation_id)));
  const activeItem = result.items.find((item) => item.situation.situation_id === activeId);
  assert.deepEqual(activeItem.links, { email_ids: [oldEmail], thread_ids: [] });
  assert.equal(activeItem.attention.has_new_linked_mail, false);
});

test("Today compares snoozes and output as_of using the supplied IANA timezone", (t) => {
  const { db, todayService } = fixture(t);
  const beforeLocalMidnight = insertSituation(db, {
    status: "snoozed",
    nextFollowUpAt: "2026-09-04T15:59:59.000Z",
    title: "上海昨日",
  });
  const sameLocalDate = insertSituation(db, {
    status: "snoozed",
    nextFollowUpAt: "2026-09-04T16:00:00.000Z",
    title: "上海今日",
  });
  const nextLocalDate = insertSituation(db, {
    status: "snoozed",
    nextFollowUpAt: "2026-09-05T16:00:00.000Z",
    title: "上海明日",
  });

  const shanghai = todayService.list({ as_of: "2026-09-04T16:00:00Z", timezone: "Asia/Shanghai", limit: 50 });
  assert.deepEqual(shanghai.items.map((item) => item.situation.situation_id).sort(), [beforeLocalMidnight, sameLocalDate].sort());

  const newYork = todayService.list({ as_of: "2026-09-04T03:59:59Z", timezone: "America/New_York", limit: 50 });
  assert.equal(newYork.total, 0);
  assert.ok(!newYork.items.some((item) => item.situation.situation_id === nextLocalDate));
});

test("Today marks new inbound mail once across direct email and thread links", (t) => {
  const { db, todayService } = fixture(t);
  const directEmail = insertEmail(db, {
    subject: "旧邮件",
    date: "2026-09-04T10:00:00.000Z",
    threadId: "thread-a",
  });
  const newEmail = insertEmail(db, {
    subject: "新邮件",
    date: "2026-09-05T00:30:00.000Z",
    threadId: "thread-a",
    from: "private@example.invalid",
    to: "me@example.invalid",
  });
  insertEmail(db, {
    subject: "未来邮件不应进入快照",
    date: "2026-09-05T04:00:00.000Z",
    threadId: "thread-a",
  });
  const situationId = insertSituation(db, {
    status: "active",
    updatedAt: "2026-09-04T12:00:00.000Z",
    emailIds: [directEmail, newEmail],
    threadIds: ["thread-a"],
  });

  const [item] = todayService.list({ as_of: "2026-09-05T03:00:00Z" }).items;

  assert.deepEqual(item.links, { email_ids: [directEmail, newEmail], thread_ids: ["thread-a"] });
  assert.equal(item.attention.kind, "new_mail");
  assert.equal(item.attention.has_new_linked_mail, true);
  assert.equal(item.attention.latest_linked_inbound_at, "2026-09-05T00:30:00.000Z");
  assert.equal(item.situation.status, "active");
  assert.equal(item.situation.title, "事项");
  assert.equal(Object.hasOwn(item, "body"), false);
  assert.equal(Object.hasOwn(item.situation, "from_addr"), false);
  assert.equal(Object.hasOwn(item.situation, "description"), true);
  assert.equal(Object.hasOwn(item.situation, "eml_file"), false);
});

test("Today de-duplicates a mail linked directly and through a thread", (t) => {
  const { db, todayService } = fixture(t);
  const emailId = insertEmail(db, { date: "2026-09-05T01:00:00.000Z", threadId: "thread-one" });
  const situationId = insertSituation(db, {
    emailIds: [emailId],
    threadIds: ["thread-one"],
    updatedAt: "2026-09-04T00:00:00.000Z",
  });

  const [item] = todayService.list({ as_of: "2026-09-05T02:00:00Z" }).items;

  assert.equal(item.situation.situation_id, situationId);
  assert.equal(item.attention.has_new_linked_mail, true);
  assert.equal(item.attention.latest_linked_inbound_at, "2026-09-05T01:00:00.000Z");
});

test("Today sorts overdue, due, new mail, and open by priority, recency, and stable ID, then applies limit", (t) => {
  const { db, todayService } = fixture(t);
  const overdueId = insertSituation(db, {
    title: "逾期",
    priority: "P2",
    deadlineAt: "2026-09-04T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
  });
  const dueId = insertSituation(db, {
    title: "到期",
    priority: "P1",
    deadlineAt: "2026-09-05T00:00:00.000Z",
    updatedAt: "2026-09-03T00:00:00.000Z",
  });
  const newMailEmail = insertEmail(db, { date: "2026-09-05T00:00:00.000Z", threadId: "thread-new" });
  const newMailId = insertSituation(db, {
    title: "新邮件",
    priority: "P2",
    updatedAt: "2026-09-04T00:00:00.000Z",
    emailIds: [newMailEmail],
  });
  const openP0Id = insertSituation(db, {
    title: "开放 P0",
    priority: "P0",
    updatedAt: "2026-09-04T23:00:00.000Z",
  });
  const openP1Id = insertSituation(db, {
    title: "开放 P1",
    priority: "P1",
    updatedAt: "2026-09-04T22:00:00.000Z",
  });
  const openP2Id = insertSituation(db, {
    title: "开放 P2",
    priority: "P2",
    updatedAt: "2026-09-04T21:00:00.000Z",
  });

  const result = todayService.list({ limit: 5 });

  assert.equal(result.total, 6);
  assert.equal(result.items.length, 5);
  assert.deepEqual(result.items.map((item) => item.situation.situation_id), [overdueId, dueId, newMailId, openP0Id, openP1Id]);
  assert.ok(!result.items.some((item) => item.situation.situation_id === openP2Id));
});

test("Today validates as_of, timezone, and limit without touching any tables", (t) => {
  const { db, todayService } = fixture(t);
  const before = tableCounts(db);
  const invalidInputs = [
    { as_of: "2026-09-05T00:00:00" },
    { as_of: "2026-09-05" },
    { as_of: "not-a-timestamp" },
    { as_of: "2026-02-30T00:00:00Z" },
    { as_of: "2026-09-05T00:00:00+0800" },
    { timezone: "Not/AZone" },
    { timezone: "UTC+8" },
    { limit: 0 },
    { limit: 51 },
    { limit: 1.5 },
    { limit: "5" },
  ];

  for (const input of invalidInputs) {
    assert.throws(() => todayService.list(input), (error) => ["AS_OF_INVALID", "TIMEZONE_INVALID", "LIMIT_INVALID"].includes(error.code));
  }
  assert.deepEqual(tableCounts(db), before);
});

test("Today uses the clock when as_of is omitted and performs only reads", (t) => {
  const { db } = fixture(t);
  const readOnlyService = createSituationTodayService({ db, clock: () => new Date(CLOCK_ISO) });
  insertSituation(db, { status: "active" });
  const before = tableCounts(db);

  const result = readOnlyService.list();

  assert.equal(result.as_of, CLOCK_ISO);
  assert.deepEqual(tableCounts(db), before);
});
