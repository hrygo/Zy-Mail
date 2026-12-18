import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";

let dir;
let db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "zymail-query-actions-"));
  mkdirSync(join(dir, "data"), { recursive: true });
  db = createDatabase(join(dir, "data", "mail.db"));
  initSchema(db);
  db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, date, direction, thread_id) VALUES (1, '<in1@example.invalid>', 'Need a decision', 'Alice', 'alice@example.invalid', '2026-08-09T10:00:00+08:00', 'inbound', '<thread-1@example.invalid>')").run();
  db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, date, direction, thread_id) VALUES (2, '<out1@example.invalid>', 'Re: Need a decision', 'Me', 'me@example.invalid', '2026-08-09T11:00:00+08:00', 'outbound', '<thread-1@example.invalid>')").run();
  db.prepare("INSERT INTO email_triage (email_id, state, version) VALUES (1, 'handled', 1)").run();
  db.prepare("INSERT INTO action_items (id, email_id, description, status) VALUES (11, 1, 'Answered but open', 'pending')").run();
  db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, date, direction, thread_id) VALUES (3, '<in3@example.invalid>', 'Handled quietly', 'Bob', 'bob@example.invalid', '2026-08-09T10:00:00+08:00', 'inbound', '<thread-3@example.invalid>')").run();
  db.prepare("INSERT INTO email_triage (email_id, state, version) VALUES (3, 'handled', 1)").run();
  db.prepare("INSERT INTO action_items (id, email_id, description, status) VALUES (12, 3, 'Handled without reply', 'pending')").run();
  db.close();
  db = null;
});

afterEach(() => {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

function runActions(...args) {
  const stdout = execFileSync(process.execPath, [
    resolve("scripts/pipeline/query-emails.js"),
    "actions",
    ...args,
  ], {
    cwd: resolve("."),
    env: { ...process.env, ZYMAIL_HOME: dir },
    encoding: "utf8",
  });
  return JSON.parse(stdout);
}

describe("query actions replied-only filter", () => {
  it("returns only answered handled sources with --replied-only", () => {
    const result = runActions("--replied-only");
    assert.deepEqual(result.items.map((item) => item.action_id), [11]);
  });

  it("keeps the full pending set without the flag", () => {
    const result = runActions();
    assert.deepEqual(result.items.map((item) => item.action_id).sort((a, b) => a - b), [11, 12]);
  });
});

describe("query actions status and priority", () => {
  beforeEach(() => {
    const fixture = createDatabase(join(dir, "data", "mail.db"));
    try {
      fixture.prepare("UPDATE action_items SET priority = 'high' WHERE id = 11").run();
      fixture.prepare("INSERT INTO classifications (email_id, level, intent) VALUES (3, 'P0', 'decision')").run();
      fixture.prepare(`INSERT INTO action_items (id, email_id, description, status, priority) VALUES
        (13, 3, 'Completed', 'done', 'normal'),
        (14, 3, 'Skipped', 'skipped', 'high')`).run();
    } finally {
      fixture.close();
    }
  });

  it("includes all four rows under all and keeps the default pending filter", () => {
    assert.equal(runActions("--status", "all").total, 4);
    assert.deepEqual(runActions().items.map((item) => item.action_id), [11, 12]);
  });

  it("applies priority and status to the total and every page", () => {
    const first = runActions("--status", "all", "--priority", "high", "--limit", "1");
    assert.deepEqual(first.items.map((item) => item.action_id), [11]);
    assert.equal(first.total, 2);
    assert.equal(first.has_more, true);

    const next = runActions("--status", "all", "--priority", "high", "--cursor", first.next_cursor);
    assert.deepEqual(next.items.map((item) => item.action_id), [14]);
    assert.equal(next.total, 2);
    assert.equal(next.has_more, false);
    assert.throws(
      () => runActions("--status", "all", "--priority", "normal", "--cursor", first.next_cursor),
      (error) => JSON.parse(error.stdout).error === "CURSOR_FILTER_MISMATCH",
    );
    const classified = runActions("--status", "all", "--priority", "high", "--level", "P0");
    assert.deepEqual(classified.items.map((item) => item.action_id), [14]);
    assert.equal(classified.total, 1);
    assert.equal(runActions("--status", "done", "--priority", "high").total, 0);
    assert.deepEqual(runActions("--status", "done", "--priority", "normal").items.map((item) => item.action_id), [13]);
  });
});
