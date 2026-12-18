import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";

import {
  cleanupFixture,
  createCliFixture,
  createFakeLarkCli,
  insertInbound,
  readJson,
  runNodeCli,
} from "./helpers/cli-fixtures.js";

const projectRoot = resolve(import.meta.dirname, "..");

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

test("patrol agent mode returns a committed portable briefing handoff", () => {
  const fixture = createCliFixture();
  insertInbound(fixture.db, {
    message_id: "patrol-agent-1",
    subject: "巡逻测试",
    date: "2026-08-27T10:00:00+08:00",
  });
  fixture.db.close();

  try {
    const result = runNodeCli(fixture.home, ["bin/zy-mail.js", "patrol", "--agent-json"]);
    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.schema_version, 1);
    assert.equal(envelope.product, "zy-mail");
    assert.equal(envelope.command, "patrol");
    assert.equal(envelope.code, "PATROL_BRIEFING_READY");
    assert.equal(envelope.data.pipeline, "patrol");
    assert.equal(typeof envelope.data.run_id, "string");
    assert.equal(envelope.data.cursor.committed, true);
    assert.deepEqual(envelope.data.counts, { total: 1, p0: 0, p1: 0, p2: 1 });
    assert.equal(envelope.data.paths.briefing, join(fixture.home, "data", "patrol-briefing.json"));
    assert.equal(envelope.data.path_refs.root, "ZYMAIL_HOME");
    assert.equal(envelope.data.path_refs.briefing, "data/patrol-briefing.json");
    assert.equal(readFileSync(envelope.data.paths.briefing, "utf8").includes(envelope.data.run_id), true);
    assert.doesNotMatch(result.stdout, /Patrol briefing ready:/);
    assert.match(result.stderr, /Patrol briefing ready/i);

    const restored = runNodeCli(fixture.home, ["bin/zy-mail.js", "patrol", "--agent-json"]);
    assert.equal(restored.status, 0, restored.stderr);
    const restoredEnvelope = JSON.parse(restored.stdout);
    assert.equal(restoredEnvelope.code, "PATROL_BRIEFING_RESTORED");
    assert.equal(restoredEnvelope.data.run_id, envelope.data.run_id);
    assert.deepEqual(restoredEnvelope.data.cursor, envelope.data.cursor);
  } finally {
    cleanupFixture({ ...fixture, db: null });
  }
});

