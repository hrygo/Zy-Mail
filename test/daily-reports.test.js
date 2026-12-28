import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";

const isolatedRoot = mkdtempSync(join(tmpdir(), "zymail-daily-reports-test-"));
const originalEnv = {
  HOME: process.env.HOME,
  ZYMAIL_HOME: process.env.ZYMAIL_HOME,
  XDG_DATA_HOME: process.env.XDG_DATA_HOME,
};

process.env.HOME = isolatedRoot;
process.env.ZYMAIL_HOME = join(isolatedRoot, ".zymail");
process.env.XDG_DATA_HOME = join(isolatedRoot, "xdg");

const { spawnSync } = await import("node:child_process");
const { contentDigest } = await import("../src/cli/agent-result.js");
const { createDatabase } = await import("../src/db/driver.js");
const { getWebuiDataVersion, initSchema } = await import("../src/db/index.js");
const { paths } = await import("../src/paths.js");
const {
  backfillDailyReportsIfEmpty,
  buildLegacyDailyReportPayload,
  deriveDeliveryStatusFromEffects,
  getHydratedDailyReport,
  getLatestDailyReportSummary,
  getLatestEmailDailyInsight,
  hasDailyReportsTable,
  listDailyReports,
  resolveWebuiMarkdownForRuntime,
  setDailyReportReviewed,
  updateDailyReportDelivery,
  upsertDailyReport,
} = await import("../src/services/daily-report-store.js");
const { dailyWorkflowRunPaths } = await import("../src/services/daily-workflow-state.js");
const { createCliFixture, cleanupFixture, insertInbound } = await import("./helpers/cli-fixtures.js");
const { hashCanonical } = await import("../src/workspace/canonical.js");
const { buildWebuiServer } = await import("../src/webui/server.js");

after(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(isolatedRoot, { recursive: true, force: true });
});

function createReportFixture(overrides = {}) {
  return {
    version: "2",
    date: "2026-11-28",
    generated_at: "2026-11-28T08:30:00+08:00",
    summary: "今天有 1 封 P0 合同需盖章确认，1 封 P1 预算对齐。",
    priorities: [
      {
        mail_index: 101,
        level: "P0",
        subject: "Q4 采购合同终版盖章确认",
        sender: "法务部 <legal@example.com>",
        date: "2026-11-28T08:00:00+08:00",
        interpretation: "法务已完成复核，需要业务负责人在今天 17:00 前确认用印清单。",
        reply_stance: "agree_with_conditions",
        suggested_reply: "确认用印清单无误，请按流程安排盖章。",
        risk: "逾期将影响供应商本月结算窗口",
      },
      {
        mail_index: 102,
        level: "P1",
        subject: "年度算力预算二次校准",
        sender: "财务 <finance@example.com>",
        date: "2026-11-28T08:15:00+08:00",
        interpretation: "需补充 Q1 扩容估算口径。",
        reply_stance: "info_needed",
      },
    ],
    actions: [
      {
        mail_index: 101,
        description: "回复法务确认 Q4 合同用印清单",
        outcome: "完成合同用印审批",
        deadline: "2026-11-28T17:00:00+08:00",
        priority: "urgent",
        disposition: "create",
        responsibility: { kind: "self", rationale: "我是直接收件人" },
      },
      {
        mail_index: 102,
        description: "补充 Q1 GPU 扩容预算说明",
        outcome: "提交财务校准表",
        deadline: "2026-11-29T12:00:00+08:00",
        priority: "normal",
        disposition: "suggest",
        responsibility: { kind: "uncertain", rationale: "需要确认研发口径" },
      },
    ],
    other_messages: [
      {
        mail_index: 103,
        subject: "本周机房例行巡检通知",
        sender: "运维 <ops@example.com>",
        reason: "抄送知会，无需回复",
      },
    ],
    connections: [
      {
        title: "Q4 预算与采购合同联动",
        description: "101 合同金额需与 102 预算校准保持一致",
        mail_indexes: [101, 102],
      },
    ],
    counts: { total: 3, p0: 1, p1: 1, p2: 1 },
    ...overrides,
  };
}

function seedEmails(db) {
  db.prepare(`
    INSERT INTO emails (id, message_id, subject, from_addr, from_name, to_addr, date, text_body, thread_id, direction, is_read)
    VALUES
      (101, '<msg-101>', 'Q4 采购合同终版盖章确认', 'legal@example.com', '法务部', 'me@example.com', '2026-11-28T08:00:00+08:00', '请确认用印清单', 'thr-101', 'inbound', 0),
      (102, '<msg-102>', '年度算力预算二次校准', 'finance@example.com', '财务', 'me@example.com', '2026-11-28T08:15:00+08:00', '请补充估算口径', 'thr-102', 'inbound', 1),
      (103, '<msg-103>', '本周机房例行巡检通知', 'ops@example.com', '运维', 'me@example.com', '2026-11-28T08:20:00+08:00', '例行通知', 'thr-103', 'inbound', 0)
  `).run();

  db.prepare(`
    INSERT INTO classifications (email_id, level, intent, reasoning)
    VALUES (101, 'P0', 'contract', '合同盖章'), (102, 'P1', 'finance', '预算校准'), (103, 'P2', 'notice', '巡检通知')
  `).run();

  db.prepare(`
    INSERT INTO email_triage (email_id, state, version)
    VALUES (101, 'open', 1), (102, 'handled', 2), (103, 'open', 1)
  `).run();

  db.prepare(`
    INSERT INTO emails (id, message_id, subject, from_addr, from_name, to_addr, date, text_body, thread_id, direction)
    VALUES (202, '<msg-202-reply>', 'Re: 年度算力预算二次校准', 'me@example.com', 'Me', 'finance@example.com', '2026-11-28T08:40:00+08:00', '已收到', 'thr-102', 'outbound')
  `).run();

  const admissionResult = db.prepare(`
    INSERT INTO action_items (email_id, description, outcome, deadline, priority, status, version, admission_key, feishu_task_id)
    VALUES (101, '回复法务确认 Q4 合同用印清单', '完成合同用印审批', '2026-11-28T17:00:00+08:00', 'high', 'pending', 1, ?, 'feishu-secret-999')
  `).run(
    hashCanonical("daily-action-admission", 1, {
      message_id: "<msg-101>",
      description: "回复法务确认 Q4 合同用印清单",
      outcome: "完成合同用印审批",
      responsibility: "self",
    }),
  );

  return { actionId101: Number(admissionResult.lastInsertRowid) };
}

