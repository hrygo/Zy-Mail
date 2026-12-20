import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { createTestDb, insertEmail } from "./helpers/pipeline-fixtures.js";
import {
  cleanupFixture,
  createCliFixture,
  insertInbound,
  queryCursor,
  readJson,
  resetCursorToCurrentMax,
  runNodeCli,
} from "./helpers/cli-fixtures.js";
import {
  beginPipelineRun,
  commitPipelineRun,
  loadPipelineWindow,
  readPipelineCursor,
} from "../src/services/pipeline-cursor.js";

const projectRoot = resolve(import.meta.dirname, "..");

test("patrol consumes only rows after its local cursor and does not call API", () => {
  const fixture = createCliFixture();
  insertInbound(fixture.db, { message_id: "baseline" });
  resetCursorToCurrentMax(fixture.db);
  insertInbound(fixture.db, { message_id: "new-1", subject: "new" });
  fixture.db.close();

  const result = runNodeCli(fixture.home, ["scripts/pipeline/mail-patrol.js"]);
  assert.equal(result.status, 0, result.stderr);
  const output = readJson(join(fixture.data, "patrol-briefing.json"));
  assert.equal(output.source, "local-db");
  assert.equal(output.pipeline, "patrol");
  assert.deepEqual(output.emails.map((mail) => mail.message_id), ["new-1"]);
  assert.equal(output.cursor.committed, true);
  assert.equal(output.emails[0].mail_index > output.cursor.start_exclusive, true);
  assert.doesNotMatch(result.stdout + result.stderr, /ApiSession|getInboxFids|readMessage/);
  cleanupFixture(fixture);
});

test("patrol advances its cursor independently and reports an empty window", () => {
  const fixture = createCliFixture();
  const baselineId = insertInbound(fixture.db, { message_id: "baseline" });
  resetCursorToCurrentMax(fixture.db);
  fixture.db.close();

  const first = runNodeCli(fixture.home, ["scripts/pipeline/mail-patrol.js"]);
  assert.equal(first.status, 0, first.stderr);
  const empty = readJson(join(fixture.data, "patrol-briefing.json"));
  assert.equal(empty.new_count, 0);
  assert.equal(queryCursor(fixture.home, "patrol").committed_index, baselineId);
  cleanupFixture(fixture);
});

