import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { findOpenSituationMatch, getTodayFocus, getWaitingCandidates } from "../src/services/today-focus.js";

test("getTodayFocus correctly aggregates, paginates >50 objects without truncation, and enforces snapshot conflict", () => {
  const db = createDatabase(":memory:");
  initSchema(db);

  const asOf = "2026-09-08T10:00:00+08:00";

  // 1. Insert seed mail
  db.prepare("INSERT INTO emails (id, message_id, subject, direction, date, is_read) VALUES (1, 'm-1', 'Base Mail', 'inbound', '2026-09-08', 0)").run();

  // 2. Insert 30 pending actions (25 due_today, 5 future)
  for (let i = 1; i <= 30; i++) {
    const deadline = i <= 25 ? "2026-09-08" : "2026-09-20";
    db.prepare(`
      INSERT INTO action_items (id, email_id, description, deadline, status, version)
      VALUES (?, 1, ?, ?, 'pending', 0)
    `).run(i + 10, `待办动作 #${i}`, deadline);
  }

  // 3. Insert 20 situations (10 due_today, 10 tracking)
  for (let j = 1; j <= 20; j++) {
    const deadlineAt = j <= 10 ? "2026-09-08T18:00:00+08:00" : "2026-09-25T18:00:00+08:00";
    db.prepare(`
      INSERT INTO situations (situation_id, version, title, description, priority, status, deadline_at, created_at, updated_at)
      VALUES (?, 1, ?, '', 'P1', 'active', ?, '2026-09-08', '2026-09-08')
    `).run(`sit_item_${j}`, `事项标题 #${j}`, deadlineAt);
  }

  // 4. Insert 5 P0 direct emails
  for (let k = 1; k <= 5; k++) {
    const eid = k + 100;
    db.prepare("INSERT INTO emails (id, message_id, subject, direction, date, is_read) VALUES (?, ?, ?, 'inbound', '2026-09-08', 0)")
      .run(eid, `p0-${k}`, `P0邮件 #${k}`);
    db.prepare("INSERT INTO classifications (email_id, level, classified_by) VALUES (?, 'P0', 'rule')").run(eid);
  }

  // First page: default page_size 20
  const page1 = getTodayFocus(db, { asOf, section: "today", page_size: 20, offset: 0 });
  // 25 actions + 10 situations = 35 total in today section
  assert.equal(page1.total, 35);
  assert.equal(page1.items.length, 20);
  assert.equal(page1.next_offset, 20);
  assert.ok(page1.snapshot_version);
  assert.equal(page1.action_count, 20);

  // Second page: offset 20
  const page2 = getTodayFocus(db, { asOf, section: "today", page_size: 20, offset: 20 });
  assert.equal(page2.total, 35);
  assert.equal(page2.items.length, 15);
  assert.equal(page2.next_offset, null);
  assert.equal(page2.snapshot_version, page1.snapshot_version);

  // Snapshot conflict detection
  assert.throws(
    () => getTodayFocus(db, { asOf, section: "today", snapshot_version: "invalid_hash_value" }),
    { code: "TODAY_SNAPSHOT_CHANGED", status: 409 }
  );

  // Counts verification across all sections
  assert.deepEqual(page1.counts.today, { work_count: 35, action_count: 25 });
  // 5 direct mails in review
  assert.deepEqual(page1.counts.review, { work_count: 5, action_count: 0 });
  // 5 future actions + 10 future situations = 15 in tracking
  assert.deepEqual(page1.counts.tracking, { work_count: 15, action_count: 5 });

  db.close();
});

test("getTodayFocus is strictly read-only and causes zero side effects across all tables", () => {
  const db = createDatabase(":memory:");
  initSchema(db);

  db.prepare("INSERT INTO emails (id, message_id, subject, direction, date, is_read) VALUES (1, 'm-1', 'Base Mail', 'inbound', '2026-09-08', 0)").run();
  db.prepare("INSERT INTO action_items (id, email_id, description, deadline, status, version) VALUES (1, 1, 'Action 1', '2026-09-08', 'pending', 0)").run();
  db.prepare("INSERT INTO situations (situation_id, version, title, description, priority, status, reviewed_inbound_id, created_at, updated_at) VALUES ('sit_1', 1, 'Sit 1', '', 'P1', 'active', 0, '2026-09-08', '2026-09-08')").run();

  const snapshotTables = ["emails", "action_items", "situations", "pipeline_cursors", "schema_migrations"];
  const beforeSnapshot = {};
  for (const table of snapshotTables) {
    beforeSnapshot[table] = db.prepare(`SELECT * FROM ${table}`).all();
  }

  // Execute queries across all sections
  getTodayFocus(db, { section: "today" });
  getTodayFocus(db, { section: "upcoming" });
  getTodayFocus(db, { section: "review" });
  getTodayFocus(db, { section: "waiting" });
  getTodayFocus(db, { section: "tracking" });

  for (const table of snapshotTables) {
    const after = db.prepare(`SELECT * FROM ${table}`).all();
    assert.deepEqual(after, beforeSnapshot[table], `Table ${table} must not be mutated by getTodayFocus`);
  }

  db.close();
});