beforeEach(() => {
  rmSync(paths.data, { recursive: true, force: true });
  mkdirSync(paths.data, { recursive: true });
});

test("v2-003 migration creates daily_reports tables and store handles idempotency, batch_seq, review, and live hydration", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  seedEmails(db);

  assert.equal(hasDailyReportsTable(db), true);
  assert.equal(
    db.prepare("SELECT id FROM schema_migrations WHERE id = ?").get("v2-003-daily-reports")?.id,
    "v2-003-daily-reports",
  );

  const reportV2 = createReportFixture();
  const firstId = upsertDailyReport(db, {
    runId: "2026-11-28-001",
    reportDate: "2026-11-28",
    sourceKind: "daily_workflow",
    report: reportV2,
    markdownRoot: "obsidian-output",
    markdownPath: "2026-11-28-daily.md",
  });
  assert.equal(firstId, "2026-11-28-001");
  const first = getHydratedDailyReport(db, firstId);
  assert.equal(first.batch_seq, 1);
  assert.equal(first.title, "2026-11-28 晨间日报");
  assert.equal(first.delivery_status, "local_ready");

  const reviewed = setDailyReportReviewed(db, "2026-11-28-001", true);
  assert.ok(reviewed.reviewed_at);

  // Re-upserting the same runId preserves reviewed_at and batch_seq
  upsertDailyReport(db, {
    runId: "2026-11-28-001",
    reportDate: "2026-11-28",
    sourceKind: "daily_workflow",
    report: createReportFixture({ summary: "更新摘要" }),
  });
  const updated = getHydratedDailyReport(db, "2026-11-28-001");
  assert.equal(updated.batch_seq, 1);
  assert.equal(updated.summary, "更新摘要");
  assert.equal(updated.reviewed_at, reviewed.reviewed_at);

  updateDailyReportDelivery(db, {
    runId: "2026-11-28-001",
    deliveryStatus: "delivered",
    delivery: { ok: true, results: { feishu: { sent: true, message_id: "om_1" } } },
    deliveredAt: "2026-11-28T08:32:00+08:00",
  });

  // Same-day second batch increments batch_seq
  const secondBatchId = upsertDailyReport(db, {
    runId: "2026-11-28-002",
    reportDate: "2026-11-28",
    sourceKind: "daily_workflow",
    report: createReportFixture({ generated_at: "2026-11-28T13:00:00+08:00" }),
  });
  const secondBatch = getHydratedDailyReport(db, secondBatchId);
  assert.equal(secondBatch.batch_seq, 2);
  assert.equal(secondBatch.title, "2026-11-28 晨间日报（第 2 批）");

  const hydrated = getHydratedDailyReport(db, "2026-11-28-001");
  assert.equal(hydrated.delivery_status, "delivered");
  assert.equal(hydrated.priorities[0].email_live.triage_state, "open");
  assert.equal(hydrated.priorities[0].email_live.reply_status, "unreplied");
  assert.equal(hydrated.priorities[1].email_live.triage_state, "handled");
  assert.equal(hydrated.priorities[1].email_live.reply_status, "replied");
  assert.equal(hydrated.actions[0].live_action.status, "pending");
  assert.equal(hydrated.actions[0].live_action.feishu_linked, true);
  assert.equal("feishu_task_id" in hydrated.actions[0].live_action, false);
  assert.equal(hydrated.actions[1].live_action, null);
  assert.equal(hydrated.connections[0].linked_emails[1].triage_state, "handled");
  assert.equal(hydrated.progress.priority_total, 2);
  assert.equal(hydrated.progress.priority_handled, 1);
  assert.equal(hydrated.progress.unhandled_priority_count, 1);
  assert.equal(hydrated.progress.created_actions, 1);
  assert.equal(hydrated.progress.completed_actions, 0);
  assert.equal(hydrated.progress.suggest_total, 1);
  assert.equal(hydrated.progress.suggest_pending_count, 1);

  // Email 101 insight resolves to newest batch referencing it
  const insight = getLatestEmailDailyInsight(db, 101);
  assert.equal(insight.run_id, "2026-11-28-002");
  assert.equal(insight.level, "P0");
  assert.ok(insight.interpretation.includes("法务"));

  // Latest summary reflects batch 2 (unread/unreviewed, 1/2 priorities left)
  const latestSummary = getLatestDailyReportSummary(db);
  assert.equal(latestSummary.run_id, "2026-11-28-002");
  assert.equal(latestSummary.reviewed_at, null);
  assert.equal(latestSummary.has_structured_report, true);
  assert.equal(latestSummary.unhandled_priority_count, 1);
  assert.equal(latestSummary.suggest_action_count, 1);

  // TD-006: completing all actions linked to email 101 auto-counts priority_handled when email_triage is untouched (NULL);
  // an explicit email_triage.state = 'open' keeps the email counted as unhandled until user triages it.
  db.prepare("UPDATE action_items SET status = 'done', version = version + 1 WHERE email_id = 101").run();
  const explicitOpen = getHydratedDailyReport(db, "2026-11-28-002");
  assert.equal(explicitOpen.progress.priority_handled, 1);
  assert.equal(explicitOpen.progress.unhandled_priority_count, 1);

  db.prepare("DELETE FROM email_triage WHERE email_id = 101").run();
  const afterDone = getHydratedDailyReport(db, "2026-11-28-002");
  assert.equal(afterDone.progress.priority_handled, 2);
  assert.equal(afterDone.progress.unhandled_priority_count, 0);
  assert.equal(getLatestDailyReportSummary(db).unhandled_priority_count, 0);

  db.close();
});