test("patrol agent mode reports the window guard without exposing a stale briefing path", () => {
  const fixture = createCliFixture();
  fixture.db.close();

  try {
    const result = spawnSync(process.execPath, ["scripts/pipeline/mail-patrol.js", "--agent-json"], {
      cwd: projectRoot,
      env: {
        ...process.env,
        NODE_ENV: "test",
        ZYMAIL_TEST_NOW: "2026-08-30T10:00:00+08:00",
        ZYMAIL_HOME: fixture.home,
      },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.code, "PATROL_SKIPPED_OUTSIDE_WINDOW");
    assert.equal(envelope.data.guard.allowed, false);
    assert.deepEqual(envelope.data.paths, {});
    assert.deepEqual(envelope.data.path_refs, { root: "ZYMAIL_HOME" });
    assert.doesNotMatch(result.stdout, /patrol-briefing\.json/);
  } finally {
    cleanupFixture({ home: fixture.home, db: null });
  }
});

test("patrol distinguishes a rebuilt snapshot and blocks a changed committed window before writing", () => {
  const fixture = createCliFixture();
  try {
    const id = "patrol-recovery-inbound";
    insertInbound(fixture.db, { message_id: id, subject: "Original subject" });
    const original = runPatrol(fixture, "patrol");
    const briefingPath = original.data.paths.briefing;
    unlinkSync(briefingPath);
    fixture.db.prepare("UPDATE emails SET subject = ? WHERE message_id = ?").run("Rebuilt subject", id);

    const rebuilt = runPatrol(fixture, "patrol");
    assert.equal(rebuilt.code, "PATROL_BRIEFING_REBUILT");
    assert.equal(rebuilt.next_action.code, "ANALYZE_PATROL_BRIEFING");
    assert.equal(rebuilt.data.run_id, original.data.run_id);
    assert.deepEqual(rebuilt.data.cursor, original.data.cursor);
    assert.equal(readJson(briefingPath).emails[0].subject, "Rebuilt subject");
    assert.equal(runPatrol(fixture, "patrol").code, "PATROL_BRIEFING_REBUILT");

    unlinkSync(briefingPath);
    fixture.db.prepare("DELETE FROM emails WHERE message_id = ?").run(id);
    const blocked = patrolCommand(fixture, ["patrol"]);
    assert.equal(blocked.status, 2, blocked.stderr || blocked.stdout);
    const failure = JSON.parse(blocked.stdout);
    assert.equal(failure.code, "PATROL_WINDOW_MISMATCH");
    assert.equal(failure.status, "blocked");
    assert.equal(failure.data.run_id, original.data.run_id);
    assert.deepEqual(failure.data.cursor, original.data.cursor);
    assert.equal(failure.data.counts.total, 1);
    assert.deepEqual(failure.data.paths, {});
    assert.equal(existsSync(briefingPath), false);
  } finally {
    cleanupFixture(fixture);
  }
});

test("public patrol-card command creates a run-bound Agent envelope", () => {
  const fixture = createCliFixture();
  const messageId = "patrol-card-1";
  insertInbound(fixture.db, {
    message_id: messageId,
    subject: "卡片测试",
    date: "2026-08-27T10:00:00+08:00",
  });
  fixture.db.close();

  try {
    const patrol = runNodeCli(fixture.home, ["scripts/pipeline/mail-patrol.js", "--agent-json"]);
    assert.equal(patrol.status, 0, patrol.stderr);
    const patrolResult = JSON.parse(patrol.stdout);
    const briefingPath = patrolResult.data.paths.briefing;
    const briefing = JSON.parse(readFileSync(briefingPath, "utf8"));
    const schema = runPatrol(fixture, "schema", "patrol-card", "analysis");
    assert.equal(schema.data.input_schema.properties.schema_version.const, 1);
    assert.equal(schema.data.input_schema.properties.pipeline.const, "patrol");
    const skill = readFileSync(join(projectRoot, "skill", "references", "patrol.md"), "utf8");
    const example = skill.split("```json\n")[1].split("\n```")[0];
    const analysis = JSON.parse(example);
    analysis.run_id = briefing.run_id;
    analysis.messages[0].message_id = messageId;
    const analysisPath = join(fixture.data, "patrol-analysis.json");
    const cardPath = join(fixture.data, "patrol-card.json");
    writeJson(analysisPath, analysis);

    const result = runNodeCli(fixture.home, [
      "bin/zy-mail.js",
      "patrol-card",
      "--briefing", briefingPath,
      "--analysis", analysisPath,
      "--output", cardPath,
      "--agent-json",
    ]);
    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.command, "patrol-card");
    assert.equal(envelope.code, "PATROL_CARD_READY");
    assert.equal(envelope.data.pipeline, "patrol");
    assert.equal(envelope.data.run_id, briefing.run_id);
    assert.equal(envelope.data.paths.card, cardPath);
    assert.equal(envelope.data.path_refs.card, "data/patrol-card.json");
    const card = JSON.parse(readFileSync(cardPath, "utf8"));
    assert.equal(card.schema_version, 2);
    assert.equal(card.source, "agent-analysis");
    assert.equal(card.pipeline, "patrol");
    assert.equal(card.run_id, briefing.run_id);
    assert.deepEqual(card.counts, { total: 1, p0: 0, p1: 0, p2: 1 });
    assert.equal(card.card.schema, "2.0");

    analysis.run_id = `${briefing.run_id}-different`;
    writeJson(analysisPath, analysis);
    const rejected = runNodeCli(fixture.home, [
      "bin/zy-mail.js",
      "patrol-card",
      "--briefing", briefingPath,
      "--analysis", analysisPath,
      "--output", join(fixture.data, "rejected-card.json"),
      "--agent-json",
    ]);
    assert.equal(rejected.status, 1, rejected.stderr);
    const rejectedEnvelope = JSON.parse(rejected.stdout);
    assert.equal(rejectedEnvelope.status, "failed");
    assert.equal(rejectedEnvelope.code, "ANALYSIS_IDENTITY_MISMATCH");

    const legacyCardPath = join(fixture.data, "legacy-patrol-card.json");
    const legacy = runNodeCli(fixture.home, [
      "scripts/pipeline/build-patrol-card.js",
      "--briefing", briefingPath,
      "--summaries", JSON.stringify({ [messageId]: { summary: "兼容路径摘要" } }),
      "--output", legacyCardPath,
    ]);
    assert.equal(legacy.status, 0, legacy.stderr);
    const legacyCard = JSON.parse(readFileSync(legacyCardPath, "utf8"));
    assert.equal(legacyCard.schema, "2.0");
    assert.equal(legacyCard.schema_version, undefined);
  } finally {
    cleanupFixture({ home: fixture.home, db: null });
  }
});

