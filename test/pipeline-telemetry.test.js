import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";

// CLI subprocesses in this file inherit HOME and resolve the store-location
// marker before ZYMAIL_HOME. Isolate both roots before importing src/.
const testRoot = mkdtempSync(join(tmpdir(), "zymail-pipeline-telemetry-test-"));
const originalEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  ZYMAIL_HOME: process.env.ZYMAIL_HOME,
  XDG_DATA_HOME: process.env.XDG_DATA_HOME,
};
Object.assign(process.env, {
  HOME: testRoot,
  USERPROFILE: testRoot,
  ZYMAIL_HOME: testRoot,
  XDG_DATA_HOME: join(testRoot, "data"),
});
after(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(testRoot, { recursive: true, force: true });
});

const { beginPipelineRun } = await import("../src/services/pipeline-cursor.js");
const {
  dailyRunCounts,
  PIPELINE_PHASE_EVENTS,
  readPipelineEvents,
  recordPipelineEvent,
  summarizeDailyPipelineTimings,
} = await import("../src/services/pipeline-telemetry.js");
const { createTestDb } = await import("./helpers/pipeline-fixtures.js");
const { cleanupFixture, createCliFixture, insertInbound, runNodeCli } = await import("./helpers/cli-fixtures.js");

const projectRoot = resolve(import.meta.dirname, "..");
const CLI = resolve(projectRoot, "bin/zy-mail.js");

test("daily run counts summarize mails and attachments from a briefing or prepared pack", () => {
  assert.deepEqual(dailyRunCounts({ briefing: { emails: [
    { attachments: [{ attachment_id: 1 }, { attachment_id: 2 }] },
    { attachments: [] },
  ] } }), { inputCount: 2, attachmentCount: 2 });
  assert.deepEqual(dailyRunCounts({ pack: { emails: [] } }), { inputCount: 0, attachmentCount: 0 });
  assert.deepEqual(dailyRunCounts({}), {});
});

test("daily timing summary measures each phase from event timestamps", () => {
  const names = ["daily_started", "briefing_ready", "analysis_started", "analysis_completed", "artifacts_built", "deploy_started", "deploy_completed"];
  const events = names.map((event_name, index) => ({
    event_name,
    occurred_at: new Date(Date.UTC(2026, 8, 8, 2, 0, index)).toISOString(),
    duration_ms: 999,
  }));
  assert.deepEqual(summarizeDailyPipelineTimings(events), {
    mechanical_ms: 1000,
    snapshot_to_analysis_ms: 1000,
    analysis_ms: 1000,
    analysis_to_artifacts_ms: 1000,
    deploy_ms: 1000,
    daily_to_deploy_ms: 6000,
  });
  events.at(-1).event_name = "deploy_failed";
  assert.equal(summarizeDailyPipelineTimings(events).deploy_ms, 1000);
  assert.equal(summarizeDailyPipelineTimings(events).daily_to_deploy_ms, 6000);
});

test("daily timing summary returns null for missing, invalid, reversed or ambiguous events", () => {
  const events = [
    { event_name: "daily_started", occurred_at: "2026-09-08T02:00:02Z" },
    { event_name: "briefing_ready", occurred_at: "2026-09-08T02:00:01Z" },
    { event_name: "analysis_started", occurred_at: "invalid" },
    { event_name: "deploy_started", occurred_at: "2026-09-08T02:00:03Z" },
    { event_name: "deploy_completed", occurred_at: "2026-09-08T02:00:04Z" },
    { event_name: "deploy_failed", occurred_at: "2026-09-08T02:00:05Z" },
  ];
  assert.deepEqual(summarizeDailyPipelineTimings(events), {
    mechanical_ms: null,
    snapshot_to_analysis_ms: null,
    analysis_ms: null,
    analysis_to_artifacts_ms: null,
    deploy_ms: null,
    daily_to_deploy_ms: null,
  });
  assert.equal(summarizeDailyPipelineTimings([]).mechanical_ms, null);
});

test("pipeline telemetry records an event once and keeps metadata bounded", () => {
  const db = createTestDb();
  const run = beginPipelineRun(db, "daily", {
    runId: "daily-telemetry-1",
    now: "2026-09-08T02:00:00.000Z",
  });

  const first = recordPipelineEvent(db, {
    runId: run.runId,
    eventName: "daily_started",
    occurredAt: "2026-09-08T02:00:01.000Z",
    inputCount: 12,
    attachmentCount: 27,
    warningCount: 1,
  });
  const duplicate = recordPipelineEvent(db, {
    runId: run.runId,
    eventName: "daily_started",
    occurredAt: "2026-09-08T02:00:02.000Z",
    inputCount: 99,
  });

  assert.equal(first.recorded, true);
  assert.equal(duplicate.recorded, false);
  assert.equal(first.event.occurred_at, "2026-09-08T02:00:01.000Z");
  assert.equal(first.event.input_count, 12);
  assert.equal(first.event.attachment_count, 27);
  assert.equal(first.event.warning_count, 1);
  assert.deepEqual(readPipelineEvents(db, run.runId), [first.event]);
  db.close();
});