test("backfillDailyReportsIfEmpty imports daily-workflow disk runs safely when table is empty", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  seedEmails(db);

  const workflowDir = join(paths.data, "daily-workflow");
  const datesDir = join(workflowDir, "dates");
  const runDir = join(workflowDir, "runs", "2026-11-27-001");
  mkdirSync(datesDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });

  const diskReport = createReportFixture({
    run_id: "2026-11-27-001",
    report_date: "2026-11-27",
    date: "2026-11-27",
    generated_at: "2026-11-27T08:50:00+08:00",
  });
  writeFileSync(join(runDir, "report-v2.json"), JSON.stringify(diskReport));
  writeFileSync(
    join(datesDir, "2026-11-27.json"),
    JSON.stringify({
      run_id: "2026-11-27-001",
      report_date: "2026-11-27",
      report_version: 2,
      report_hash: contentDigest(diskReport),
      state: "finished",
      delivery: {
        created_at: "2026-11-27T09:00:00+08:00",
        effects: {
          feishu: { status: "confirmed", confirmed: 1 },
        },
      },
    }),
  );

  const result = listDailyReports(db, { limit: 10 });
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].run_id, "2026-11-27-001");
  assert.equal(result.items[0].delivery_status, "delivered");

  // Idempotent when already populated
  assert.equal(backfillDailyReportsIfEmpty(db), 0);
  db.close();
});

test("WebUI routes expose /api/daily-reports*, enforce same-origin review POST, and include latest_daily_insight on GET /api/emails/:id", async () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  seedEmails(db);

  upsertDailyReport(db, {
    runId: "2026-11-28-001",
    reportDate: "2026-11-28",
    sourceKind: "daily_workflow",
    report: createReportFixture(),
    deliveryStatus: "delivered",
    deliveredAt: "2026-11-28T08:35:00+08:00",
  });

  const app = await buildWebuiServer({ db });
  try {
    const listRes = await app.inject({ method: "GET", url: "/api/daily-reports" });
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.json().items.length, 1);
    assert.equal(listRes.json().items[0].run_id, "2026-11-28-001");

    const workRes = await app.inject({ method: "GET", url: "/api/today/work-summary" });
    assert.equal(workRes.statusCode, 200);
    assert.equal(workRes.json().latest_report.run_id, "2026-11-28-001");
    assert.equal(workRes.json().latest_report.reviewed_at, null);
    assert.equal(workRes.json().latest_report.has_structured_report, true);
    assert.equal(workRes.json().latest_report.unhandled_priority_count, 1);

    const detailRes = await app.inject({ method: "GET", url: "/api/daily-reports/2026-11-28-001" });
    assert.equal(detailRes.statusCode, 200);
    assert.equal(detailRes.json().report.priorities[0].mail_index, 101);
    assert.equal(detailRes.json().report.actions[0].live_action.feishu_linked, true);
    assert.equal("feishu_task_id" in detailRes.json().report.actions[0].live_action, false);

    // Missing UI headers must be rejected on POST /review
    const blockedReview = await app.inject({
      method: "POST",
      url: "/api/daily-reports/2026-11-28-001/review",
      headers: { "content-type": "application/json" },
      payload: { reviewed: true },
    });
    assert.equal(blockedReview.statusCode, 403);

    const okReview = await app.inject({
      method: "POST",
      url: "/api/daily-reports/2026-11-28-001/review",
      headers: {
        "content-type": "application/json",
        "x-zymail-ui": "1",
      },
      payload: { reviewed: true },
    });
    assert.equal(okReview.statusCode, 200);
    assert.ok(okReview.json().report.reviewed_at);

    const emailRes = await app.inject({ method: "GET", url: "/api/emails/101" });
    assert.equal(emailRes.statusCode, 200);
    assert.equal(emailRes.json().latest_daily_insight.run_id, "2026-11-28-001");
    assert.equal(emailRes.json().latest_daily_insight.level, "P0");
    assert.ok(emailRes.json().latest_daily_insight.interpretation.includes("法务"));

    // Route boundary errors (400 / 404)
    const badLimit = await app.inject({ method: "GET", url: "/api/daily-reports?limit=0" });
    assert.equal(badLimit.statusCode, 400);
    const missingGet = await app.inject({ method: "GET", url: "/api/daily-reports/missing-run" });
    assert.equal(missingGet.statusCode, 404);
    const missingReview = await app.inject({
      method: "POST",
      url: "/api/daily-reports/missing-run/review",
      headers: { "content-type": "application/json", "x-zymail-ui": "1" },
      payload: { reviewed: true },
    });
    assert.equal(missingReview.statusCode, 404);
  } finally {
    await app.close();
    db.close();
  }
});