test("getTodayFocus suppresses replied untouched P0 without pending actions, surfaces today unread P1, and hydrates email_summaries", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const asOf = "2026-09-08T10:00:00+08:00";

  // 1. Untouched replied P0 without pending action -> auto-suppressed
  db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, direction, thread_id, date, is_read) VALUES (1, 'p0-replied', '已回复无待办 P0', 'Boss', 'boss@example.com', 'inbound', 'thread-replied', '2026-09-08T08:00:00+08:00', 1)").run();
  db.prepare("INSERT INTO emails (id, message_id, subject, direction, thread_id, date, is_read) VALUES (2, 'p0-reply-out', 'Re: 已回复无待办 P0', 'outbound', 'thread-replied', '2026-09-08T08:30:00+08:00', 1)").run();
  db.prepare("INSERT INTO classifications (email_id, level, classified_by) VALUES (1, 'P0', 'rule')").run();

  // 2. Replied P0 WITH pending action -> still surfaced in review (or its action in today) + action hydrates email_summaries
  db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, direction, thread_id, date, is_read) VALUES (3, 'p0-act', '已回复有待办 P0', 'VP', 'vp@example.com', 'inbound', 'thread-act', '2026-09-08T08:10:00+08:00', 1)").run();
  db.prepare("INSERT INTO emails (id, message_id, subject, direction, thread_id, date, is_read) VALUES (4, 'p0-act-out', 'Re: 已回复有待办 P0', 'outbound', 'thread-act', '2026-09-08T08:40:00+08:00', 1)").run();
  db.prepare("INSERT INTO classifications (email_id, level, classified_by) VALUES (3, 'P0', 'rule')").run();
  db.prepare("INSERT INTO action_items (id, email_id, description, deadline, status, version) VALUES (50, 3, '提交报价单', '2026-09-08', 'pending', 0)").run();

  // 3. Today unread unreplied P1 -> surfaced as today_p1 in review
  db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, direction, thread_id, date, is_read) VALUES (5, 'p1-unread', '今日未读 P1', 'Lead', 'lead@example.com', 'inbound', 'thread-p1', '2026-09-08T09:15:00+08:00', 0)").run();
  db.prepare("INSERT INTO classifications (email_id, level, classified_by) VALUES (5, 'P1', 'rule')").run();

  const todayRes = getTodayFocus(db, { asOf, section: "today" });
  const actionCard = todayRes.items.find((c) => c.key === "action:50");
  assert.ok(actionCard);
  assert.ok(Array.isArray(actionCard.email_summaries));
  assert.equal(actionCard.email_summaries[0].subject, "已回复有待办 P0");

  const reviewRes = getTodayFocus(db, { asOf, section: "review" });
  assert.equal(reviewRes.items.find((c) => c.key === "email:1"), undefined);
  const p1Card = reviewRes.items.find((c) => c.key === "email:5");
  assert.ok(p1Card);
  assert.deepEqual(p1Card.reasons, ["today_p1"]);

  db.close();
});

