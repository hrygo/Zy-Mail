import assert from "node:assert/strict";
import test from "node:test";
import { createTestDb, insertEmail } from "./helpers/pipeline-fixtures.js";
import {
  beginPipelineRun,
  commitPipelineRun,
  failPipelineRun,
  loadPipelineWindow,
  readPipelineCursor,
  recoverStalePipelineRuns,
} from "../src/services/pipeline-cursor.js";
import { createDatabase } from "../src/db/driver.js";
import { migrationDefinitions } from "../src/db/migrations/definitions.js";
import { runMigrationsUnlocked } from "../src/db/migrations/runner.js";

test("a fresh install seeds both cursors, and a missing one is refused rather than invented", () => {
  const db = createTestDb();
  // Epoch 2's baseline seeds 0 rather than the mailbox's current max id; the
  // window's end index is clamped to `MAX(emails.id)` inside `beginPipelineRun`,
  // so a new install still sees every message it already had.
  assert.equal(readPipelineCursor(db, "patrol").committed_index, 0);
  assert.equal(readPipelineCursor(db, "daily").committed_index, 0);
  insertEmail(db, { message_id: "baseline", subject: "already local" });
  // A row that is genuinely gone is an error, not an opportunity to re-seed
  // from whatever the mailbox happens to contain.
  db.prepare("DELETE FROM pipeline_cursors").run();
  assert.throws(() => readPipelineCursor(db, "patrol"), /Pipeline cursor is not initialized/);
  db.close();
});

test("cursor seed does not overwrite an existing progress row", () => {
  // The seed lives in migration `003-local-pipeline-state`, which the runtime
  // no longer applies to a fresh database. A scratch database still runs the
  // chain, which is what this asserts.
  const db = createDatabase(":memory:");
  const definitions = migrationDefinitions().slice(0, 3);
  runMigrationsUnlocked(db, { appVersion: "test", definitions });
  db.prepare("UPDATE pipeline_cursors SET committed_index = 7 WHERE pipeline = 'patrol'").run();
  insertEmail(db, { message_id: "new-mail", subject: "new" });
  const rerun = runMigrationsUnlocked(db, { appVersion: "test", definitions });
  assert.deepEqual(rerun.applied_ids, []);
  assert.equal(readPipelineCursor(db, "patrol").committed_index, 7);
  db.close();
});

test("window ignores read, archived, source and outbound flags", () => {
  const db = createTestDb();
  insertEmail(db, { message_id: "a", subject: "A", direction: "inbound" });
  insertEmail(db, {
    message_id: "b",
    subject: "B",
    direction: "inbound",
    is_read: 1,
    archived_at: "2026-08-27T09:00:00+08:00",
    source: "patrol",
  });
  insertEmail(db, { message_id: "c", subject: "C", direction: "outbound", source: "sent" });
  const rows = loadPipelineWindow(db, { startIndex: 0, endIndex: 3 });
  assert.deepEqual(rows.map((row) => row.message_id), ["a", "b"]);
  db.close();
});

test("patrol and daily cursors are independent", () => {
  const db = createTestDb();
  insertEmail(db, { message_id: "mail-1" });
  const patrol = beginPipelineRun(db, "patrol", { runId: "patrol-run", now: "2026-08-27T09:00:00+08:00" });
  commitPipelineRun(db, patrol, { briefingPath: "memory://patrol-run", now: "2026-08-27T09:00:01+08:00" });
  assert.equal(readPipelineCursor(db, "patrol").committed_index, 1);
  assert.equal(readPipelineCursor(db, "daily").committed_index, 0);
  db.close();
});

test("commit conflict leaves cursor unchanged and failure is retryable", () => {
  const db = createTestDb();
  const run = beginPipelineRun(db, "patrol", { runId: "run-a", now: "2026-08-27T09:00:00+08:00" });
  db.prepare("UPDATE pipeline_cursors SET committed_index = committed_index + 1 WHERE pipeline = 'patrol'").run();
  assert.throws(
    () => commitPipelineRun(db, run, { briefingPath: "/tmp/briefing.json" }),
    /cursor conflict/,
  );
  assert.equal(readPipelineCursor(db, "patrol").last_run_id, null);
  failPipelineRun(db, run.runId, "conflict", { now: "2026-08-27T09:01:00+08:00" });
  assert.equal(db.prepare("SELECT status FROM pipeline_runs WHERE run_id = ?").get(run.runId).status, "failed");
  db.close();
});

test("stale staging runs are failed without advancing their pipeline cursor", () => {
  const db = createTestDb();
  const run = beginPipelineRun(db, "daily", { runId: "stale-run", now: "2026-08-27T08:00:00+08:00" });
  assert.equal(recoverStalePipelineRuns(db, {
    olderThanMs: 60_000,
    now: "2026-08-27T09:00:00+08:00",
  }), 1);
  assert.equal(db.prepare("SELECT status FROM pipeline_runs WHERE run_id = ?").get(run.runId).status, "failed");
  assert.equal(readPipelineCursor(db, "daily").committed_index, run.startIndex);
  db.close();
});