test("backfillDailyReportsIfEmpty rejects unsafe run_id traversal, memoizes empty scans, and listDailyReports batches multi-report progress", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  seedEmails(db);

  const workflowDir = join(paths.data, "daily-workflow");
  const datesDir = join(workflowDir, "dates");
  const evilDir = join(workflowDir, "escape");
  mkdirSync(datesDir, { recursive: true });
  mkdirSync(evilDir, { recursive: true });

  const traversalReport = createReportFixture({
    run_id: "../escape",
    report_date: "2026-11-26",
    date: "2026-11-26",
  });
  writeFileSync(join(evilDir, "report-v2.json"), JSON.stringify(traversalReport));
  writeFileSync(
    join(datesDir, "2026-11-26.json"),
    JSON.stringify({
      run_id: "../escape",
      report_date: "2026-11-26",
      report_version: 2,
      report_hash: contentDigest(traversalReport),
      state: "finished",
    }),
  );

  // First scan rejects traversal run_id and memoizes empty scan
  assert.equal(backfillDailyReportsIfEmpty(db), 0);
  assert.equal(backfillDailyReportsIfEmpty(db), 0);

  // Adding a legitimate run invalidates datesDir signature and imports only the valid one
  const validRunDir = join(workflowDir, "runs", "2026-11-25-001");
  mkdirSync(validRunDir, { recursive: true });
  const validReport = createReportFixture({
    run_id: "2026-11-25-001",
    report_date: "2026-11-25",
    date: "2026-11-25",
  });
  writeFileSync(join(validRunDir, "report-v2.json"), JSON.stringify(validReport));
  writeFileSync(
    join(datesDir, "2026-11-25.json"),
    JSON.stringify({
      run_id: "2026-11-25-001",
      report_date: "2026-11-25",
      report_version: 2,
      report_hash: contentDigest(validReport),
      state: "finished",
    }),
  );

  assert.equal(backfillDailyReportsIfEmpty(db), 1);

  // Add a second report with a completed email triage & action and verify batched listDailyReports progress
  upsertDailyReport(db, {
    runId: "2026-11-28-batch",
    reportDate: "2026-11-28",
    sourceKind: "daily_workflow",
    report: createReportFixture({
      priorities: [createReportFixture().priorities[1]],
      actions: [],
      other_messages: [],
    }),
  });
  const list = listDailyReports(db, { limit: 10 });
  assert.equal(list.items.length, 2);
  assert.equal(list.items[0].run_id, "2026-11-28-batch");
  assert.equal(list.items[0].progress.priority_total, 1);
  assert.equal(list.items[0].progress.priority_handled, 1);
  assert.equal(list.items[1].run_id, "2026-11-25-001");
  assert.equal(list.items[1].progress.priority_total, 2);
  assert.equal(list.items[1].progress.priority_handled, 1);
  assert.equal(list.items[1].progress.suggest_pending_count, 1);

  db.close();
});

test("POST /api/daily-reports/:runId/review enforces LocalSession authentication under strictHost: true", async () => {
  const HOST = "127.0.0.1:12345";
  const db = createDatabase(":memory:");
  initSchema(db);
  upsertDailyReport(db, {
    runId: "2026-11-28-auth",
    reportDate: "2026-11-28",
    sourceKind: "daily_workflow",
    report: createReportFixture(),
  });

  const app = await buildWebuiServer({ db, strictHost: true, backgroundSync: false });
  try {
    const res = await app.inject({
      method: "POST",
      url: "/api/daily-reports/2026-11-28-auth/review",
      headers: {
        host: HOST,
        origin: `http://${HOST}`,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
        "x-zymail-ui": "1",
      },
      payload: { reviewed: true },
    });
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().code, "LOCAL_SESSION_REQUIRED");
  } finally {
    await app.close();
    db.close();
  }
});

test("deriveDeliveryStatusFromEffects distinguishes blocked, sent_unverified, unknown, mixed partial, and reconcile states", () => {
  assert.equal(deriveDeliveryStatusFromEffects({ feishu: { status: "confirmed" } }, "blocked"), "failed");
  assert.equal(deriveDeliveryStatusFromEffects({ feishu: { status: "sent_unverified" } }, "reconcile"), "failed");
  assert.equal(deriveDeliveryStatusFromEffects({ feishu: { status: "unknown" } }, "reconcile"), "failed");
  assert.equal(
    deriveDeliveryStatusFromEffects({ obsidian: { status: "confirmed" }, feishu: { status: "failed" } }, "reconcile"),
    "partial",
  );
  assert.equal(deriveDeliveryStatusFromEffects({ feishu: { status: "skipped" } }, "reconcile"), "failed");
  assert.equal(deriveDeliveryStatusFromEffects({ feishu: { status: "confirmed" } }, "finished"), "delivered");
});

test("backfillDailyReportsIfEmpty orders same-day multi-batch runs topologically despite filename sorting", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  seedEmails(db);

  const workflowDir = join(paths.data, "daily-workflow");
  const datesDir = join(workflowDir, "dates");
  const run1Id = "daily-wf-2026-11-28-11111111-1111-4111-8111-111111111111";
  const run2Id = "daily-wf-2026-11-28-00000000-0000-4000-8000-000000000000";
  const run1Dir = join(workflowDir, "runs", run1Id);
  const run2Dir = join(workflowDir, "runs", run2Id);
  mkdirSync(datesDir, { recursive: true });
  mkdirSync(run1Dir, { recursive: true });
  mkdirSync(run2Dir, { recursive: true });

  const report1 = createReportFixture({ run_id: run1Id, report_date: "2026-11-28", date: "2026-11-28" });
  const report2 = createReportFixture({ run_id: run2Id, report_date: "2026-11-28", date: "2026-11-28", summary: "第二批补充" });
  writeFileSync(join(run1Dir, "report-v2.json"), JSON.stringify(report1));
  writeFileSync(join(run2Dir, "report-v2.json"), JSON.stringify(report2));

  // Alphabetically `2026-11-28-00000000...json` sorts BEFORE `2026-11-28.json` because '-' < '.'
  writeFileSync(
    join(datesDir, "2026-11-28-00000000-0000-4000-8000-000000000000.json"),
    JSON.stringify({
      run_id: run2Id,
      after_run_id: run1Id,
      report_date: "2026-11-28",
      report_version: 2,
      report_hash: contentDigest(report2),
      state: "finished",
      delivery: { created_at: "2026-11-28T13:00:00.000Z" },
    }),
  );
  writeFileSync(
    join(datesDir, "2026-11-28.json"),
    JSON.stringify({
      run_id: run1Id,
      report_date: "2026-11-28",
      report_version: 2,
      report_hash: contentDigest(report1),
      state: "finished",
      delivery: { created_at: "2026-11-28T08:00:00.000Z" },
    }),
  );

  assert.equal(backfillDailyReportsIfEmpty(db), 2);
  const b1 = getHydratedDailyReport(db, run1Id);
  const b2 = getHydratedDailyReport(db, run2Id);
  assert.equal(b1.batch_seq, 1);
  assert.equal(b2.batch_seq, 2);
  assert.equal(getLatestDailyReportSummary(db).run_id, run2Id);

  db.close();
});