test("public patrol-card command keeps an empty window artifact-free", () => {
  const fixture = createCliFixture();
  fixture.db.close();

  try {
    const patrol = runNodeCli(fixture.home, ["bin/zy-mail.js", "patrol", "--agent-json"]);
    assert.equal(patrol.status, 0, patrol.stderr);
    const patrolResult = JSON.parse(patrol.stdout);
    const cardPath = join(fixture.data, "empty-patrol-card.json");
    const result = runNodeCli(fixture.home, [
      "bin/zy-mail.js",
      "patrol-card",
      "--briefing", patrolResult.data.paths.briefing,
      "--output", cardPath,
      "--agent-json",
    ]);
    assert.equal(result.status, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    assert.equal(envelope.code, "PATROL_CARD_SKIPPED_EMPTY");
    assert.equal(envelope.data.generated, false);
    assert.equal(existsSync(cardPath), false);
    const completed = runPatrol(fixture, "patrol", "--finish", patrolResult.data.run_id);
    assert.equal(completed.code, "PATROL_COMPLETED");
    assert.equal(completed.data.counts.total, 0);

    const next = runPatrol(fixture, "patrol");
    assert.equal(next.code, "PATROL_BRIEFING_READY");
    assert.notEqual(next.data.run_id, patrolResult.data.run_id);
  } finally {
    cleanupFixture({ home: fixture.home, db: null });
  }
});

const PATROL_TEST_DATE = "2026-08-27T10:00:00+08:00";
const NEXT_WORKDAY = "2026-08-28T10:00:00+08:00";

function patrolCommand(fixture, args, env = {}) {
  return spawnSync(process.execPath, ["bin/zy-mail.js", ...args, "--agent-json"], {
    cwd: projectRoot,
    env: {
      ...process.env,
      NODE_ENV: "test",
      ZYMAIL_TEST_NOW: PATROL_TEST_DATE,
      ZYMAIL_HOME: fixture.home,
      ...env,
    },
    encoding: "utf8",
  });
}

function runPatrol(fixture, ...args) {
  const result = patrolCommand(fixture, args);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function writePatrolAnalysis(fixture, briefing) {
  const analysis = {
    schema_version: 1,
    pipeline: "patrol",
    run_id: briefing.run_id,
    counts: {
      p2: briefing.level_counts.P2,
      p0: briefing.level_counts.P0,
      p1: briefing.level_counts.P1,
      total: briefing.emails.length,
    },
    summary: "确认巡逻窗口内邮件的处理情况",
    messages: briefing.emails.map(({ message_id }) => ({
      message_id,
      facts: ["邮件已进入巡逻窗口"],
      interpretation: "已读取本地邮件并确认内容。",
      action_state: "none",
    })),
    connections: [],
    actions: [],
  };
  const analysisPath = join(fixture.data, `${briefing.run_id}-analysis.json`);
  writeJson(analysisPath, analysis);
  return analysisPath;
}

test("an interrupted patrol can finish its old window and then consume a later email", t => {
  const fixture = createCliFixture();
  t.after(() => cleanupFixture(fixture));
  insertInbound(fixture.db, { message_id: "first-workday" });
  const first = runPatrol(fixture, "patrol");
  const analysis = writePatrolAnalysis(fixture, readJson(first.data.paths.briefing));
  insertInbound(fixture.db, { message_id: "next-workday" });

  const restored = patrolCommand(fixture, ["patrol"], { ZYMAIL_TEST_NOW: NEXT_WORKDAY });
  assert.equal(restored.status, 0, restored.stderr || restored.stdout);
  const old = JSON.parse(restored.stdout);
  assert.equal(old.code, "PATROL_BRIEFING_RESTORED");
  assert.equal(old.data.run_id, first.data.run_id);
  assert.equal(old.data.run_date, "2026-08-27");
  assert.equal(old.data.recovered_prior_day, true);
  assert.deepEqual(old.data.notification, { state: "not_attempted" });
  assert.deepEqual(old.data.cursor, { start_exclusive: 0, end_inclusive: 1, committed: true });

  const noAnalysis = patrolCommand(fixture, ["patrol", "--finish", first.data.run_id]);
  assert.equal(JSON.parse(noAnalysis.stdout).code, "PATROL_ANALYSIS_REQUIRED");
  const finished = patrolCommand(fixture, ["patrol", "--finish", first.data.run_id, "--analysis", analysis],
    { ZYMAIL_TEST_NOW: "2026-08-30T05:00:00+08:00" });
  assert.equal(finished.status, 0, finished.stderr || finished.stdout);
  const completion = JSON.parse(finished.stdout);
  assert.equal(completion.code, "PATROL_COMPLETED");
  assert.equal(completion.data.notification.state, "not_attempted");

  const next = patrolCommand(fixture, ["patrol"], { ZYMAIL_TEST_NOW: NEXT_WORKDAY });
  assert.equal(next.status, 0, next.stderr || next.stdout);
  const result = JSON.parse(next.stdout);
  assert.equal(result.code, "PATROL_BRIEFING_READY");
  assert.notEqual(result.data.run_id, first.data.run_id);
  assert.deepEqual(result.data.cursor, { start_exclusive: 1, end_inclusive: 2, committed: true });
  assert.deepEqual(readJson(result.data.paths.briefing).emails.map(email => email.message_id), ["next-workday"]);

  const replay = runPatrol(fixture, "patrol", "--finish", first.data.run_id);
  assert.equal(replay.code, "PATROL_COMPLETED");
  assert.equal(replay.data.run_id, first.data.run_id);
  assert.deepEqual(replay.data.cursor, completion.data.cursor);
  assert.equal(replay.side_effects.local_write, false);
});

test("a cross-day staging recovery keeps its original date, rejects notification and consumes the next window", t => {
  const fixture = createCliFixture();
  t.after(() => cleanupFixture(fixture));
  insertInbound(fixture.db, { message_id: "in-window" });
  fixture.db.prepare(`INSERT INTO pipeline_runs
    (run_id, pipeline, start_index, end_index, input_count, status, created_at)
    VALUES ('staged-patrol', 'patrol', 0, 1, 1, 'staging', ?)`).run(PATROL_TEST_DATE);
  insertInbound(fixture.db, { message_id: "after-window" });

  const atRecovery = { ZYMAIL_TEST_NOW: NEXT_WORKDAY };
  const restored = patrolCommand(fixture, ["patrol"], atRecovery);
  assert.equal(restored.status, 0, restored.stderr);
  const { data } = JSON.parse(restored.stdout);
  assert.equal(data.run_id, "staged-patrol");
  assert.equal(data.run_date, "2026-08-27");
  assert.equal(data.recovered_prior_day, true);
  assert.deepEqual(data.notification, { state: "not_attempted" });
  assert.deepEqual(data.cursor, { start_exclusive: 0, end_inclusive: 1, committed: true });
  const briefing = readJson(data.paths.briefing);
  assert.deepEqual(briefing.emails.map(email => email.message_id), ["in-window"]);
  const analysis = writePatrolAnalysis(fixture, briefing);
  const card = join(fixture.data, "previous-day-card.json");
  runPatrol(fixture, "patrol-card", "--briefing", data.paths.briefing, "--analysis", analysis, "--output", card);

  writeFileSync(join(fixture.home, "config.toml"), '[user]\nfeishu_open_id = "ou_test"\n');
  const log = join(fixture.home, "provider-calls");
  const { fakeBin } = createFakeLarkCli(fixture.home, 'require("node:fs").writeFileSync(process.env.PATROL_SENT_LOG, "called")');
  const send = patrolCommand(fixture, ["send-feishu", "--card", card],
    { ...atRecovery, PATH: `${fakeBin}${delimiter}${process.env.PATH}`, PATROL_SENT_LOG: log });
  assert.equal(JSON.parse(send.stdout).code, "FEISHU_PATROL_RUN_EXPIRED");
  assert.equal(existsSync(log), false);
  assert.equal(fixture.db.prepare("SELECT COUNT(*) AS n FROM workspace_operations WHERE kind='delivery'").get().n, 0);

  const completed = patrolCommand(fixture, ["patrol", "--finish", data.run_id, "--analysis", analysis], atRecovery);
  assert.equal(JSON.parse(completed.stdout).data.notification.state, "not_attempted");
  const next = JSON.parse(patrolCommand(fixture, ["patrol"], atRecovery).stdout);
  assert.equal(next.data.run_date, "2026-08-28");
  assert.deepEqual(next.data.cursor, { start_exclusive: 1, end_inclusive: 2, committed: true });
  assert.deepEqual(readJson(next.data.paths.briefing).emails.map(email => email.message_id), ["after-window"]);
});

test("a terminated patrol gate holder releases the gate without locking the mailbox", { timeout: 15_000 }, async t => {
  const fixture = createCliFixture();
  t.after(() => cleanupFixture(fixture));
  writeFileSync(join(fixture.data, "patrol-run.lock"), "");
  insertInbound(fixture.db, { message_id: "staged-window" });
  fixture.db.prepare(`INSERT INTO pipeline_runs
    (run_id, pipeline, start_index, end_index, input_count, status, created_at)
    VALUES ('gate-fixture-run', 'patrol', 0, 1, 1, 'staging', ?)`).run(PATROL_TEST_DATE);

  const gate = spawn(process.execPath, ["--input-type=module", "-e", [
    'import { DatabaseSync } from "node:sqlite";',
    'const gate = new DatabaseSync(process.argv[1]);',
    'gate.exec("BEGIN IMMEDIATE");',
    'process.stdout.write("gate-held");',
    'setInterval(() => {}, 1000);',
  ].join("\n"), join(fixture.data, "patrol-gate.db")], { stdio: ["ignore", "pipe", "pipe"] });
  const closed = once(gate, "close");
  try {
    const marker = await Promise.race([once(gate.stdout, "data"), closed]);
    assert.equal(String(marker[0]), "gate-held");
    insertInbound(fixture.db, { message_id: "following-window" });

    const contended = patrolCommand(fixture, ["patrol"]);
    assert.equal(JSON.parse(contended.stdout).code, "PATROL_IN_PROGRESS");
  } finally {
    gate.kill("SIGKILL");
    await closed;
  }

  const resumed = runPatrol(fixture, "patrol");
  assert.equal(resumed.data.run_id, "gate-fixture-run");
  assert.deepEqual(resumed.data.cursor, { start_exclusive: 0, end_inclusive: 1, committed: true });
  assert.deepEqual(readJson(resumed.data.paths.briefing).emails.map(email => email.message_id), ["staged-window"]);
});

function setupPatrolNotification(t, { configured = true, receive = "accepted" } = {}) {
  const fixture = createCliFixture();
  t.after(() => cleanupFixture(fixture));
  insertInbound(fixture.db, { message_id: "patrol-notification" });
  const patrol = runPatrol(fixture, "patrol");
  const runId = patrol.data.run_id;
  const analysis = writePatrolAnalysis(fixture, readJson(patrol.data.paths.briefing));
  const cardPath = join(fixture.data, "patrol-notification.json");
  runPatrol(fixture, "patrol-card", "--briefing", patrol.data.paths.briefing, "--analysis", analysis, "--output", cardPath);
  const recorded = join(fixture.data, "lark-calls.jsonl");
  const { fakeBin } = createFakeLarkCli(fixture.home, [
    'const { appendFileSync, readFileSync } = require("node:fs");',
    'const args = process.argv.slice(2);',
    'const method = args[1];',
    'const input = method === "+messages-send" ? JSON.parse(readFileSync(0, "utf8")) : null;',
    'appendFileSync(process.env.CAPTURE_FILE, JSON.stringify({ args, input }) + "\\n");',
    'if (method === "+messages-mget") {',
    '  process.stdout.write(JSON.stringify({ok:true, data:{items:[{message_id:"om_patrol_receipt", chat_id:"oc_test"}]}}));',
    '} else if (process.env.TEST_FEISHU_RECEIVE === "crash" && process.env.ZYMAIL_COMMAND === "send-feishu") {',
    '  process.kill(process.ppid, "SIGKILL");',
    '} else if (process.env.TEST_FEISHU_RECEIVE === "unknown") {',
    '  process.exit(1);',
    '} else if (process.env.TEST_FEISHU_RECEIVE === "accepted") {',
    '  process.stdout.write(JSON.stringify({ok:true, data:{message_id:"om_patrol_receipt"}}));',
    '} else {',
    '  process.stdout.write(JSON.stringify({ok:true, data:{}}));',
    '}',
  ].join("\n"));
  if (configured) writeFileSync(join(fixture.home, "config.toml"), [
    "[user]",
    'feishu_open_id = "ou_test"',
    "[feishu]",
    'as = "bot"',
    'chat_id = "oc_test"',
    "",
  ].join("\n"));
  const env = {
    PATH: `${fakeBin}${delimiter}${process.env.PATH || ""}`,
    CAPTURE_FILE: recorded,
    TEST_FEISHU_RECEIVE: receive,
  };
  function send() {
    return JSON.parse(patrolCommand(fixture, ["send-feishu", "--card", cardPath], env).stdout);
  }
  function reconcile(now = PATROL_TEST_DATE) {
    return JSON.parse(patrolCommand(fixture, ["send-feishu", "--reconcile", runId], { ...env, ZYMAIL_TEST_NOW: now }).stdout);
  }
  function calls() {
    if (!existsSync(recorded)) return [];
    return readFileSync(recorded, "utf8").trim().split("\n").map(line => JSON.parse(line));
  }
  return { fixture, send, reconcile, calls, runId, analysis };
}

test("Feishu submits one patrol notification and reads back the original receipt after the run finishes", t => {
  const { fixture, send, reconcile, calls, runId, analysis } = setupPatrolNotification(t);
  const first = send();
  assert.equal(first.status, "sent_unverified");
  assert.equal(first.data.notification_state, "sent_unverified");
  assert.equal(first.data.message_id, "om_patrol_receipt");
  assert.deepEqual(first.next_action.args, { run_id: runId });
  assert.equal(first.side_effects.external_notification, true);

  const retry = send();
  assert.equal(retry.data.message_id, first.data.message_id);
  assert.equal(retry.side_effects.external_notification, false);
  assert.equal(calls().length, 1);
  const restored = JSON.parse(patrolCommand(fixture, ["patrol"], { ZYMAIL_TEST_NOW: NEXT_WORKDAY }).stdout);
  assert.equal(restored.data.recovered_prior_day, true);
  assert.deepEqual(restored.data.notification, { state: "sent_unverified", message_id: "om_patrol_receipt" });
  const finished = runPatrol(fixture, "patrol", "--finish", runId, "--analysis", analysis);
  assert.equal(finished.data.notification.state, "sent_unverified");
  assert.equal(finished.data.notification.message_id, first.data.message_id);

  const checked = reconcile(NEXT_WORKDAY);
  assert.equal(checked.code, "FEISHU_DELIVERY_CONFIRMED");
  assert.equal(checked.data.message_id, first.data.message_id);
  assert.equal(checked.side_effects.remote_read, true);
  assert.equal(checked.side_effects.external_notification, false);
  assert.equal(checked.side_effects.local_write, false);
  assert.deepEqual(calls().map(({ args }) => [args[1], ...args.slice(2, 6)]), [
    ["+messages-send", "--as", "bot", "--chat-id", "oc_test"],
    ["+messages-mget", "--as", "bot", "--message-ids", "om_patrol_receipt"],
  ]);
});

for (const receive of ["unknown", "missing-id"]) {
  test(`Feishu preserves a patrol attempt when the provider result is ${receive}`, t => {
    const { fixture, send, reconcile, calls, runId, analysis } = setupPatrolNotification(t, { receive });
    const first = send();
    assert.equal(first.code, receive === "unknown" ? "FEISHU_DELIVERY_UNKNOWN" : "FEISHU_DELIVERY_UNCONFIRMABLE");
    assert.equal(first.side_effects.external_notification, true);
    assert.equal(first.data.message_id, undefined);
    const replay = send();
    assert.equal(replay.code, first.code);
    assert.equal(replay.side_effects.external_notification, false);

    const checked = reconcile();
    assert.equal(checked.code, "FEISHU_DELIVERY_UNCONFIRMABLE");
    assert.equal(checked.data.message_id, undefined);
    assert.equal(checked.side_effects.remote_read, false);
    assert.equal(checked.next_action, null);
    assert.equal(calls().length, 1);

    const finished = runPatrol(fixture, "patrol", "--finish", runId, "--analysis", analysis);
    assert.equal(finished.data.notification.state, first.data.notification_state);
  });
}

test("Feishu preserves the original claim after a terminated sender process", t => {
  const { fixture, send, reconcile, calls, runId, analysis } = setupPatrolNotification(t, { receive: "crash" });
  assert.equal(send().code, "COMMAND_OUTCOME_UNKNOWN");
  assert.equal(calls().length, 1);
  const replay = send();
  assert.equal(replay.code, "FEISHU_DELIVERY_UNKNOWN");
  assert.equal(replay.side_effects.external_notification, false);
  assert.equal(reconcile().code, "FEISHU_DELIVERY_UNCONFIRMABLE");
  assert.equal(calls().length, 1);
  assert.equal(runPatrol(fixture, "patrol", "--finish", runId, "--analysis", analysis).data.notification.state, "unknown");
});

test("Feishu skips an unconfigured patrol notification and the run can still finish", t => {
  const { fixture, send, reconcile, calls, runId, analysis } = setupPatrolNotification(t, { configured: false });
  assert.equal(send().code, "FEISHU_SKIPPED_NOT_CONFIGURED");
  assert.equal(reconcile().code, "FEISHU_DELIVERY_NOT_ATTEMPTED");
  assert.equal(calls().length, 0);
  assert.equal(runPatrol(fixture, "patrol", "--finish", runId, "--analysis", analysis).code, "PATROL_COMPLETED");
});