test("delegated reply waiting situation stays in waiting, resurfaces in review on reply, and resurfaces in today on follow-up", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const sentAt = "2026-09-08T10:00:00+08:00";

  db.prepare(`
    INSERT INTO emails (id, message_id, subject, to_addr, direction, thread_id, date, is_read, text_body)
    VALUES (10, 'out-10@example.com', 'Re: 接口联调窗口确认', 'partner@example.com', 'outbound', 'th-delegate-10', ?, 1, '请周四前确认')
  `).run(sentAt);
  db.prepare(`
    INSERT INTO situations (situation_id, version, title, description, priority, status, waiting_on, next_follow_up_at, reviewed_inbound_id, created_at, updated_at)
    VALUES ('sit_wait_10', 1, '接口联调窗口确认', '', 'P1', 'waiting', 'partner@example.com', '2026-09-10T09:00:00+08:00', 0, ?, ?)
  `).run(sentAt, sentAt);
  db.prepare("INSERT INTO situation_emails (situation_id, email_id, created_at) VALUES ('sit_wait_10', 10, ?)").run(sentAt);
  db.prepare("INSERT INTO situation_threads (situation_id, thread_id, created_at) VALUES ('sit_wait_10', 'th-delegate-10', ?)").run(sentAt);

  // Day 0: before follow-up date and before reply -> stays quietly in waiting
  const day0Waiting = getTodayFocus(db, { asOf: "2026-09-08T15:00:00+08:00", section: "waiting" });
  assert.equal(day0Waiting.total, 1);
  assert.equal(day0Waiting.items[0].key, "situation:sit_wait_10");
  assert.equal(getTodayFocus(db, { asOf: "2026-09-08T15:00:00+08:00", section: "today" }).total, 0);
  assert.equal(getTodayFocus(db, { asOf: "2026-09-08T15:00:00+08:00", section: "review" }).total, 0);

  // Scenario A: follow-up deadline reached without reply -> resurfaces in today with follow_up
  const followUpToday = getTodayFocus(db, { asOf: "2026-09-10T09:30:00+08:00", section: "today" });
  assert.equal(followUpToday.total, 1);
  assert.equal(followUpToday.items[0].key, "situation:sit_wait_10");
  assert.ok(followUpToday.items[0].reasons.includes("follow_up"));

  // Scenario B: before follow-up, counterparty replies on same thread -> resurfaces in review with new_mail
  db.prepare(`
    INSERT INTO emails (id, message_id, subject, from_addr, direction, thread_id, date, is_read, text_body)
    VALUES (11, 'in-11@example.com', 'Re: 接口联调窗口确认', 'partner@example.com', 'inbound', 'th-delegate-10', '2026-09-09T11:00:00+08:00', 0, '周五凌晨两点可以')
  `).run();
  const replyReview = getTodayFocus(db, { asOf: "2026-09-09T11:30:00+08:00", section: "review" });
  assert.equal(replyReview.total, 1);
  assert.equal(replyReview.items[0].key, "situation:sit_wait_10");
  assert.ok(replyReview.items[0].reasons.includes("new_mail"));

  db.close();
});

test("getWaitingCandidates returns recent unreplied outbound threads excluding already-tracked situations", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const asOf = "2026-09-08T18:00:00+08:00";

  db.prepare(`
    INSERT INTO emails (id, message_id, subject, to_addr, direction, thread_id, date, is_read, text_body)
    VALUES
      (1, 'm1@example.com', '待回复外部沟通', 'alice@example.com', 'outbound', 'th-1', '2026-09-08T09:00:00+08:00', 1, '请确认方案'),
      (2, 'm2@example.com', '已跟踪外部沟通', 'bob@example.com', 'outbound', 'th-2', '2026-09-08T09:10:00+08:00', 1, '请查收'),
      (3, 'm3@example.com', '老邮件超过7天', 'old@example.com', 'outbound', 'th-3', '2026-08-20T09:00:00+08:00', 1, '旧邮件')
  `).run();
  db.prepare(`
    INSERT INTO situations (situation_id, version, title, description, priority, status, waiting_on, created_at, updated_at)
    VALUES ('sit_tracked', 1, '已跟踪外部沟通', '', 'P1', 'waiting', 'bob@example.com', '2026-09-08', '2026-09-08')
  `).run();
  db.prepare("INSERT INTO situation_threads (situation_id, thread_id, created_at) VALUES ('sit_tracked', 'th-2', '2026-09-08')").run();

  const res = getWaitingCandidates(db, { asOf, limit: 20 });
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].email_id, 1);
  assert.equal(res.items[0].thread_id, "th-1");
  assert.equal(res.items[0].to_addr, "alice@example.com");

  db.close();
});

