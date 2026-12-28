import test from "node:test";
import assert from "node:assert/strict";
import { buildFocusFeed } from "../src/services/today-focus.js";

test("CST 今日截止进入 today；无日期独立待办进入 tracking", () => {
  const base = {
    version: 0,
    email_id: 7,
    status: "pending",
    priority: "normal",
    situation_id: null,
    planned_for: null,
    snoozed_until: null,
  };
  const feed = buildFocusFeed({
    asOf: "2026-09-07T16:30:00Z",
    timezone: "Asia/Shanghai",
    situations: [],
    directMails: [],
    actions: [
      { ...base, id: 1, description: "提交评估表", deadline: "2026-09-08" },
      { ...base, id: 2, description: "准备后续材料", deadline: null },
    ],
  });
  assert.deepEqual(feed.today.map((x) => x.key), ["action:1"]);
  assert.ok(feed.today[0].reasons.includes("due_today"));
  assert.deepEqual(feed.tracking.map((x) => x.key), ["action:2"]);
});

test("两子待办一张卡且 actions 数量正确，关联来源去重", () => {
  const base = { version: 0, status: "pending", priority: "normal", planned_for: null, snoozed_until: null };
  const feed = buildFocusFeed({
    asOf: "2026-09-08T09:00:00+08:00",
    timezone: "Asia/Shanghai",
    situations: [
      {
        situation_id: "sit_1",
        version: 1,
        title: "核心事项",
        status: "active",
        priority: "P1",
        deadline_at: null,
        next_follow_up_at: null,
        waiting_on: null,
        reviewed_inbound_id: 100,
        latest_inbound_id: 100,
        email_ids: [101, 102],
        thread_ids: ["th_1"],
      },
    ],
    directMails: [],
    actions: [
      { ...base, id: 10, email_id: 101, situation_id: "sit_1", description: "动作1", deadline: "2026-09-08" },
      { ...base, id: 11, email_id: 103, situation_id: "sit_1", description: "动作2", deadline: "2026-09-08" },
    ],
  });

  assert.equal(feed.today.length, 1);
  const card = feed.today[0];
  assert.equal(card.key, "situation:sit_1");
  assert.equal(card.actions.length, 2);
  // Email IDs deduplicated and sorted: 101, 102, 103
  assert.deepEqual(card.email_ids, [101, 102, 103]);
});

test("同线程不同事项不合并，独立展示", () => {
  const feed = buildFocusFeed({
    asOf: "2026-09-08T09:00:00+08:00",
    timezone: "Asia/Shanghai",
    situations: [
      {
        situation_id: "sit_a",
        version: 1,
        title: "事项A",
        status: "active",
        priority: "P1",
        deadline_at: "2026-09-08T18:00:00+08:00",
        next_follow_up_at: null,
        waiting_on: null,
        reviewed_inbound_id: 0,
        latest_inbound_id: 0,
        email_ids: [],
        thread_ids: ["shared_th"],
      },
      {
        situation_id: "sit_b",
        version: 1,
        title: "事项B",
        status: "active",
        priority: "P1",
        deadline_at: "2026-09-08T18:00:00+08:00",
        next_follow_up_at: null,
        waiting_on: null,
        reviewed_inbound_id: 0,
        latest_inbound_id: 0,
        email_ids: [],
        thread_ids: ["shared_th"],
      },
    ],
    directMails: [],
    actions: [],
  });

  const keys = feed.today.map((c) => c.key);
  assert.deepEqual(keys.sort(), ["situation:sit_a", "situation:sit_b"]);
});

test("snoozed 未到留在 tracking，到时提醒进入 today", () => {
  const base = { version: 0, email_id: 7, status: "pending", priority: "normal", situation_id: null, planned_for: null };
  const feed = buildFocusFeed({
    asOf: "2026-09-08T10:00:00+08:00",
    timezone: "Asia/Shanghai",
    situations: [],
    directMails: [],
    actions: [
      // Snoozed until future: stays in tracking
      { ...base, id: 21, description: "未来提醒", deadline: "2026-09-01", snoozed_until: "2026-09-08T14:00:00+08:00" },
      // Snoozed until past: arrives in today as reminder
      { ...base, id: 22, description: "到时提醒", deadline: null, snoozed_until: "2026-09-08T09:00:00+08:00" },
    ],
  });

  assert.deepEqual(feed.tracking.map((c) => c.key), ["action:21"]);
  assert.ok(feed.tracking[0].reasons.includes("snoozed"));

  assert.deepEqual(feed.today.map((c) => c.key), ["action:22"]);
  assert.ok(feed.today[0].reasons.includes("reminder"));
});