test("authenticated strictHost end-to-end lifecycle updates summary, review state, live triage, and suggest action adoption", async () => {
  const HOST = "127.0.0.1:12345";
  const db = createDatabase(":memory:");
  initSchema(db);
  seedEmails(db);

  const distDir = mkdtempSync(join(tmpdir(), "zymail-e2e-dist-"));
  writeFileSync(join(distDir, "index.html"), "<!doctype html><head></head><body>ZyMail</body>");

  upsertDailyReport(db, {
    runId: "2026-11-28-e2e",
    reportDate: "2026-11-28",
    sourceKind: "daily_workflow",
    report: createReportFixture(),
    deliveryStatus: "delivered",
    deliveredAt: "2026-11-28T08:30:00+08:00",
  });

  const app = await buildWebuiServer({ db, distDir, strictHost: true, backgroundSync: false });
  try {
    const pageRes = await app.inject({ method: "GET", url: "/", headers: { host: HOST } });
    assert.equal(pageRes.statusCode, 200);
    const nonce = pageRes.body.match(/name="zymail-bootstrap-nonce" content="([^"]+)"/)?.[1];
    assert.ok(nonce);

    const bootstrapRes = await app.inject({
      method: "POST",
      url: "/api/local-session/bootstrap",
      headers: {
        host: HOST,
        origin: `http://${HOST}`,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
        "x-zymail-ui": "1",
      },
      payload: { nonce },
    });
    assert.equal(bootstrapRes.statusCode, 200);
    const cookie = bootstrapRes.headers["set-cookie"].split(";", 1)[0];
    const authHeaders = {
      host: HOST,
      cookie,
      origin: `http://${HOST}`,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      "x-zymail-ui": "1",
    };

    const beforeSummary = await app.inject({ method: "GET", url: "/api/today/work-summary", headers: { host: HOST } });
    assert.equal(beforeSummary.statusCode, 200);
    assert.equal(beforeSummary.json().latest_report.reviewed_at, null);
    assert.equal(beforeSummary.json().latest_report.unhandled_priority_count, 1);

    const reviewRes = await app.inject({
      method: "POST",
      url: "/api/daily-reports/2026-11-28-e2e/review",
      headers: authHeaders,
      payload: { reviewed: true },
    });
    assert.equal(reviewRes.statusCode, 200);
    assert.ok(reviewRes.json().report.reviewed_at);

    const triageRes = await app.inject({
      method: "PATCH",
      url: "/api/emails/101/triage",
      headers: authHeaders,
      payload: { state: "handled", version: 1 },
    });
    assert.equal(triageRes.statusCode, 200);

    const adoptRes = await app.inject({
      method: "POST",
      url: "/api/emails/102/actions",
      headers: authHeaders,
      payload: { description: "补充 Q1 GPU 扩容预算说明", deadline: "2026-11-29T12:00:00+08:00", priority: "normal" },
    });
    assert.equal(adoptRes.statusCode, 200);

    const afterDetail = await app.inject({ method: "GET", url: "/api/daily-reports/2026-11-28-e2e", headers: { host: HOST } });
    assert.equal(afterDetail.statusCode, 200);
    const report = afterDetail.json().report;
    assert.equal(report.progress.priority_handled, 2);
    assert.equal(report.progress.unhandled_priority_count, 0);
    assert.equal(report.progress.suggest_adopted, 1);
    assert.equal(report.progress.suggest_pending_count, 0);
    assert.equal(report.actions[1].live_action.description, "补充 Q1 GPU 扩容预算说明");
    assert.equal(report.actions[1].live_action.feishu_linked, false);
    assert.equal("feishu_task_id" in report.actions[1].live_action, false);

    const afterSummary = await app.inject({ method: "GET", url: "/api/today/work-summary", headers: { host: HOST } });
    assert.equal(afterSummary.statusCode, 200);
    assert.equal(afterSummary.json().latest_report.unhandled_priority_count, 0);
    assert.ok(afterSummary.json().latest_report.reviewed_at);
  } finally {
    await app.close();
    db.close();
    rmSync(distDir, { recursive: true, force: true });
  }
});