test("findOpenSituationMatch prioritizes thread match, ignores closed situations, and hydrates latest_inbound_id", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const nowIso = "2026-09-08T10:00:00+08:00";

  db.prepare(`
    INSERT INTO emails (id, message_id, subject, from_addr, to_addr, direction, thread_id, date, is_read, text_body)
    VALUES
      (31, 'm31@example.com', '发件', 'me@example.com', 'partner@example.com', 'outbound', 'th-match', ?, 1, '已发送'),
      (32, 'm32@example.com', 'Re: 发件', 'partner@example.com', 'me@example.com', 'inbound', 'th-match', ?, 0, '收到并回复')
  `).run(nowIso, nowIso);

  db.prepare(`
    INSERT INTO situations (situation_id, version, title, description, priority, status, waiting_on, reviewed_inbound_id, created_at, updated_at)
    VALUES
      ('sit_closed', 1, '已结事项', '', 'P1', 'completed', 'partner@example.com', 0, ?, ?),
      ('sit_open', 2, '联调跟进', '', 'P1', 'waiting', 'partner@example.com', 30, ?, ?)
  `).run(nowIso, nowIso, nowIso, nowIso);
  db.prepare("INSERT INTO situation_threads (situation_id, thread_id, created_at) VALUES ('sit_closed', 'th-match', ?)").run(nowIso);
  db.prepare("INSERT INTO situation_threads (situation_id, thread_id, created_at) VALUES ('sit_open', 'th-match', ?)").run(nowIso);
  db.prepare("INSERT INTO situation_emails (situation_id, email_id, created_at) VALUES ('sit_open', 31, ?)").run(nowIso);

  const byThread = findOpenSituationMatch(db, { threadIds: ["th-match"] });
  assert.equal(byThread.situation?.situation_id, "sit_open");
  assert.equal(byThread.situation?.version, 2);
  assert.equal(byThread.situation?.reviewed_inbound_id, 30);
  assert.equal(byThread.situation?.latest_inbound_id, 32);
  assert.deepEqual(byThread.situation?.email_ids, [31]);
  assert.deepEqual(byThread.situation?.thread_ids, ["th-match"]);

  const byEmailOnly = findOpenSituationMatch(db, { emailIds: [31] });
  assert.equal(byEmailOnly.situation?.situation_id, "sit_open");

  const emptyRes = findOpenSituationMatch(db, { emailIds: [], threadIds: [] });
  assert.equal(emptyRes.situation, null);

  db.close();
});

test("TD-001: completing the last pending action suppresses its source P0/P1 email unless explicitly reopened", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const asOf = "2026-09-08T10:00:00+08:00";

  db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, direction, thread_id, date, is_read) VALUES (201, 'p0-done-act', '完成待办的 P0', 'Lead', 'lead@example.com', 'inbound', 'th-p0-done', '2026-09-08T08:00:00+08:00', 0)").run();
  db.prepare("INSERT INTO classifications (email_id, level, classified_by) VALUES (201, 'P0', 'rule')").run();
  db.prepare("INSERT INTO action_items (id, email_id, description, deadline, status, version) VALUES (211, 201, '提交报告', '2026-09-08', 'pending', 0)").run();

  db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, direction, thread_id, date, is_read) VALUES (202, 'p1-done-act', '完成待办的 P1', 'Peer', 'peer@example.com', 'inbound', 'th-p1-done', '2026-09-08T09:00:00+08:00', 0)").run();
  db.prepare("INSERT INTO classifications (email_id, level, classified_by) VALUES (202, 'P1', 'rule')").run();
  db.prepare("INSERT INTO action_items (id, email_id, description, deadline, status, version) VALUES (212, 202, '核对参数', '2026-09-08', 'pending', 0)").run();

  // Before completion: both appear in today, neither in review
  let todayRes = getTodayFocus(db, { asOf, section: "today" });
  let reviewRes = getTodayFocus(db, { asOf, section: "review" });
  assert.equal(todayRes.total, 2);
  assert.equal(reviewRes.total, 0);

  // After completion: neither resurfaces as a ghost mail in review
  db.prepare("UPDATE action_items SET status = 'done', version = 1 WHERE id IN (211, 212)").run();
  todayRes = getTodayFocus(db, { asOf, section: "today" });
  reviewRes = getTodayFocus(db, { asOf, section: "review" });
  assert.equal(todayRes.total, 0);
  assert.equal(reviewRes.total, 0);

  // Undoing back to pending returns action to today cleanly
  db.prepare("UPDATE action_items SET status = 'pending', version = 2 WHERE id = 211").run();
  todayRes = getTodayFocus(db, { asOf, section: "today" });
  reviewRes = getTodayFocus(db, { asOf, section: "review" });
  assert.equal(todayRes.total, 1);
  assert.equal(reviewRes.total, 0);

  // Explicitly marking email triage state = 'open' keeps mail visible in review
  db.prepare("UPDATE action_items SET status = 'done', version = 3 WHERE id = 211").run();
  db.prepare("INSERT INTO email_triage (email_id, state, version, updated_at) VALUES (201, 'open', 1, datetime('now'))").run();
  reviewRes = getTodayFocus(db, { asOf, section: "review" });
  assert.deepEqual(reviewRes.items.map((c) => c.key), ["email:201"]);

  db.close();
});