test("父事项暂缓但子待办到期时，卡片仍进入 today", () => {
  const feed = buildFocusFeed({
    asOf: "2026-09-08T10:00:00+08:00",
    timezone: "Asia/Shanghai",
    situations: [
      {
        situation_id: "sit_snooze",
        version: 1,
        title: "暂缓的事项",
        status: "snoozed",
        priority: "P1",
        deadline_at: null,
        next_follow_up_at: "2026-09-20T10:00:00+08:00",
        waiting_on: null,
        reviewed_inbound_id: 0,
        latest_inbound_id: 0,
        email_ids: [],
        thread_ids: [],
      },
    ],
    directMails: [],
    actions: [
      {
        id: 30,
        email_id: 1,
        version: 0,
        status: "pending",
        priority: "high",
        situation_id: "sit_snooze",
        description: "今天必须交付的子动作",
        deadline: "2026-09-08",
        planned_for: null,
        snoozed_until: null,
      },
    ],
  });

  assert.equal(feed.today.length, 1);
  assert.equal(feed.today[0].key, "situation:sit_snooze");
  assert.ok(feed.today[0].reasons.includes("due_today"));
  assert.ok(feed.today[0].reasons.includes("snoozed"));
});

test("done/skipped 待办与 completed/ignored 事项被排除，不进入任何分区", () => {
  const feed = buildFocusFeed({
    asOf: "2026-09-08T10:00:00+08:00",
    timezone: "Asia/Shanghai",
    situations: [
      {
        situation_id: "sit_done",
        version: 1,
        title: "已完成事项",
        status: "completed",
        priority: "P1",
        deadline_at: null,
        next_follow_up_at: null,
        waiting_on: null,
        reviewed_inbound_id: 0,
        latest_inbound_id: 0,
        email_ids: [],
        thread_ids: [],
      },
      {
        situation_id: "sit_ign",
        version: 1,
        title: "已忽略事项",
        status: "ignored",
        priority: "P2",
        deadline_at: null,
        next_follow_up_at: null,
        waiting_on: null,
        reviewed_inbound_id: 0,
        latest_inbound_id: 0,
        email_ids: [],
        thread_ids: [],
      },
    ],
    directMails: [],
    actions: [
      { id: 41, email_id: 1, version: 0, status: "done", priority: "normal", situation_id: null, description: "已做完", deadline: "2026-09-08", planned_for: null, snoozed_until: null },
      { id: 42, email_id: 1, version: 0, status: "skipped", priority: "normal", situation_id: null, description: "已跳过", deadline: "2026-09-08", planned_for: null, snoozed_until: null },
    ],
  });

  assert.equal(feed.today.length, 0);
  assert.equal(feed.review.length, 0);
  assert.equal(feed.tracking.length, 0);
});

test("坏日期待办可见并进入 review 分区", () => {
  const feed = buildFocusFeed({
    asOf: "2026-09-08T10:00:00+08:00",
    timezone: "Asia/Shanghai",
    situations: [],
    directMails: [],
    actions: [
      { id: 51, email_id: 1, version: 0, status: "pending", priority: "normal", situation_id: null, description: "非法月日", deadline: "2026-02-31", planned_for: null, snoozed_until: null },
      { id: 52, email_id: 1, version: 0, status: "pending", priority: "normal", situation_id: null, description: "乱码日期", deadline: "not-a-date", planned_for: null, snoozed_until: null },
    ],
  });

  assert.equal(feed.review.length, 2);
  assert.ok(feed.review[0].reasons.includes("invalid_date"));
  assert.ok(feed.review[1].reasons.includes("invalid_date"));
});