test("patrol repairs a committed run when its briefing commit flag was not finalized", () => {
  const fixture = createCliFixture();
  const briefingPath = join(fixture.data, "patrol-briefing.json");
  fixture.db.prepare(`INSERT INTO pipeline_runs
    (run_id, pipeline, start_index, end_index, input_count, status, briefing_path, created_at)
    VALUES (?, 'patrol', 0, 2, 0, 'ready', ?, ?)`)
    .run("patrol-ready-run", briefingPath, "2026-08-27T09:00:00+08:00");
  fixture.db.prepare(`UPDATE pipeline_cursors
    SET committed_index = 2, last_run_id = 'patrol-ready-run', last_success_at = ?, updated_at = ?
    WHERE pipeline = 'patrol'`)
    .run("2026-08-27T09:00:01+08:00", "2026-08-27T09:00:01+08:00");
  fixture.db.close();
  writeFileSync(briefingPath, JSON.stringify({
    schema_version: 2,
    pipeline: "patrol",
    source: "local-db",
    run_id: "patrol-ready-run",
    cursor: { start_exclusive: 0, end_inclusive: 2, committed: false },
    emails: [],
  }));

  const result = runNodeCli(fixture.home, ["scripts/pipeline/mail-patrol.js"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readJson(briefingPath).cursor.committed, true);
  assert.equal(readJson(briefingPath).run_id, "patrol-ready-run");
  assert.equal(queryCursor(fixture.home, "patrol").last_run_id, "patrol-ready-run");
  cleanupFixture(fixture);
});

test("patrol rebuilds a malformed committed briefing from its committed local window", () => {
  const fixture = createCliFixture();
  const emailId = insertInbound(fixture.db, { message_id: "patrol-rebuild", subject: "rebuild me" });
  const briefingPath = join(fixture.data, "patrol-briefing.json");
  fixture.db.prepare(`INSERT INTO pipeline_runs
    (run_id, pipeline, start_index, end_index, input_count, status, briefing_path, created_at)
    VALUES (?, 'patrol', 0, ?, 1, 'ready', ?, ?)`)
    .run("patrol-malformed-run", emailId, briefingPath, "2026-08-27T09:00:00+08:00");
  fixture.db.prepare(`UPDATE pipeline_cursors
    SET committed_index = ?, last_run_id = 'patrol-malformed-run', last_success_at = ?, updated_at = ?
    WHERE pipeline = 'patrol'`)
    .run(emailId, "2026-08-27T09:00:01+08:00", "2026-08-27T09:00:01+08:00");
  fixture.db.close();
  writeFileSync(briefingPath, JSON.stringify({ new_count: 0, emails: [] }));

  const result = runNodeCli(fixture.home, ["scripts/pipeline/mail-patrol.js"]);
  assert.equal(result.status, 0, result.stderr);
  const output = readJson(briefingPath);
  assert.equal(output.schema_version, 2);
  assert.equal(output.pipeline, "patrol");
  assert.equal(output.source, "local-db");
  assert.equal(output.run_id, "patrol-malformed-run");
  assert.deepEqual(output.cursor, { start_exclusive: 0, end_inclusive: emailId, committed: true });
  assert.deepEqual(output.emails.map((mail) => mail.message_id), ["patrol-rebuild"]);
  cleanupFixture(fixture);
});

test("patrol rebuilds a same-run briefing whose email count diverges from the committed run", () => {
  const fixture = createCliFixture();
  const emailId = insertInbound(fixture.db, { message_id: "patrol-count-rebuild" });
  const briefingPath = join(fixture.data, "patrol-briefing.json");
  fixture.db.prepare(`INSERT INTO pipeline_runs
    (run_id, pipeline, start_index, end_index, input_count, status, briefing_path, created_at)
    VALUES (?, 'patrol', 0, ?, 1, 'ready', ?, ?)`)
    .run("patrol-count-run", emailId, briefingPath, "2026-08-27T09:00:00+08:00");
  fixture.db.prepare(`UPDATE pipeline_cursors
    SET committed_index = ?, last_run_id = 'patrol-count-run', last_success_at = ?, updated_at = ?
    WHERE pipeline = 'patrol'`)
    .run(emailId, "2026-08-27T09:00:01+08:00", "2026-08-27T09:00:01+08:00");
  fixture.db.close();
  writeFileSync(briefingPath, JSON.stringify({
    schema_version: 2,
    pipeline: "patrol",
    source: "local-db",
    run_id: "patrol-count-run",
    cursor: { start_exclusive: 0, end_inclusive: emailId, committed: true },
    new_count: 0,
    emails: [],
  }));

  const result = runNodeCli(fixture.home, ["scripts/pipeline/mail-patrol.js"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readJson(briefingPath).emails.map((mail) => mail.message_id), ["patrol-count-rebuild"]);
  cleanupFixture(fixture);
});

test("the local CLI fixture itself does not rely on a live application DB", () => {
  const db = createTestDb();
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM pipeline_cursors").get().count, 2);
  db.close();
});

test("daily starts a new local run without reusing a stale generated Feishu card", () => {
  const fixture = createCliFixture();
  writeFileSync(join(fixture.data, "feishu-card.json"), JSON.stringify({
    schema_version: 2,
    source: "agent-analysis",
    pipeline: "daily",
    run_id: "previous-run",
    card: { schema: "2.0", header: {}, body: { elements: [] } },
  }));
  insertInbound(fixture.db, { message_id: "daily-card-reset" });
  fixture.db.close();

  const result = runNodeCli(fixture.home, ["scripts/pipeline/run-all.js", "--mechanical", "2026-08-27"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(fixture.data, "feishu-card.json")), false);
  cleanupFixture(fixture);
});

test("daily repairs a committed run when its briefing commit flag was not finalized", () => {
  const fixture = createCliFixture();
  const briefingPath = join(fixture.data, "agent-briefing.json");
  fixture.db.prepare(`INSERT INTO pipeline_runs
    (run_id, pipeline, start_index, end_index, input_count, status, briefing_path, created_at)
    VALUES (?, 'daily', 0, 2, 0, 'ready', ?, ?)`)
    .run("ready-run", briefingPath, "2026-08-27T08:00:00+08:00");
  fixture.db.prepare(`UPDATE pipeline_cursors
    SET committed_index = 2, last_run_id = 'ready-run', last_success_at = ?, updated_at = ?
    WHERE pipeline = 'daily'`)
    .run("2026-08-27T08:00:01+08:00", "2026-08-27T08:00:01+08:00");
  fixture.db.close();
  writeFileSync(briefingPath, JSON.stringify({
    schema_version: 2,
    pipeline: "daily",
    source: "local-db",
    run_id: "ready-run",
    cursor: { start_exclusive: 0, end_inclusive: 2, committed: false },
    emails: [],
    dates: [],
    threads: [],
  }));

  const result = runNodeCli(fixture.home, ["scripts/pipeline/run-all.js", "--mechanical", "2026-08-27"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readJson(briefingPath).cursor.committed, true);
  assert.equal(readJson(briefingPath).run_id, "ready-run");
  assert.equal(queryCursor(fixture.home, "daily").last_run_id, "ready-run");
  assert.equal(readJson(join(fixture.data, "obsidian-output", ".briefing-snapshot.json")).run_id, "ready-run");
  cleanupFixture(fixture);
});

test("daily rebuilds a malformed committed briefing and snapshot from its local window", () => {
  const fixture = createCliFixture();
  const emailId = insertInbound(fixture.db, { message_id: "daily-rebuild", subject: "rebuild me" });
  const briefingPath = join(fixture.data, "agent-briefing.json");
  fixture.db.prepare(`INSERT INTO pipeline_runs
    (run_id, pipeline, start_index, end_index, input_count, status, briefing_path, created_at)
    VALUES (?, 'daily', 0, ?, 1, 'ready', ?, ?)`)
    .run("daily-malformed-run", emailId, briefingPath, "2026-08-27T08:00:00+08:00");
  fixture.db.prepare(`UPDATE pipeline_cursors
    SET committed_index = ?, last_run_id = 'daily-malformed-run', last_success_at = ?, updated_at = ?
    WHERE pipeline = 'daily'`)
    .run(emailId, "2026-08-27T08:00:01+08:00", "2026-08-27T08:00:01+08:00");
  fixture.db.close();
  writeFileSync(briefingPath, JSON.stringify({ new_count: 0, emails: [] }));

  const result = runNodeCli(fixture.home, ["scripts/pipeline/run-all.js", "--mechanical", "2026-08-27"]);
  assert.equal(result.status, 0, result.stderr);
  const output = readJson(briefingPath);
  assert.equal(output.schema_version, 2);
  assert.equal(output.pipeline, "daily");
  assert.equal(output.source, "local-db");
  assert.equal(output.run_id, "daily-malformed-run");
  assert.deepEqual(output.cursor, { start_exclusive: 0, end_inclusive: emailId, committed: true });
  assert.deepEqual(output.emails.map((mail) => mail.message_id), ["daily-rebuild"]);
  assert.equal(readJson(join(fixture.data, "obsidian-output", ".briefing-snapshot.json")).run_id, "daily-malformed-run");
  cleanupFixture(fixture);
});

test("daily default does not append --fetch and consumes only its own cursor window", () => {
  const source = readFileSync(resolve(projectRoot, "src/adapters/cli/commands/pipeline.js"), "utf8");
  assert.match(source, /case ["']daily["']/);
  assert.doesNotMatch(source, /const fetchFlag = args\.includes\("--no-fetch"\) \? \[\] : \["--fetch"\]/);

  const fixture = createCliFixture();
  resetCursorToCurrentMax(fixture.db);
  insertInbound(fixture.db, { message_id: "daily-1", subject: "new daily" });
  fixture.db.close();
  const result = runNodeCli(fixture.home, ["scripts/pipeline/run-all.js", "--mechanical", "2026-08-27"]);
  assert.equal(result.status, 0, result.stderr);
  const output = readJson(join(fixture.data, "agent-briefing.json"));
  assert.equal(output.pipeline, "daily");
  assert.deepEqual(output.emails.map((mail) => mail.message_id), ["daily-1"]);
  assert.equal(output.source, "local-db");
  assert.equal(output.cursor.committed, true);
  cleanupFixture(fixture);
});

test("daily and patrol cursors do not consume each other", () => {
  const db = createTestDb();
  insertEmail(db, { message_id: "mail-1", subject: "one" });
  const patrolRun = beginPipelineRun(db, "patrol", { runId: "p-1" });
  commitPipelineRun(db, patrolRun, { briefingPath: "memory://p-1" });
  assert.equal(readPipelineCursor(db, "patrol").committed_index, 1);
  assert.equal(readPipelineCursor(db, "daily").committed_index, 0);
  assert.equal(loadPipelineWindow(db, {
    startIndex: readPipelineCursor(db, "daily").committed_index,
    endIndex: 1,
  }).length, 1);
  db.close();
});
