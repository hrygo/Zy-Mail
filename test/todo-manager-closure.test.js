import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";

let dir;

function seed() {
  const db = createDatabase(join(dir, "data", "mail.db"));
  initSchema(db);
  db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, date, direction, thread_id) VALUES (1, '<in1@example.invalid>', 'Need a decision', 'Alice', 'alice@example.invalid', '2026-08-09T10:00:00+08:00', 'inbound', '<thread-1@example.invalid>')").run();
  db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, date, direction, thread_id) VALUES (2, '<out1@example.invalid>', 'Re: Need a decision', 'Me', 'me@example.invalid', '2026-08-09T11:00:00+08:00', 'outbound', '<thread-1@example.invalid>')").run();
  db.prepare("INSERT INTO email_triage (email_id, state, version) VALUES (1, 'handled', 1)").run();
  db.prepare("INSERT INTO action_items (id, email_id, description, status) VALUES (11, 1, 'Answered but open', 'pending')").run();
  db.prepare("INSERT INTO action_items (id, email_id, description, status) VALUES (12, 1, 'Second leftover', 'pending')").run();
  db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, date, direction, thread_id) VALUES (3, '<in3@example.invalid>', 'Handled quietly', 'Bob', 'bob@example.invalid', '2026-08-09T10:00:00+08:00', 'inbound', '<thread-3@example.invalid>')").run();
  db.prepare("INSERT INTO email_triage (email_id, state, version) VALUES (3, 'handled', 1)").run();
  db.prepare("INSERT INTO action_items (id, email_id, description, status) VALUES (13, 3, 'Handled without reply', 'pending')").run();
  db.close();
}

function reopen() {
  return createDatabase(join(dir, "data", "mail.db"));
}

function runTodo(...args) {
  try {
    const stdout = execFileSync(process.execPath, [
      resolve("scripts/pipeline/todo-manager.js"),
      ...args,
    ], {
      cwd: resolve("."),
      env: { ...process.env, ZYMAIL_HOME: dir, NO_COLOR: "1" },
      encoding: "utf8",
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    return { status: error.status ?? 1, stdout: String(error.stdout || ""), stderr: String(error.stderr || "") };
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "zymail-todo-closure-"));
  mkdirSync(join(dir, "data"), { recursive: true });
  seed();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("todo unclosed review", () => {
  it("lists only answered handled sources with --replied-only", () => {
    const result = runTodo("unclosed", "--replied-only");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Answered but open/);
    assert.match(result.stdout, /Second leftover/);
    assert.doesNotMatch(result.stdout, /Handled without reply/);
  });

  it("lists every handled source with leftovers without the flag", () => {
    const result = runTodo("unclosed");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Answered but open/);
    assert.match(result.stdout, /Handled without reply/);
  });
});

describe("todo close-replied explicit closure", () => {
  it("closes every pending action of one answered source as done", () => {
    const result = runTodo("close-replied", "1", "--done");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Closed 2 pending action\(s\) of email 1 as done/);
    const db = reopen();
    try {
      assert.deepEqual(
        db.prepare("SELECT status FROM action_items WHERE id IN (11, 12) ORDER BY id").all().map((row) => row.status),
        ["done", "done"],
      );
      assert.equal(db.prepare("SELECT status FROM action_items WHERE id = 13").get().status, "pending");
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM action_item_events WHERE action_item_id IN (11, 12) AND event_type = 'complete'").get().count, 2);
    } finally {
      db.close();
    }
  });

  it("closes every pending action of one answered source as skipped", () => {
    const result = runTodo("close-replied", "1", "--skip");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Closed 2 pending action\(s\) of email 1 as skipped/);
    const db = reopen();
    try {
      assert.deepEqual(
        db.prepare("SELECT status FROM action_items WHERE id IN (11, 12) ORDER BY id").all().map((row) => row.status),
        ["skipped", "skipped"],
      );
    } finally {
      db.close();
    }
  });

  it("refuses a handled source that was never replied", () => {
    const result = runTodo("close-replied", "3", "--done");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /not an answered handled source/);
    const db = reopen();
    try {
      assert.equal(db.prepare("SELECT status FROM action_items WHERE id = 13").get().status, "pending");
    } finally {
      db.close();
    }
  });

  it("requires exactly one terminal state", () => {
    const missing = runTodo("close-replied", "1");
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /exactly one of --done or --skip/);
    const both = runTodo("close-replied", "1", "--done", "--skip");
    assert.notEqual(both.status, 0);
    assert.match(both.stderr, /exactly one of --done or --skip/);
    const db = reopen();
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS count FROM action_items WHERE email_id = 1 AND status = 'pending'").get().count, 2);
    } finally {
      db.close();
    }
  });
});

describe("todo done and close-replied --outcome persistence", () => {
  it("persists --outcome in plain CLI todo done and records it in audit events", () => {
    const result = runTodo("done", "11", "--outcome", "已电话确认排期");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /已电话确认排期/);
    const db = reopen();
    try {
      const row = db.prepare("SELECT status, outcome FROM action_items WHERE id = 11").get();
      assert.equal(row.status, "done");
      assert.equal(row.outcome, "已电话确认排期");
      const evt = db.prepare("SELECT after_json FROM action_item_events WHERE action_item_id = 11 AND event_type = 'complete' ORDER BY id DESC LIMIT 1").get();
      assert.equal(JSON.parse(evt.after_json).outcome, "已电话确认排期");
    } finally {
      db.close();
    }
  });

  it("persists --outcome in plain CLI todo close-replied --done", () => {
    const result = runTodo("close-replied", "1", "--done", "--outcome", "已邮件答复并同步结论");
    assert.equal(result.status, 0, result.stderr);
    const db = reopen();
    try {
      const rows = db.prepare("SELECT id, status, outcome FROM action_items WHERE id IN (11, 12) ORDER BY id").all();
      assert.deepEqual(rows.map((r) => [r.status, r.outcome]), [
        ["done", "已邮件答复并同步结论"],
        ["done", "已邮件答复并同步结论"],
      ]);
      const evts = db.prepare("SELECT after_json FROM action_item_events WHERE action_item_id IN (11, 12) AND event_type = 'complete'").all();
      assert.equal(evts.length, 2);
      for (const evt of evts) assert.equal(JSON.parse(evt.after_json).outcome, "已邮件答复并同步结论");
    } finally {
      db.close();
    }
  });

  it("rejects --outcome when combined with --skip in both plain CLI and --agent-json", () => {
    const plain = runTodo("close-replied", "1", "--skip", "--outcome", "不应被静默丢弃");
    assert.notEqual(plain.status, 0);
    assert.match(plain.stderr, /--outcome can only be used with --done/);

    const agent = runTodo("close-replied", "1", "--skip", "--outcome", "不应被静默丢弃", "--agent-json");
    assert.notEqual(agent.status, 0);
    const payload = JSON.parse(agent.stdout);
    assert.equal(payload.status, "failed");
    assert.equal(payload.code, "INVALID_ARGUMENT");
  });
});