test("CST 午夜与年末跨年正确处理", () => {
  const base = { version: 0, email_id: 1, status: "pending", priority: "normal", situation_id: null, planned_for: null, snoozed_until: null };

  // UTC 2026-12-31 15:59:00Z -> CST 2026-12-31 23:59:00 (Year 2026)
  const feed1 = buildFocusFeed({
    asOf: "2026-12-31T15:59:00Z",
    timezone: "Asia/Shanghai",
    situations: [],
    directMails: [],
    actions: [
      { ...base, id: 61, description: "跨年前截止", deadline: "2026-12-31" },
    ],
  });
  assert.equal(feed1.today.length, 1);
  assert.ok(feed1.today[0].reasons.includes("due_today"));

  // UTC 2026-12-31 16:01:00Z -> CST 2027-01-01 00:01:00 (Year 2027 New Year)
  const feed2 = buildFocusFeed({
    asOf: "2026-12-31T16:01:00Z",
    timezone: "Asia/Shanghai",
    situations: [],
    directMails: [],
    actions: [
      { ...base, id: 62, description: "跨年后变逾期", deadline: "2026-12-31" },
      { ...base, id: 63, description: "元旦当天截止", deadline: "2027-01-01" },
    ],
  });
  assert.equal(feed2.today.length, 2);
  const card62 = feed2.today.find((c) => c.key === "action:62");
  const card63 = feed2.today.find((c) => c.key === "action:63");
  assert.ok(card62.reasons.includes("overdue"));
  assert.ok(card63.reasons.includes("due_today"));
});

test("完成父事项下的遗留 pending 待办独立展示，避免漏项", () => {
  const feed = buildFocusFeed({
    asOf: "2026-09-08T10:00:00+08:00",
    timezone: "Asia/Shanghai",
    situations: [
      {
        situation_id: "sit_closed_orphan",
        version: 2,
        title: "已结束的事项",
        status: "completed",
        priority: "P1",
        deadline_at: null,
        next_follow_up_at: null,
        waiting_on: null,
        reviewed_inbound_id: 0,
        latest_inbound_id: 0,
        email_ids: [],
        thread_ids: [],
      },
    ],
    directMails: [],
    actions: [
      {
        id: 71,
        email_id: 1,
        version: 0,
        status: "pending",
        priority: "normal",
        situation_id: "sit_closed_orphan",
        description: "遗留的动作",
        deadline: "2026-09-08",
        planned_for: null,
        snoozed_until: null,
      },
    ],
  });

  // Since parent is completed, the pending action is NOT swallowed and renders as an independent action card
  assert.equal(feed.today.length, 1);
  assert.equal(feed.today[0].key, "action:71");
  assert.ok(feed.today[0].reasons.includes("due_today"));
});

test("review 分区中的 direct_mail 按邮件时间倒序与数字 ID 倒序排列，避免 ASCII 字典序颠倒", () => {
  const feed = buildFocusFeed({
    asOf: "2026-09-08T10:00:00+08:00",
    timezone: "Asia/Shanghai",
    situations: [],
    directMails: [
      { id: 9, subject: "较早主送", from_name: "A", from_addr: "a@example.com", date: "2026-09-08T08:00:00+08:00", thread_id: "t9" },
      { id: 100, subject: "最新主送", from_name: "B", from_addr: "b@example.com", date: "2026-09-08T09:30:00+08:00", thread_id: "t100" },
    ],
    actions: [],
  });

  assert.deepEqual(feed.review.map((c) => c.key), ["email:100", "email:9"]);
});