test("pipeline telemetry validates event names, runs and numeric metadata", () => {
  const db = createTestDb();
  const run = beginPipelineRun(db, "daily", { runId: "daily-telemetry-2" });

  assert.equal(PIPELINE_PHASE_EVENTS.has("analysis_started"), true);
  assert.throws(
    () => recordPipelineEvent(db, { runId: run.runId, eventName: "unknown_phase" }),
    /Unsupported pipeline phase event/,
  );
  assert.throws(
    () => recordPipelineEvent(db, { runId: "missing-run", eventName: "analysis_started" }),
    /Pipeline run not found/,
  );
  assert.throws(
    () => recordPipelineEvent(db, { runId: run.runId, eventName: "analysis_completed", durationMs: -1 }),
    /durationMs must be a non-negative integer/,
  );
  db.close();
});

test("pipeline telemetry infers adjacent phase duration when omitted", () => {
  const db = createTestDb();
  const run = beginPipelineRun(db, "daily", { runId: "daily-telemetry-duration" });

  recordPipelineEvent(db, {
    runId: run.runId,
    eventName: "analysis_started",
    occurredAt: "2026-09-08T02:00:00.000Z",
  });
  const completed = recordPipelineEvent(db, {
    runId: run.runId,
    eventName: "analysis_completed",
    occurredAt: "2026-09-08T02:00:01.234Z",
  });

  assert.equal(completed.event.duration_ms, 1234);
  db.close();
});

test("pipeline telemetry keeps explicit duration and rejects reverse phase order", () => {
  const db = createTestDb();
  const run = beginPipelineRun(db, "daily", { runId: "daily-telemetry-duration-order" });

  const reverse = recordPipelineEvent(db, {
    runId: run.runId,
    eventName: "analysis_completed",
    occurredAt: "2026-09-08T02:00:00.000Z",
  });
  assert.equal(reverse.event.duration_ms, null);

  recordPipelineEvent(db, {
    runId: run.runId,
    eventName: "analysis_started",
    occurredAt: "2026-09-08T02:00:01.000Z",
  });
  const explicit = recordPipelineEvent(db, {
    runId: run.runId,
    eventName: "artifacts_built",
    occurredAt: "2026-09-08T02:00:02.000Z",
    durationMs: 7,
  });
  assert.equal(explicit.event.duration_ms, 7);
  db.close();
});

test("pipeline phase command records and reads a portable timeline", () => {
  const fixture = createCliFixture();
  const emailId = insertInbound(fixture.db, { message_id: "timeline-mail" });
  const run = beginPipelineRun(fixture.db, "daily", {
    runId: "daily-telemetry-cli",
    now: "2026-09-08T02:00:00.000Z",
  });
  assert.equal(run.endIndex, emailId);
  fixture.db.close();

  try {
    const started = runNodeCli(fixture.home, [
      CLI,
      "pipeline",
      "phase",
      "--run-id",
      run.runId,
      "--event",
      "analysis_started",
      "--occurred-at",
      "2026-09-08T02:00:00.000Z",
      "--input-count",
      "1",
      "--agent-json",
    ]);
    assert.equal(started.status, 0, started.stderr);
    const startedEnvelope = JSON.parse(started.stdout);
    assert.equal(startedEnvelope.code, "PIPELINE_EVENT_RECORDED");
    assert.equal(startedEnvelope.data.event.event_name, "analysis_started");
    assert.equal(startedEnvelope.data.event.input_count, 1);

    const completed = runNodeCli(fixture.home, [
      CLI,
      "pipeline",
      "phase",
      "--run-id",
      run.runId,
      "--event",
      "analysis_completed",
      "--occurred-at",
      "2026-09-08T02:00:01.234Z",
      "--agent-json",
    ]);
    assert.equal(completed.status, 0, completed.stderr);
    assert.equal(JSON.parse(completed.stdout).data.event.duration_ms, 1234);

    const timeline = runNodeCli(fixture.home, [
      CLI,
      "pipeline",
      "timeline",
      "--run-id",
      run.runId,
      "--agent-json",
    ]);
    assert.equal(timeline.status, 0, timeline.stderr);
    const timelineEnvelope = JSON.parse(timeline.stdout);
    assert.equal(timelineEnvelope.code, "PIPELINE_TIMELINE_READY");
    assert.deepEqual(timelineEnvelope.data.events.map((event) => event.event_name), [
      "analysis_started",
      "analysis_completed",
    ]);
    assert.equal(timelineEnvelope.data.run_id, run.runId);
    assert.equal(timelineEnvelope.data.pipeline, "daily");
    assert.doesNotMatch(timeline.stdout, /timeline-mail|body|sender@example/);
  } finally {
    cleanupFixture(fixture);
  }
});

test("pipeline verify returns a non-zero failure for an unknown run", () => {
  const fixture = createCliFixture();
  fixture.db.close();
  try {
    const result = runNodeCli(fixture.home, [
      CLI,
      "pipeline",
      "verify",
      "--run-id",
      "missing-daily-run",
      "--require-deploy",
      "--agent-json",
    ]);
    assert.equal(result.status, 1, result.stderr);
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.status, "failed");
    assert.equal(envelope.code, "PIPELINE_VERIFICATION_FAILED");
    assert.equal(envelope.data.checks[0].name, "pipeline_run");
  } finally {
    cleanupFixture(fixture);
  }
});
