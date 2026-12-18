import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";

// `paths` is resolved once, at import time, so the home has to exist before the
// schema module is loaded — otherwise `initSchema` would run its migrations
// against the operator's real mailbox.
const home = mkdtempSync(join(tmpdir(), "zymail-action-contract-home-"));
process.env.ZYMAIL_HOME = home;
const { createDatabase } = await import("../src/db/driver.js");
const { initSchema } = await import("../src/db/index.js");
after(() => rmSync(home, { recursive: true, force: true }));

/**
 * The CLI surface of the action-item list contract: `query actions` must say
 * how many rows exist and let a caller walk all of them, `todo` must describe
 * the same rows with the same names, and `query thread` must say which way each
 * message went.
 */
let dir;

beforeEach(() => {
  dir = home;
  mkdirSync(join(dir, "data"), { recursive: true });
  const db = createDatabase(join(dir, "data", "mail.db"));
  initSchema(db);
  db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, date, direction, thread_id) VALUES (1, '<m1@example.invalid>', 'Quarterly plan', 'Alice', 'alice@example.invalid', '2026-11-01T09:00:00+08:00', 'inbound', '<t1@example.invalid>')").run();
  db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, date, direction, thread_id) VALUES (2, '<m2@example.invalid>', 'Re: Quarterly plan', 'Me', 'me@example.invalid', '2026-11-01T10:00:00+08:00', 'outbound', '<t1@example.invalid>')").run();
  db.prepare("INSERT INTO classifications (email_id, level, intent) VALUES (1, 'P1', 'decision')").run();
  const insert = db.prepare("INSERT INTO action_items (id, email_id, description, status, deadline, priority) VALUES (?, 1, ?, ?, ?, ?)");
  for (let index = 1; index <= 12; index += 1) {
    insert.run(100 + index, `due ${index}`, "done", `2026-12-${String(index + 1).padStart(2, "0")}`, "normal");
  }
  insert.run(300, "pending with deadline", "pending", "2026-11-20", "normal");
  insert.run(301, "pending without deadline", "pending", null, "high");
  db.close();
});

afterEach(() => {
  rmSync(join(dir, "data", "mail.db"), { force: true });
  rmSync(join(dir, "data", "mail.db-wal"), { force: true });
  rmSync(join(dir, "data", "mail.db-shm"), { force: true });
});

function run(script, args) {
  const stdout = execFileSync(process.execPath, [resolve(script), ...args], {
    cwd: resolve("."),
    env: { ...process.env, ZYMAIL_HOME: dir },
    encoding: "utf8",
  });
  return JSON.parse(stdout);
}

function runExpectFailure(script, args) {
  try {
    execFileSync(process.execPath, [resolve(script), ...args], {
      cwd: resolve("."),
      env: { ...process.env, ZYMAIL_HOME: dir },
      encoding: "utf8",
      stdio: "pipe",
    });
  } catch (error) {
    return JSON.parse(String(error.stdout || "{}"));
  }
  throw new Error("expected the command to fail");
}

const QUERY = "scripts/pipeline/query-emails.js";
const TODO = "scripts/pipeline/todo-manager.js";

describe("query actions pagination", () => {
  it("reports the total, not just the page", () => {
    const page = run(QUERY, ["actions", "--status", "done", "--limit", "5"]);
    assert.equal(page.items.length, 5);
    assert.equal(page.total, 12);
    assert.equal(page.has_more, true);
    assert.equal(page.sort, "deadline:asc,nulls-last;priority:high-first;action_id:asc");
  });

  it("walks every row exactly once with --cursor", () => {
    const seen = [];
    let cursor = null;
    let pages = 0;
    do {
      const args = ["actions", "--status", "done", "--limit", "5"];
      if (cursor) args.push("--cursor", cursor);
      const page = run(QUERY, args);
      seen.push(...page.items.map((row) => row.action_id));
      cursor = page.has_more ? page.next_cursor : null;
      pages += 1;
      assert.ok(pages <= 3, "12 rows at 5 per page is three pages");
    } while (cursor);
    assert.equal(seen.length, 12);
    assert.equal(new Set(seen).size, 12);
  });

  it("refuses a cursor issued for another filter set", () => {
    const first = run(QUERY, ["actions", "--status", "done", "--limit", "5"]);
    const failure = runExpectFailure(QUERY, ["actions", "--status", "pending", "--cursor", first.next_cursor]);
    assert.equal(failure.error, "CURSOR_FILTER_MISMATCH");
    assert.equal(failure.retryable, false);
  });

  it("sorts a deadline-less item after a dated one", () => {
    const page = run(QUERY, ["actions", "--limit", "10"]);
    assert.deepEqual(page.items.map((row) => row.action_id), [300, 301]);
  });
});

describe("todo rows match query actions", () => {
  it("exposes from_addr, from_name and level with the same names", () => {
    const todo = run(TODO, ["list", "--agent-json"]).data;
    const actions = run(QUERY, ["actions", "--limit", "10"]);
    const byId = new Map(actions.items.map((row) => [row.action_id, row]));
    assert.ok(todo.items.length > 0);
    for (const item of todo.items) {
      const twin = byId.get(item.action_id);
      assert.ok(twin, `todo item ${item.action_id} is missing from query actions`);
      for (const field of ["email_id", "subject", "from_addr", "from_name", "level", "deadline", "priority", "status"]) {
        assert.deepEqual(item[field], twin[field], `${field} differs for action ${item.action_id}`);
      }
    }
    assert.equal(todo.sort, actions.sort);
  });

  it("orders unclosed items the same way as query actions", () => {
    const unclosed = run(TODO, ["unclosed", "--agent-json"]).data;
    assert.ok(Object.hasOwn(unclosed, "sort"));
    const deadlines = unclosed.items.map((item) => item.deadline);
    assert.deepEqual(deadlines, [...deadlines].sort((a, b) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a.localeCompare(b))));
  });
});

describe("query thread direction", () => {
  it("carries direction per message and has_outbound once", () => {
    const thread = run(QUERY, ["thread", "1"]);
    assert.equal(thread.has_outbound, true);
    assert.deepEqual(thread.emails.map((mail) => [mail.id, mail.direction]), [[1, "inbound"], [2, "outbound"]]);
  });
});