test("未来 D+1..D+3（CST）截止的行动项与事项会透传为 upcoming 进入 today，D+4 留在 tracking，已暂缓不触发", () => {
  const feed = buildFocusFeed({
    asOf: "2026-09-08T10:00:00+08:00",
    timezone: "Asia/Shanghai",
    situations: [
      {
        situation_id: "sit_d2",
        version: 1,
        title: "两天后事项截止",
        status: "active",
        priority: "P1",
        deadline_at: "2026-09-10T18:00:00+08:00",
        next_follow_up_at: null,
        waiting_on: null,
        reviewed_inbound_id: 0,
        latest_inbound_id: 0,
        email_ids: [201],
        thread_ids: ["t201"],
      },
      {
        situation_id: "sit_d2_snoozed",
        version: 1,
        title: "暂缓中不透出",
        status: "snoozed",
        priority: "P1",
        deadline_at: "2026-09-10T18:00:00+08:00",
        next_follow_up_at: "2026-09-15T10:00:00+08:00",
        waiting_on: null,
        reviewed_inbound_id: 0,
        latest_inbound_id: 0,
        email_ids: [202],
        thread_ids: ["t202"],
      },
    ],
    directMails: [],
    actions: [
      {
        id: 80, email_id: 300, version: 0, status: "pending", priority: "normal",
        situation_id: null, description: "今日到期", deadline: "2026-09-08", planned_for: null, snoozed_until: null,
      },
      {
        id: 81, email_id: 301, version: 0, status: "pending", priority: "normal",
        situation_id: null, description: "明日截止 (D+1)", deadline: "2026-09-09", planned_for: null, snoozed_until: null,
      },
      {
        id: 82, email_id: 302, version: 0, status: "pending", priority: "normal",
        situation_id: null, description: "三天内截止 (D+3 时间戳)", deadline: "2026-09-11T17:00:00+08:00", planned_for: null, snoozed_until: null,
      },
      {
        id: 83, email_id: 303, version: 0, status: "pending", priority: "normal",
        situation_id: null, description: "今日计划但未设截止", deadline: null, planned_for: "2026-09-08", snoozed_until: null,
      },
      {
        id: 84, email_id: 304, version: 0, status: "pending", priority: "normal",
        situation_id: null, description: "四天后截止 (D+4)", deadline: "2026-09-12", planned_for: null, snoozed_until: null,
      },
    ],
  });

  const sitD2 = feed.upcoming.find((c) => c.key === "situation:sit_d2");
  const action81 = feed.upcoming.find((c) => c.key === "action:81");
  const action82 = feed.upcoming.find((c) => c.key === "action:82");
  assert.ok(sitD2?.reasons.includes("upcoming"));
  assert.ok(action81?.reasons.includes("upcoming"));
  assert.ok(action82?.reasons.includes("upcoming"));
  assert.equal(sitD2?.section, "upcoming");
  assert.equal(feed.today.find((c) => c.key === "situation:sit_d2"), undefined);
  assert.equal(feed.today.find((c) => c.key === "action:81"), undefined);

  const snoozed = feed.tracking.find((c) => c.key === "situation:sit_d2_snoozed");
  const d4 = feed.tracking.find((c) => c.key === "action:84");
  assert.ok(snoozed && !snoozed.reasons.includes("upcoming"));
  assert.ok(d4 && !d4.reasons.includes("upcoming"));

  // action:80 (due_today) and action:83 (planned) remain in today
  const todayKeys = feed.today.map((c) => c.key);
  assert.deepEqual(todayKeys, ["action:80", "action:83"]);

  // Upcoming ordering: D+1 action:81 -> D+2 situation:sit_d2 -> D+3 action:82
  const upcomingKeys = feed.upcoming.map((c) => c.key);
  assert.ok(upcomingKeys.indexOf("action:81") < upcomingKeys.indexOf("situation:sit_d2"));
  assert.ok(upcomingKeys.indexOf("situation:sit_d2") < upcomingKeys.indexOf("action:82"));
});

test("getEarliestTargetDate 统一按 CST 日期排序，避免 UTC 前一日 16:00-24:00 时间戳排在 CST 当日之前", () => {
  const feed = buildFocusFeed({
    asOf: "2026-09-08T10:00:00+08:00",
    timezone: "Asia/Shanghai",
    situations: [
      {
        situation_id: "sit_cst_d2",
        version: 1,
        title: "CST 9月10日 02:00 (UTC 9月9日 18:00Z)",
        status: "active",
        priority: "P1",
        deadline_at: "2026-09-09T18:00:00.000Z", // CST 2026-09-10 02:00
        next_follow_up_at: null,
        waiting_on: null,
        reviewed_inbound_id: 0,
        latest_inbound_id: 0,
        email_ids: [401],
        thread_ids: ["t401"],
      },
    ],
    directMails: [],
    actions: [
      {
        id: 90,
        email_id: 402,
        version: 0,
        status: "pending",
        priority: "normal",
        situation_id: null,
        description: "CST 9月9日 截止 (D+1)",
        deadline: "2026-09-09",
        planned_for: null,
        snoozed_until: null,
      },
    ],
  });

  const keys = feed.upcoming.map((c) => c.key);
  // action:90 is due 2026-09-09 CST (D+1), while sit_cst_d2 is due 2026-09-10 CST (D+2).
  // Without CST normalization, "2026-09-09T18:00:00.000Z" vs "2026-09-09" or "2026-09-10" would misorder.
  assert.deepEqual(keys, ["action:90", "situation:sit_cst_d2"]);
});

