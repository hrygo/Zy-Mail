import assert from "node:assert/strict";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { buildWhere, searchMail } from "../src/services/agent-mail-query.js";
import { CursorError } from "../src/services/mail-search-cursor.js";

/**
 * Read state and attachment are the two predicates an Agent needs to answer
 * "what unread mail carries an attachment" without walking the mailbox by
 * hand. They are also the two that can silently disagree with paging, so each
 * of them is asserted both as a filter and as part of the cursor identity.
 */
function seedDb() {
  const db = createDatabase(":memory:");
  initSchema(db);
  const insert = db.prepare(
    `INSERT INTO emails(message_id, subject, from_addr, date, text_body, direction, is_read, has_attachment)
     VALUES (?,?,?,?,?,?,?,?)`,
  );
  // id 1: unread + attachment, id 2: read + attachment,
  // id 3: unread without attachment, id 4: outbound unread + attachment.
  insert.run("m1@example.invalid", "Unread attachment", "a@example.invalid", "2026-11-10T09:00:00+08:00", "body 1", "inbound", 0, 1);
  insert.run("m2@example.invalid", "Read attachment", "b@example.invalid", "2026-11-09T09:00:00+08:00", "body 2", "inbound", 1, 1);
  insert.run("m3@example.invalid", "Unread text", "c@example.invalid", "2026-11-08T09:00:00+08:00", "body 3", "inbound", 0, 0);
  insert.run("m4@example.invalid", "Sent unread attachment", "me@example.invalid", "2026-11-07T09:00:00+08:00", "body 4", "outbound", 0, 1);
  return db;
}

const ids = (page) => page.results.map((row) => row.id);

test("read state and attachment compose as independent predicates", () => {
  const db = seedDb();
  try {
    assert.deepEqual(ids(searchMail(db, { direction: "inbound", readStatus: "unread", hasAttachment: true })), [1]);
    assert.deepEqual(ids(searchMail(db, { direction: "inbound", readStatus: "read", hasAttachment: true })), [2]);
    assert.deepEqual(ids(searchMail(db, { direction: "inbound", hasAttachment: true })), [1, 2]);
    assert.deepEqual(ids(searchMail(db, { direction: "inbound", readStatus: "unread" })), [1, 3]);
  } finally {
    db.close();
  }
});

test("readStatus 'all' filters nothing, exactly like omitting it", () => {
  const db = seedDb();
  try {
    assert.deepEqual(
      ids(searchMail(db, { readStatus: "all" })),
      ids(searchMail(db, {})),
    );
  } finally {
    db.close();
  }
});

test("search rows carry the read state they were filtered on", () => {
  const db = seedDb();
  try {
    const [row] = searchMail(db, { readStatus: "unread", hasAttachment: true }).results;
    assert.equal(row.is_read, 0);
    assert.equal(row.has_attachment, 1);
  } finally {
    db.close();
  }
});

test("the SQL predicates are the same ones buildWhere publishes", () => {
  const db = seedDb();
  try {
    const { where, params } = buildWhere(db, { readStatus: "unread", hasAttachment: true });
    assert.match(where, /COALESCE\(e\.is_read, 0\) = 0/);
    assert.match(where, /e\.has_attachment = 1/);
    assert.deepEqual(params, []);
    const { where: allWhere } = buildWhere(db, { readStatus: "all" });
    assert.equal(allWhere, "");
  } finally {
    db.close();
  }
});

test("changing the read-state filter between pages is refused", () => {
  const db = seedDb();
  try {
    const first = searchMail(db, { readStatus: "unread", limit: 1, paginate: true });
    assert.ok(first.next_cursor);
    assert.throws(
      () => searchMail(db, { readStatus: "read", limit: 1, paginate: true, cursor: first.next_cursor }),
      (error) => error instanceof CursorError && error.code === "CURSOR_FILTER_MISMATCH",
    );
  } finally {
    db.close();
  }
});

test("changing the attachment filter between pages is refused", () => {
  const db = seedDb();
  try {
    const first = searchMail(db, { hasAttachment: true, limit: 1, paginate: true });
    assert.ok(first.next_cursor);
    assert.throws(
      () => searchMail(db, { hasAttachment: false, limit: 1, paginate: true, cursor: first.next_cursor }),
      (error) => error instanceof CursorError && error.code === "CURSOR_FILTER_MISMATCH",
    );
  } finally {
    db.close();
  }
});