test("real runDailyWorkflow begin -> submit -> finish persists structured report to daily_reports and daily_report_emails", (t) => {
  const fx = createCliFixture();
  t.after(() => cleanupFixture(fx));

  const mailId = insertInbound(fx.db, {
    subject: "P0 真实流水线验收邮件",
    text_body: "需要今日完成上线审批，请确认发布窗口。",
    date: "2026-11-28T08:00:00+08:00",
  });
  fx.db.prepare("INSERT INTO classifications (email_id, level, classified_by) VALUES (?, 'P0', 'rule')").run(mailId);

  const serviceUrl = new URL("../src/services/daily-workflow.js", import.meta.url).href;
  const script = `
    import { runDailyWorkflow } from ${JSON.stringify(serviceUrl)};
    const options = {
      now: new Date("2026-11-28T09:00:00+08:00"),
      measure: (data) => Buffer.byteLength(JSON.stringify(data)),
    };
    const begin = await runDailyWorkflow({ action: "begin" }, options);
    const mail = begin.mails[0];
    const read = await runDailyWorkflow({ action: "read", run_id: begin.run_id, section: "body", mail_index: mail.mail_index }, options);
    const submit = await runDailyWorkflow({
      action: "submit",
      run_id: begin.run_id,
      analysis: {
        summary: "真实工作流生成晨报",
        messages: [{
          mail_index: mail.mail_index,
          facts: ["已读取完整正文：需要今日完成上线审批"],
          interpretation: "P0 发布审批需及时反馈",
          action_state: "required",
          knowledge_assessment: { decision: "not_reusable", reason: "单次发布审批" },
        }],
        actions: [],
        connections: [],
        knowledge_proposals: [],
      },
    }, options);
    const finish = await runDailyWorkflow({ action: "finish", run_id: begin.run_id, mode: "report_only" }, options);
    console.log(JSON.stringify({ run_id: begin.run_id, submit_ok: submit.verification?.ok, finish_ok: finish.verification?.ok, mail_index: mail.mail_index, body_chars: read.text?.length ?? 0 }));
  `;

  const proc = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, HOME: fx.home, ZYMAIL_HOME: fx.home, XDG_DATA_HOME: fx.home, NODE_ENV: "test" },
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.equal(proc.status, 0, proc.stderr || proc.stdout);
  const out = JSON.parse(proc.stdout.trim());
  assert.equal(out.submit_ok, true);
  assert.equal(out.finish_ok, true);

  const hydrated = getHydratedDailyReport(fx.db, out.run_id);
  assert.ok(hydrated);
  assert.equal(hydrated.summary, "真实工作流生成晨报");
  assert.equal(hydrated.priorities.length, 1);
  assert.equal(hydrated.priorities[0].mail_index, out.mail_index);

  const insight = getLatestEmailDailyInsight(fx.db, out.mail_index);
  assert.ok(insight);
  assert.equal(insight.run_id, out.run_id);
  assert.equal(insight.level, "P0");
  assert.equal(insight.interpretation, "P0 发布审批需及时反馈");
});

test("resolveWebuiMarkdownForRuntime rejects run-scoped staged markdown outside global WebUI roots", (t) => {
  const fx = createCliFixture();
  t.after(() => cleanupFixture(fx));

  const globalPaths = {
    obsidianOut: join(fx.home, "data", "obsidian-output"),
    obsidianArchive: join(fx.home, "data", "obsidian-archive"),
  };
  const runId = "daily-wf-2026-11-28-00000000-0000-4000-8000-000000000001";
  const runtime = dailyWorkflowRunPaths(runId, { ...globalPaths, data: join(fx.home, "data") });

  mkdirSync(runtime.obsidianOut, { recursive: true });
  writeFileSync(join(runtime.obsidianOut, "20261128_daily.md"), "# staged\n", "utf8");
  assert.deepEqual(
    resolveWebuiMarkdownForRuntime(runtime, "20261128_daily.md", globalPaths),
    { file_root: null, file_path: null },
  );

  mkdirSync(globalPaths.obsidianOut, { recursive: true });
  writeFileSync(join(globalPaths.obsidianOut, "20261128_daily.md"), "# global out\n", "utf8");
  assert.deepEqual(
    resolveWebuiMarkdownForRuntime(globalPaths, "20261128_daily.md", globalPaths),
    { file_root: "obsidian-output", file_path: "20261128_daily.md" },
  );

  mkdirSync(globalPaths.obsidianArchive, { recursive: true });
  writeFileSync(join(globalPaths.obsidianArchive, "20261128_daily.md"), "# archive\n", "utf8");
  assert.deepEqual(
    resolveWebuiMarkdownForRuntime(runtime, "20261128_daily.md", globalPaths),
    { file_root: "obsidian-archive", file_path: "20261128_daily.md" },
  );
});