test("waiting 事项进入 feed.waiting；今日未读 P1 进入 review.today_p1", () => {
  const feed = buildFocusFeed({
    asOf: "2026-09-08T10:00:00+08:00",
    timezone: "Asia/Shanghai",
    situations: [
      {
        situation_id: "sit_wait",
        version: 1,
        title: "等待采购报价",
        status: "waiting",
        priority: "P1",
        deadline_at: null,
        next_follow_up_at: "2026-09-15",
        waiting_on: "供应商采购",
        reviewed_inbound_id: 10,
        latest_inbound_id: 10,
        email_ids: [501],
        thread_ids: ["t501"],
      },
    ],
    directMails: [
      {
        id: 601,
        subject: "未回复直接 P0",
        sender_name: "Boss",
        sender_email: "boss@example.com",
        level: "P0",
        triage_status: null,
        triage_snoozed_until: null,
        received_at: "2026-09-08T09:00:00+08:00",
        reply_status: "unreplied",
        pending_action_count: 0,
      },
    ],
    todayP1Mails: [
      {
        id: 603,
        subject: "今日未读 P1",
        sender_name: "Lead",
        sender_email: "lead@example.com",
        level: "P1",
        date: "2026-09-08T09:20:00+08:00",
        is_read: 0,
        reply_status: "unreplied",
        pending_action_count: 0,
      },
    ],
    actions: [],
  });

  const waitCard = feed.waiting.find((c) => c.key === "situation:sit_wait");
  assert.ok(waitCard);
  assert.equal(waitCard.section, "waiting");
  assert.ok(waitCard.reasons.includes("waiting"));

  const p0Card = feed.review.find((c) => c.key === "email:601");
  assert.ok(p0Card);
  assert.deepEqual(p0Card.reasons, ["direct_mail"]);

  const p1Card = feed.review.find((c) => c.key === "email:603");
  assert.ok(p1Card);
  assert.equal(p1Card.section, "review");
  assert.deepEqual(p1Card.reasons, ["today_p1"]);
});

test("waiting 事项覆盖的原邮件与已审阅同线程来信不再作为 ghost direct_mail/today_p1 浮回 review", () => {
  const feed = buildFocusFeed({
    asOf: "2026-09-08T10:00:00+08:00",
    timezone: "Asia/Shanghai",
    situations: [
      {
        situation_id: "sit_wait_cover",
        version: 2,
        title: "等待供应商确认",
        status: "waiting",
        priority: "P0",
        deadline_at: null,
        next_follow_up_at: "2026-09-12",
        waiting_on: "供应商",
        reviewed_inbound_id: 503,
        latest_inbound_id: 503,
        email_ids: [501],
        thread_ids: ["t501"],
      },
    ],
    directMails: [
      {
        id: 501,
        subject: "原始直接 P0 来信",
        thread_id: "t501",
        level: "P0",
        date: "2026-09-08T09:00:00+08:00",
      },
      {
        id: 503,
        subject: "Re: 已审阅的 P0 回复",
        thread_id: "t501",
        level: "P0",
        date: "2026-09-08T09:30:00+08:00",
      },
    ],
    todayP1Mails: [
      {
        id: 502,
        subject: "同线程已审阅 P1",
        thread_id: "t501",
        level: "P1",
        date: "2026-09-08T09:20:00+08:00",
        is_read: 0,
      },
    ],
    actions: [],
  });

  assert.equal(feed.waiting.length, 1);
  assert.equal(feed.review.length, 0);
});

test("TD-001: pending action moved to tracking or upcoming suppresses its source mail in review", () => {
  const feed = buildFocusFeed({
    asOf: "2026-09-08T10:00:00+08:00",
    timezone: "Asia/Shanghai",
    situations: [],
    directMails: [
      {
        id: 701,
        subject: "P0 源邮件（待办已移入跟踪）",
        thread_id: "t701",
        level: "P0",
        date: "2026-09-08T09:00:00+08:00",
      },
      {
        id: 702,
        subject: "P0 源邮件（待办在近期临期）",
        thread_id: "t702",
        level: "P0",
        date: "2026-09-08T09:10:00+08:00",
      },
    ],
    todayP1Mails: [],
    actions: [
      {
        id: 711,
        email_id: 701,
        version: 0,
        status: "pending",
        priority: "normal",
        situation_id: null,
        description: "无截止待办",
        deadline: null,
        planned_for: null,
        snoozed_until: null,
      },
      {
        id: 712,
        email_id: 702,
        version: 0,
        status: "pending",
        priority: "normal",
        situation_id: null,
        description: "两天后截止待办",
        deadline: "2026-09-10",
        planned_for: null,
        snoozed_until: null,
      },
    ],
  });

  assert.equal(feed.tracking.length, 1);
  assert.equal(feed.upcoming.length, 1);
  assert.equal(feed.review.length, 0);
  assert.equal(feed.today.length, 0);
});

