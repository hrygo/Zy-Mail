import assert from "node:assert/strict";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { actionItems } from "../src/services/mail-report.js";
import { ACTION_ITEM_SORT } from "../src/services/action-item-order.js";
import { CursorError, decodeRowCursor } from "../src/services/mail-search-cursor.js";

/**
 * `query actions` used to answer "how many pending actions do I have" with the
 * length of one page: 256 done items arrived as `count: 30` and nothing said
 * the other 226 existed. It also sorted `deadline ASC`, which in SQLite puts
 * NULL first — so the item with no deadline led every list while the item due
 * in three days sat below it.
 *
 * These tests pin the contract the fix promises: a total that is not the page,
 * a cursor that enumerates the whole set exactly once, and one ordering shared
 * with `todo`.
 */
function seed(t) {
  const db = createDatabase(":memory:");
  initSchema(db);
  t.after(() => db.close());
  db.prepare("INSERT INTO emails (id, message_id, subject, from_name, from_addr, date, direction, thread_id) VALUES (1, '<m1@example.invalid>', 'Plan', 'Alice', 'alice@example.invalid', '2026-11-01T09:00:00+08:00', 'inbound', '<t1@example.invalid>')").run();
  db.prepare("INSERT INTO classifications (email_id, level, intent) VALUES (1, 'P0', 'decision')").run();
  const insert = db.prepare("INSERT INTO action_items (id, email_id, description, status, deadline, priority) VALUES (?, 1, ?, 'pending', ?, ?)");
  // 40 dated rows plus 5 without a deadline, so the page boundary and the
  // nulls-last rule are both exercised by real data rather than one row.
  for (let index = 1; index <= 40; index += 1) {
    insert.run(100 + index, `due ${index}`, `2026-12-${String((index % 28) + 1).padStart(2, "0")}`, index % 4 === 0 ? "high" : "normal");
  }
  for (let index = 1; index <= 5; index += 1) {
    insert.run(200 + index, `nodue ${index}`, null, "high");
  }
  return db;
}

test("the total is the whole set, not the page length", (t) => {
  const db = seed(t);
  const page = actionItems({ db, status: "pending", limit: 10 });
  assert.equal(page.items.length, 10);
  assert.equal(page.count, 10, "count keeps its old meaning: rows in this page");
  assert.equal(page.total, 45, "total answers how many exist");
  assert.equal(page.has_more, true);
  assert.equal(page.sort, ACTION_ITEM_SORT);
});

test("the cursor enumerates every row exactly once", (t) => {
  const db = seed(t);
  const seen = [];
  let cursor = null;
  let pages = 0;
  do {
    const page = actionItems({ db, status: "pending", limit: 10, cursor });
    seen.push(...page.items.map((row) => row.action_id));
    assert.equal(page.total, 45);
    cursor = page.has_more ? page.next_cursor : null;
    pages += 1;
    assert.ok(pages < 10, "pagination must terminate");
  } while (cursor);
  assert.equal(seen.length, 45);
  assert.equal(new Set(seen).size, 45, "no row may be served twice");
  assert.equal(pages, 5);
});

test("rows without a deadline sort last, and priority breaks a tie", (t) => {
  const db = seed(t);
  const rows = actionItems({ db, status: "pending", limit: 100 }).items;
  const dated = rows.filter((row) => row.deadline);
  const undated = rows.filter((row) => !row.deadline);
  assert.equal(undated.length, 5);
  // Every dated row precedes every undated row.
  assert.deepEqual(rows.slice(-5).map((row) => row.deadline), [null, null, null, null, null]);
  const deadlines = dated.map((row) => row.deadline);
  assert.deepEqual(deadlines, [...deadlines].sort(), "deadlines ascend");
  // Within one deadline the high-priority item comes first.
  const sameDay = dated.filter((row) => row.deadline === dated[0].deadline);
  if (sameDay.length > 1) {
    const priorities = sameDay.map((row) => row.priority);
    assert.deepEqual(priorities, [...priorities].sort((a, b) => (a === b ? 0 : a === "high" ? -1 : 1)));
  }
});

test("the row carries the fields a triage list needs", (t) => {
  const db = seed(t);
  const [row] = actionItems({ db, status: "pending", limit: 1 }).items;
  for (const field of ["action_id", "email_id", "subject", "from_addr", "from_name", "level", "deadline", "priority", "status"]) {
    assert.ok(Object.hasOwn(row, field), `missing ${field}`);
  }
  assert.equal(row.level, "P0");
  assert.equal(row.from_name, "Alice");
});

test("a cursor from a different filter set is refused", (t) => {
  const db = seed(t);
  const first = actionItems({ db, status: "pending", limit: 5 });
  assert.throws(
    () => actionItems({ db, status: "done", limit: 5, cursor: first.next_cursor }),
    (error) => error instanceof CursorError && error.code === "CURSOR_FILTER_MISMATCH",
  );
  assert.throws(
    () => actionItems({ db, status: "pending", limit: 5, repliedOnly: true, cursor: first.next_cursor }),
    (error) => error instanceof CursorError && error.code === "CURSOR_FILTER_MISMATCH",
  );
});

test("a cursor whose row was deleted is stale, not silently skipped", (t) => {
  const db = seed(t);
  const first = actionItems({ db, status: "pending", limit: 5 });
  const anchor = first.items[first.items.length - 1].action_id;
  db.prepare("DELETE FROM action_items WHERE id = ?").run(anchor);
  assert.throws(
    () => actionItems({ db, status: "pending", limit: 5, cursor: first.next_cursor }),
    (error) => error instanceof CursorError && error.code === "CURSOR_STALE",
  );
});

test("the cursor payload carries no readable filter text", (t) => {
  const db = seed(t);
  const page = actionItems({ db, status: "pending", limit: 5 });
  const payload = JSON.parse(Buffer.from(page.next_cursor, "base64url").toString("utf8"));
  assert.deepEqual(Object.keys(payload).sort(), ["a", "f", "i", "v"]);
  assert.equal(typeof payload.f, "string");
  assert.equal(payload.i, page.items[page.items.length - 1].action_id);
  assert.equal(decodeRowCursor(page.next_cursor, { fingerprint: payload.f }).id, payload.i);
});
