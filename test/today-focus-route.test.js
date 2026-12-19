import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { buildWebuiServer } from "../src/webui/server.js";
import { assertContract } from "../src/contracts/index.js";

let db;
let app;

beforeEach(async () => {
  db = createDatabase(":memory:");
  initSchema(db);
});

afterEach(async () => {
  if (app) await app.close();
  if (db) db.close();
});

test("GET /api/today/focus accepts default query and responds with no-store and valid contract", async () => {
  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO emails (id, subject, date, direction, thread_id)
    VALUES (1, '今日邮件', '2026-09-08T10:00:00+08:00', 'inbound', 'thread-1')
  `).run();
  db.prepare(`
    INSERT INTO action_items (id, email_id, description, deadline, priority, status, version)
    VALUES (1, 1, '今日必须完成', '2026-09-08', 'high', 'pending', 0)
  `).run();
  db.prepare(`
    INSERT INTO situations (situation_id, version, title, description, priority, status, deadline_at, created_at, updated_at)
    VALUES ('sit_1', 1, '关键事项', '事项说明详情', 'P0', 'active', '2026-09-08T18:00:00+08:00', ?, ?)
  `).run(nowIso, nowIso);
  db.prepare(`
    INSERT INTO emails (id, subject, from_name, from_addr, date, direction, thread_id, text_body)
    VALUES (2, '直接 P0 邮件', 'Boss', 'boss@example.com', ?, 'inbound', 'thread-2', '请尽快审阅')
  `).run(nowIso);
  db.prepare(`
    INSERT INTO classifications (email_id, level, classified_by)
    VALUES (2, 'P0', 'rule')
  `).run();

  app = await buildWebuiServer({ db, backgroundSync: false });

  const res = await app.inject({ method: "GET", url: "/api/today/focus" });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["cache-control"], "no-store");

  const body = res.json();
  assert.equal(body.schema_version, 1);
  assert.equal(body.section, "today");
  assert.ok(body.snapshot_version);
  assert.equal(body.total, 2);
  assert.equal(body.action_count, 1);
  assert.equal(body.items.length, 2);
  assert.deepEqual(body.counts.today, { work_count: 2, action_count: 1 });

  assert.doesNotThrow(() => assertContract("today-focus-v1", body));

  const reviewRes = await app.inject({ method: "GET", url: "/api/today/focus?section=review" });
  assert.equal(reviewRes.statusCode, 200);
  const reviewBody = reviewRes.json();
  assert.equal(reviewBody.total, 1);
  assert.equal(reviewBody.items[0].key, "email:2");
  assert.doesNotThrow(() => assertContract("today-focus-v1", reviewBody));
});

test("GET /api/today/focus rejects invalid parameters with 400", async () => {
  app = await buildWebuiServer({ db, backgroundSync: false });

  const invalidUrls = [
    "/api/today/focus?section=invalid",
    "/api/today/focus?page_size=0",
    "/api/today/focus?page_size=51",
    "/api/today/focus?page_size=abc",
    "/api/today/focus?offset=-1",
    "/api/today/focus?offset=xyz",
    "/api/today/focus?unknown_param=1",
    "/api/today/focus?section=today&section=review",
  ];

  for (const url of invalidUrls) {
    const res = await app.inject({ method: "GET", url });
    assert.equal(res.statusCode, 400, `expected 400 for ${url}, got ${res.statusCode}`);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.equal(res.json().code, "INVALID_QUERY");
  }
});

test("GET /api/today/focus supports section, page_size, and offset options", async () => {
  const recorded = [];
  const mockService = {
    async getTodayFocus(_db, options) {
      recorded.push(options);
      return {
        schema_version: 1,
        as_of: "2026-09-08T10:00:00.000Z",
        timezone: "Asia/Shanghai",
        snapshot_version: "sha256:test",
        section: options.section,
        items: [],
        total: 0,
        action_count: 0,
        next_offset: null,
        counts: {
          today: { work_count: 0, action_count: 0 },
          review: { work_count: 0, action_count: 0 },
          tracking: { work_count: 0, action_count: 0 },
        },
      };
    },
  };

  app = await buildWebuiServer({ db, backgroundSync: false, todayFocusService: mockService });

  const res = await app.inject({
    method: "GET",
    url: "/api/today/focus?section=review&page_size=15&offset=30&snapshot_version=sha256:abc",
  });
  assert.equal(res.statusCode, 200);
  assert.equal(recorded.length, 1);
  assert.deepEqual(recorded[0], {
    section: "review",
    page_size: 15,
    offset: 30,
    snapshot_version: "sha256:abc",
  });
});

test("GET /api/today/focus returns 409 when snapshot changes", async () => {
  const mockService = {
    async getTodayFocus() {
      const err = new Error("Today snapshot has changed");
      err.code = "TODAY_SNAPSHOT_CHANGED";
      err.details = { expected: "sha256:old", actual: "sha256:new" };
      throw err;
    },
  };

  app = await buildWebuiServer({ db, backgroundSync: false, todayFocusService: mockService });

  const res = await app.inject({
    method: "GET",
    url: "/api/today/focus?snapshot_version=sha256:old",
  });
  assert.equal(res.statusCode, 409);
  assert.equal(res.headers["cache-control"], "no-store");
  const body = res.json();
  assert.equal(body.code, "TODAY_SNAPSHOT_CHANGED");
  assert.deepEqual(body.details, { expected: "sha256:old", actual: "sha256:new" });
});

test("GET /api/today/focus returns 500 on internal service error, never empty 200", async () => {
  const mockService = {
    async getTodayFocus() {
      throw new Error("Database disk full");
    },
  };

  app = await buildWebuiServer({ db, backgroundSync: false, todayFocusService: mockService });

  const res = await app.inject({ method: "GET", url: "/api/today/focus" });
  assert.equal(res.statusCode, 500);
  assert.equal(res.headers["cache-control"], "no-store");
  const body = res.json();
  assert.equal(body.code, "TODAY_FOCUS_ERROR");
  assert.match(body.message, /Database disk full/);
});

test("GET /api/today/focus supports section=upcoming and section=waiting and validates contract", async () => {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const twoDaysLaterIso = new Date(nowMs + 2 * 86400 * 1000).toISOString();
  const tenDaysLaterIso = new Date(nowMs + 10 * 86400 * 1000).toISOString();
  db.prepare(`
    INSERT INTO emails (id, subject, date, direction, thread_id)
    VALUES (10, '即将到期邮件', ?, 'inbound', 't-10')
  `).run(nowIso);
  db.prepare(`
    INSERT INTO situations (situation_id, version, title, description, priority, status, deadline_at, created_at, updated_at)
    VALUES ('sit_up', 1, 'D+2 即将到期', '', 'P1', 'active', ?, ?, ?)
  `).run(twoDaysLaterIso, nowIso, nowIso);
  db.prepare(`
    INSERT INTO situations (situation_id, version, title, description, priority, status, waiting_on, next_follow_up_at, created_at, updated_at)
    VALUES ('sit_wait', 1, '等待供应商回复', '', 'P1', 'waiting', '李四', ?, ?, ?)
  `).run(tenDaysLaterIso, nowIso, nowIso);

  app = await buildWebuiServer({ db, backgroundSync: false });

  const upcomingRes = await app.inject({ method: "GET", url: "/api/today/focus?section=upcoming" });
  assert.equal(upcomingRes.statusCode, 200);
  const upcomingBody = upcomingRes.json();
  assert.equal(upcomingBody.section, "upcoming");
  assert.equal(upcomingBody.total, 1);
  assert.equal(upcomingBody.items[0].key, "situation:sit_up");
  assert.doesNotThrow(() => assertContract("today-focus-v1", upcomingBody));

  const waitingRes = await app.inject({ method: "GET", url: "/api/today/focus?section=waiting" });
  assert.equal(waitingRes.statusCode, 200);
  const waitingBody = waitingRes.json();
  assert.equal(waitingBody.section, "waiting");
  assert.equal(waitingBody.total, 1);
  assert.equal(waitingBody.items[0].key, "situation:sit_wait");
  assert.doesNotThrow(() => assertContract("today-focus-v1", waitingBody));
});

test("GET /api/today/work-summary exposes attention pulse metrics", async () => {
  app = await buildWebuiServer({ db, backgroundSync: false });
  const res = await app.inject({ method: "GET", url: "/api/today/work-summary" });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(typeof body.awaiting_drafts_count, "number");
  assert.equal(typeof body.unverified_deliveries_count, "number");
  assert.equal(typeof body.failed_jobs_count, "number");
  assert.equal(typeof body.session_needs_action, "boolean");
});

test("work-summary clears resolved sync failures and keeps active failures per sync type", async () => {
  const insertJob = db.prepare(`
    INSERT INTO webui_jobs (type, status, started_at, finished_at, error)
    VALUES (?, ?, ?, ?, ?)
  `);
  // The older inbound incident includes both failed and interrupted rows.
  insertJob.run("fetch", "failed", "2026-08-25T10:00:00+08:00", "2026-08-25T10:01:00+08:00", "inbound failed");
  insertJob.run("fetch", "interrupted", "2026-08-25T10:02:00+08:00", "2026-08-25T10:03:00+08:00", "inbound interrupted");
  insertJob.run("fetch", "succeeded", "2026-08-25T03:05:00Z", "2026-08-25T03:06:00Z", null);
  // Outbound is still failing: 03:00Z is 11:00+08, later than the inbound failures.
  insertJob.run("fetchSent", "failed", "2026-08-25T03:00:00Z", "2026-08-25T03:01:00Z", "outbound failed");

  app = await buildWebuiServer({ db, backgroundSync: false });

  let summary = await app.inject({ method: "GET", url: "/api/today/work-summary" });
  assert.equal(summary.statusCode, 200);
  assert.equal(summary.json().failed_jobs_count, 1);

  let today = await app.inject({ method: "GET", url: "/api/today" });
  assert.equal(today.statusCode, 200);
  assert.equal(today.json().failures.total, 1);
  assert.equal(today.json().failures.items[0].component, "sync.outbound");

  // A later outbound success retires the last alert while keeping history rows.
  insertJob.run("fetchSent", "succeeded", "2026-08-25T03:10:00Z", "2026-08-25T03:11:00Z", null);
  summary = await app.inject({ method: "GET", url: "/api/today/work-summary" });
  assert.equal(summary.json().failed_jobs_count, 0);
  today = await app.inject({ method: "GET", url: "/api/today" });
  assert.equal(today.json().failures.total, 0);
  assert.deepEqual(today.json().failures.items, []);

  // A failure after a successful run starts a new incident and must surface.
  insertJob.run("fetchSent", "failed", "2026-08-25T03:15:00Z", "2026-08-25T03:16:00Z", "outbound failed again");
  summary = await app.inject({ method: "GET", url: "/api/today/work-summary" });
  assert.equal(summary.json().failed_jobs_count, 1);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS count FROM webui_jobs WHERE status IN ('failed', 'interrupted')").get().count,
    4,
    "resolved failure rows remain available for diagnosis",
  );
});

test("work-summary treats a newer sync-state success as recovery for an interrupted job", async () => {
  db.prepare(`
    INSERT INTO webui_jobs (type, status, started_at, finished_at, error)
    VALUES ('fetch', 'interrupted', '2026-08-25T03:25:03.832Z', '2026-08-25T03:25:11.916Z', 'WebUI lease heartbeat expired')
  `).run();
  db.prepare(`
    INSERT INTO webui_sync_state (kind, last_attempt_at, last_success_at, consecutive_failures, updated_at)
    VALUES ('inbound', ?, ?, 0, ?)
  `).run("2026-08-25T03:25:04.214Z", "2026-08-25T03:25:04.401Z", "2026-08-25T03:25:04.214Z");

  app = await buildWebuiServer({ db, backgroundSync: false });

  const recovered = await app.inject({ method: "GET", url: "/api/today/work-summary" });
  assert.equal(recovered.statusCode, 200);
  assert.equal(recovered.json().failed_jobs_count, 0);

  // A failure that starts after the recorded success is still active.
  db.prepare("UPDATE webui_jobs SET started_at = ? WHERE type = 'fetch'").run("2026-08-25T03:30:00Z");
  const active = await app.inject({ method: "GET", url: "/api/today/work-summary" });
  assert.equal(active.json().failed_jobs_count, 1);
});

test("GET /api/today/waiting-candidates, /api/emails/by-mid/:mid thread_id, and work-summary unverified target", async () => {
  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO emails (id, api_mid, message_id, subject, to_addr, direction, thread_id, date, is_read, text_body)
    VALUES
      (201, '1:out-201', 'out-201@example.com', '协调测试环境窗口', 'ops@example.com', 'outbound', 'th-wait-201', ?, 1, '请确认周五窗口'),
      (202, '1:out-202', 'out-202@example.com', '已回信线程', 'dev@example.com', 'outbound', 'th-replied-202', ?, 1, '请处理'),
      (203, '1:in-203', 'in-203@example.com', 'Re: 已回信线程', 'dev@example.com', 'inbound', 'th-replied-202', ?, 0, '已处理完毕')
  `).run(nowIso, new Date(Date.now() - 60000).toISOString(), nowIso);

  db.prepare(`
    INSERT INTO mail_drafts (draft_id, version, status, created_at, updated_at)
    VALUES ('drf_test01', 1, 'sent_unverified', ?, ?)
  `).run(nowIso, nowIso);

  app = await buildWebuiServer({ db, backgroundSync: false });

  const midRes = await app.inject({ method: "GET", url: "/api/emails/by-mid/1:out-201" });
  assert.equal(midRes.statusCode, 200);
  assert.equal(midRes.json().thread_id, "th-wait-201");

  const candRes = await app.inject({ method: "GET", url: "/api/today/waiting-candidates" });
  assert.equal(candRes.statusCode, 200);
  assert.equal(candRes.headers["cache-control"], "no-store");
  const candBody = candRes.json();
  assert.equal(candBody.items.length, 1);
  assert.equal(candBody.items[0].email_id, 201);
  assert.equal(candBody.items[0].thread_id, "th-wait-201");

  const summaryRes = await app.inject({ method: "GET", url: "/api/today/work-summary" });
  assert.equal(summaryRes.statusCode, 200);
  const summaryBody = summaryRes.json();
  assert.equal(summaryBody.unverified_deliveries_count, 1);
  assert.equal(summaryBody.unverified_target, "done");
});