test("upsertDailyReport and updateDailyReportDelivery short-circuit no-op updates without bumping data_version", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  seedEmails(db);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS webui_meta (key TEXT PRIMARY KEY, value TEXT);`);
    const v0 = getWebuiDataVersion(db);
    const report = createReportFixture();

    upsertDailyReport(db, {
      runId: "daily-noop-1",
      reportDate: "2026-11-28",
      report,
      reportHash: "hash-noop-1",
      deliveryStatus: "local_ready",
      generatedAt: "2026-11-28T08:00:00Z",
    });
    const v1 = getWebuiDataVersion(db);
    assert.equal(v1, v0 + 1);

    // Exact replay must skip DB write and SSE version bump
    upsertDailyReport(db, {
      runId: "daily-noop-1",
      reportDate: "2026-11-28",
      report,
      reportHash: "hash-noop-1",
      deliveryStatus: "local_ready",
      generatedAt: "2026-11-28T08:00:00Z",
    });
    assert.equal(getWebuiDataVersion(db), v1);

    // Real delivery upgrade bumps version once, then identical update is a no-op
    const changed = updateDailyReportDelivery(db, {
      runId: "daily-noop-1",
      deliveryStatus: "delivered",
      delivery: { obsidian: { status: "confirmed" } },
      markdownRoot: "obsidian-archive",
      markdownPath: "20261128_daily.md",
      deliveredAt: "2026-11-28T08:05:00Z",
    });
    assert.equal(changed, true);
    const v2 = getWebuiDataVersion(db);
    assert.equal(v2, v1 + 1);

    const repeated = updateDailyReportDelivery(db, {
      runId: "daily-noop-1",
      deliveryStatus: "delivered",
      delivery: { obsidian: { status: "confirmed" } },
      markdownRoot: "obsidian-archive",
      markdownPath: "20261128_daily.md",
      deliveredAt: "2026-11-28T08:05:00Z",
    });
    assert.equal(repeated, false);
    assert.equal(getWebuiDataVersion(db), v2);

    // local_ready upsert after delivered preserves delivered status and short-circuits
    upsertDailyReport(db, {
      runId: "daily-noop-1",
      reportDate: "2026-11-28",
      report,
      reportHash: "hash-noop-1",
      deliveryStatus: "local_ready",
      generatedAt: "2026-11-28T08:00:00Z",
    });
    assert.equal(getWebuiDataVersion(db), v2);
  } finally {
    db.close();
  }
});

test("getHydratedDailyReport normalizes open-schema connections and buildLegacyDailyReportPayload upgrades cleanly", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  seedEmails(db);
  try {
    const briefing = {
      run_id: "daily-legacy-conn-1",
      meta: { date: "2026-11-28" },
      emails: [
        { mail_index: 101, message_id: "<m101@example.com>", level: "P0" },
        { mail_index: 102, message_id: "<m102@example.com>", level: "P1" },
      ],
    };
    const legacyAnalysis = {
      schema_version: 2,
      summary: "兼容连接与旧流水线构建测试",
      messages: [
        { message_id: "<m101@example.com>", facts: ["合同待签"], interpretation: "P0 合同", action_state: "required" },
        { message_id: "<m102@example.com>", facts: ["预算复核"], interpretation: "P1 预算", action_state: "required" },
      ],
      actions: [],
      connections: [
        { topic: "共用窗口", reason: "均涉及周三停机", mails: [101, 102] },
        { title: "同批变更", email_ids: ["102"] },
      ],
    };
    const payload = buildLegacyDailyReportPayload(briefing, legacyAnalysis, {
      runId: "daily-legacy-conn-1",
      reportDate: "2026-11-28",
    });
    assert.ok(payload);
    upsertDailyReport(db, {
      runId: "daily-legacy-conn-1",
      reportDate: "2026-11-28",
      sourceKind: "legacy_pipeline",
      reportVersion: 2,
      report: payload,
      deliveryStatus: "local_ready",
      generatedAt: "2026-11-28T08:00:00Z",
    });

    const hydrated = getHydratedDailyReport(db, "daily-legacy-conn-1");
    assert.equal(hydrated.connections.length, 2);
    assert.equal(hydrated.connections[0].description, "共用窗口：均涉及周三停机");
    assert.deepEqual(hydrated.connections[0].linked_emails.map((item) => item.mail_index), [101, 102]);
    assert.equal(hydrated.connections[1].description, "同批变更");
    assert.deepEqual(hydrated.connections[1].linked_emails.map((item) => item.mail_index), [102]);

    upsertDailyReport(db, {
      runId: "daily-legacy-conn-1",
      reportDate: "2026-11-28",
      sourceKind: "legacy_pipeline",
      reportVersion: 2,
      report: payload,
      deliveryStatus: "delivered",
      deliveredAt: "2026-11-28T08:10:00Z",
    });
    assert.equal(getHydratedDailyReport(db, "daily-legacy-conn-1").delivery_status, "delivered");
  } finally {
    db.close();
  }
});

test("runDailyWorkflow submit/finish remain non-fatal when daily_reports write fails", (t) => {
  const fx = createCliFixture();
  t.after(() => cleanupFixture(fx));

  const mailId = insertInbound(fx.db, {
    subject: "P0 非致命降级验收邮件",
    text_body: "请在今日下班前反馈审批结论。",
    date: "2026-11-28T08:00:00+08:00",
  });
  fx.db.prepare("INSERT INTO classifications (email_id, level, classified_by) VALUES (?, 'P0', 'rule')").run(mailId);

  const serviceUrl = new URL("../src/services/daily-workflow.js", import.meta.url).href;
  const dbIndexUrl = new URL("../src/db/index.js", import.meta.url).href;
  const script = `
    import { closeDb, getDb } from ${JSON.stringify(dbIndexUrl)};
    import { runDailyWorkflow } from ${JSON.stringify(serviceUrl)};
    const options = {
      now: new Date("2026-11-28T09:00:00+08:00"),
      measure: (data) => Buffer.byteLength(JSON.stringify(data)),
    };
    const begin = await runDailyWorkflow({ action: "begin" }, options);
    const mail = begin.mails[0];
    await runDailyWorkflow({ action: "read", run_id: begin.run_id, section: "body", mail_index: mail.mail_index }, options);
    const faultDb = getDb();
    faultDb.exec(\`
      CREATE TRIGGER test_fail_daily_reports_insert
      BEFORE INSERT ON daily_reports
      BEGIN
        SELECT RAISE(ABORT, 'simulated SQLITE_BUSY');
      END;
    \`);
    closeDb();
    const submit = await runDailyWorkflow({
      action: "submit",
      run_id: begin.run_id,
      analysis: {
        summary: "即使持久化失败也不阻断提交",
        messages: [{
          mail_index: mail.mail_index,
          facts: ["请在今日下班前反馈审批结论"],
          interpretation: "P0 需今日审批",
          action_state: "required",
          knowledge_assessment: { decision: "not_reusable", reason: "单次审批" },
        }],
        actions: [],
        connections: [],
        knowledge_proposals: [],
      },
    }, options);
    const finish = await runDailyWorkflow({ action: "finish", run_id: begin.run_id, mode: "report_only" }, options);
    console.log(JSON.stringify({ run_id: begin.run_id, submit_ok: submit.verification?.ok, finish_ok: finish.verification?.ok }));
  `;

  const proc = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, HOME: fx.home, ZYMAIL_HOME: fx.home, XDG_DATA_HOME: fx.home, NODE_ENV: "test" },
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.equal(proc.status, 0, proc.stderr || proc.stdout);
  const out = JSON.parse(proc.stdout.trim());
  assert.equal(out.submit_ok, true);
  assert.equal(out.finish_ok, true);
  assert.match(proc.stderr, /daily_reports persist skipped: simulated SQLITE_BUSY/);
});