test("GET /api/today/work-summary routes failed mail_drafts to draft filter and /api/today/situation-match validates & resolves", async () => {
  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO emails (id, api_mid, message_id, subject, from_addr, to_addr, direction, thread_id, date, is_read, text_body)
    VALUES
      (301, '1:out-301', 'out-301@example.com', '跟进排期', 'me@example.com', 'partner@example.com', 'outbound', 'th-match-301', ?, 1, '请确认'),
      (302, '1:in-302', 'in-302@example.com', 'Re: 跟进排期', 'partner@example.com', 'me@example.com', 'inbound', 'th-match-301', ?, 0, '周四可上线')
  `).run(nowIso, nowIso);
  db.prepare(`
    INSERT INTO mail_drafts (draft_id, version, status, created_at, updated_at)
    VALUES ('drf_failed01', 1, 'failed', ?, ?)
  `).run(nowIso, nowIso);
  db.prepare(`
    INSERT INTO situations (situation_id, version, title, description, priority, status, waiting_on, reviewed_inbound_id, created_at, updated_at)
    VALUES ('sit_route_301', 4, '跟进排期', '', 'P1', 'active', 'partner@example.com', 0, ?, ?)
  `).run(nowIso, nowIso);
  db.prepare("INSERT INTO situation_threads (situation_id, thread_id, created_at) VALUES ('sit_route_301', 'th-match-301', ?)").run(nowIso);

  app = await buildWebuiServer({ db, backgroundSync: false });

  const summaryRes = await app.inject({ method: "GET", url: "/api/today/work-summary" });
  assert.equal(summaryRes.statusCode, 200);
  assert.equal(summaryRes.json().unverified_deliveries_count, 1);
  assert.equal(summaryRes.json().unverified_target, "draft");

  const matchRes = await app.inject({ method: "GET", url: "/api/today/situation-match?email_id=301&thread_id=th-match-301" });
  assert.equal(matchRes.statusCode, 200);
  assert.equal(matchRes.headers["cache-control"], "no-store");
  assert.equal(matchRes.json().situation?.situation_id, "sit_route_301");
  assert.equal(matchRes.json().situation?.latest_inbound_id, 302);

  const noneRes = await app.inject({ method: "GET", url: "/api/today/situation-match?thread_id=th-missing" });
  assert.equal(noneRes.statusCode, 200);
  assert.equal(noneRes.json().situation, null);

  const badRes = await app.inject({ method: "GET", url: "/api/today/situation-match?email_id=abc" });
  assert.equal(badRes.statusCode, 400);
  assert.equal(badRes.json().code, "INVALID_QUERY");

  const unknownRes = await app.inject({ method: "GET", url: "/api/today/situation-match?foo=1" });
  assert.equal(unknownRes.statusCode, 400);
});

test("GET /api/today/waiting-candidates rejects invalid query parameters with 400", async () => {
  app = await buildWebuiServer({ db, backgroundSync: false });

  for (const url of [
    "/api/today/waiting-candidates?unknown=1",
    "/api/today/waiting-candidates?limit=1&limit=2",
    "/api/today/waiting-candidates?limit=",
    "/api/today/waiting-candidates?as_of=not-a-date",
  ]) {
    const res = await app.inject({ method: "GET", url });
    assert.equal(res.statusCode, 400, `expected 400 for ${url}, got ${res.statusCode}`);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.equal(res.json().code, "INVALID_QUERY");
  }
});