test("getHydratedDailyReport computes signals, promotes P2 risks without double-counting, sorts actions preserving original index, and handles empty windows", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  seedEmails(db);

  const report = createReportFixture({
    priorities: [
      {
        mail_index: 101,
        level: "P0",
        subject: "Q4 采购合同终版盖章确认",
        facts: ["法务已批复"],
        interpretation: "需今日用印",
        risk: "今日未盖章将错过季末结账",
      },
      {
        mail_index: 102,
        level: "P1",
        subject: "年度算力预算二次校准",
        facts: ["需要补录"],
        interpretation: "可结合 GPU 规划更新",
        evidence_gaps: ["附件表尚未解析"],
      },
    ],
    other_messages: [
      {
        mail_index: 103,
        subject: "本周机房例行巡检通知",
        risk: "停机维护将影响夜间批处理",
      },
    ],
    actions: [
      {
        mail_index: 102,
        description: "低优建议",
        deadline: null,
        priority: "low",
        disposition: "suggest",
      },
      {
        mail_index: 102,
        description: "P1 普通待办",
        deadline: "2026-11-30",
        priority: "normal",
        disposition: "create",
      },
      {
        mail_index: 101,
        description: "P0 高优待办",
        deadline: "2026-11-28",
        priority: "high",
        disposition: "create",
      },
    ],
  });

  upsertDailyReport(db, {
    runId: "2026-11-28-v2-hydrate",
    reportDate: "2026-11-28",
    sourceKind: "daily_workflow",
    report,
  });

  const hydrated = getHydratedDailyReport(db, "2026-11-28-v2-hydrate");
  assert.deepEqual(hydrated.signals, {
    risk_count: 2,
    action_create_count: 2,
    action_relate_count: 0,
    action_suggest_count: 1,
    action_needs_evidence_count: 0,
    gap_count: 1,
  });
  assert.equal(hydrated.counts.p2, 1);
  assert.equal(hydrated.other_messages.length, 1);
  assert.equal(hydrated.promoted_p2_risks.length, 1);
  assert.equal(hydrated.promoted_p2_risks[0].mail_index, 103);
  assert.equal(hydrated.promoted_p2_risks[0].level, "P2");
  // Sorted order: P0 create high (orig index 2) -> P1 create normal (orig index 1) -> P1 suggest low (orig index 0)
  assert.deepEqual(
    hydrated.actions.map((action) => action.index),
    [2, 1, 0],
  );
  assert.equal("level" in hydrated.actions[0], false);

  // Empty window returns zeroed signals and empty promoted_p2_risks
  upsertDailyReport(db, {
    runId: "2026-11-28-empty",
    reportDate: "2026-11-28",
    sourceKind: "daily_workflow",
    report: {
      run_id: "2026-11-28-empty",
      report_date: "2026-11-28",
      counts: { total: 0, p0: 0, p1: 0, p2: 0 },
      summary: "空窗口",
      priorities: [],
      actions: [],
      other_messages: [],
      connections: [],
    },
  });
  const emptyHydrated = getHydratedDailyReport(db, "2026-11-28-empty");
  assert.deepEqual(emptyHydrated.signals, {
    risk_count: 0,
    action_create_count: 0,
    action_relate_count: 0,
    action_suggest_count: 0,
    action_needs_evidence_count: 0,
    gap_count: 0,
  });
  assert.deepEqual(emptyHydrated.promoted_p2_risks, []);
  db.close();
});

test("getHydratedDailyReport sorts same-level priorities by attentionRank and coerces string mail_index for actions", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  seedEmails(db);
  db.prepare(
    "INSERT INTO emails (id, message_id, subject, from_addr, from_name, date) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(104, "<m104@test>", "P0 风险事项", "risk@example.com", "Risk", "2026-11-28T08:05:00+08:00");
  db.prepare(
    "INSERT INTO classifications (email_id, level, intent, reasoning) VALUES (?, ?, ?, ?)",
  ).run(104, "P0", "risk", "blocked");

  upsertDailyReport(db, {
    runId: "2026-11-28-attention-sort",
    reportDate: "2026-11-28",
    sourceKind: "daily_workflow",
    report: createReportFixture({
      priorities: [
        { mail_index: 102, level: "P1", subject: "P1 normal", sender: "b@example.com" },
        { mail_index: 101, level: "P0", subject: "P0 normal", sender: "a@example.com" },
        { mail_index: 105, level: "P0", subject: "P0 gap", sender: "g@example.com", evidence_gaps: ["待补充附件"] },
        { mail_index: 104, level: "P0", subject: "P0 risk", sender: "risk@example.com", risk: "阻塞发布窗口" },
      ],
      actions: [
        { mail_index: 102, description: "P1 action", priority: "normal", deadline: null, disposition: "create" },
        { mail_index: "101", description: "P0 action with string mail_index", priority: "normal", deadline: null, disposition: "create" },
      ],
    }),
  });

  const hydrated = getHydratedDailyReport(db, "2026-11-28-attention-sort");
  assert.deepEqual(
    hydrated.priorities.map((item) => item.mail_index),
    [104, 105, 101, 102],
  );
  assert.deepEqual(
    hydrated.actions.map((item) => String(item.mail_index)),
    ["101", "102"],
  );
  db.close();
});
