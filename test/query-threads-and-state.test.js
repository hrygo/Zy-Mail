import assert from "node:assert/strict";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { searchFilterIdentity, searchMail, searchThreads } from "../src/services/agent-mail-query.js";
import { CursorError } from "../src/services/mail-search-cursor.js";
import { senderSummary } from "../src/services/mail-report.js";

/**
 * Triage state, reply state and thread aggregation are the three things an
 * Agent needs in order to answer "what is still waiting for me" without
 * walking every mail. The triage state under test is the *effective* one:
 * an expired snooze is open again, and a mail nobody touched has no state at
 * all — a distinction the old column read could not make.
 */
function seedDb() {
  const db = createDatabase(":memory:");
  initSchema(db);
  const insertMail = db.prepare(
    `INSERT INTO emails(message_id, subject, from_addr, date, text_body, direction, is_read, has_attachment, thread_id)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  );
  // T1: asked, then answered — 2 messages, nothing awaiting.
  insertMail.run("m1@example.invalid", "T1 question", "a@example.invalid", "2026-11-10T09:00:00+08:00", "q", "inbound", 0, 1, "T1");
  insertMail.run("m2@example.invalid", "Re: T1 question", "me@example.invalid", "2026-11-10T10:00:00+08:00", "a", "outbound", 1, 0, "T1");
  // T2: two inbound messages, still awaiting a reply, one attachment, one
  // pending action, and a snooze that has already expired (so: open again).
  insertMail.run("m3@example.invalid", "T2 first", "b@example.invalid", "2026-11-09T09:00:00+08:00", "b1", "inbound", 0, 1, "T2");
  insertMail.run("m4@example.invalid", "T2 second", "b@example.invalid", "2026-11-09T10:00:00+08:00", "b2", "inbound", 1, 0, "T2");
  // A singleton with no thread id: it must never appear in a thread list, and
  // its reply state is unknowable rather than "unreplied for a reason".
  insertMail.run("m5@example.invalid", "No thread", "c@example.invalid", "2026-11-08T09:00:00+08:00", "c", "inbound", 0, 0, null);

  const triage = db.prepare("INSERT INTO email_triage(email_id, state, snoozed_until) VALUES (?,?,?)");
  triage.run(1, "handled", null);
  triage.run(3, "snoozed", "2020-01-01T00:00:00+08:00");

  db.prepare(
    `INSERT INTO action_items(email_id, description, status, priority) VALUES (?,?,?,?)`,
  ).run(3, "answer T2", "pending", "high");
  return db;
}

const ids = (page) => page.results.map((row) => row.id);

test("search exposes the effective triage state, including a lapsed snooze", () => {
  const db = seedDb();
  try {
    const rows = new Map(searchMail(db, { limit: 100 }).results.map((row) => [row.id, row]));
    assert.equal(rows.get(1).triage_state, "handled");
    // Snoozed until 2020 means open now: the stored state is not the state.
    assert.equal(rows.get(3).triage_state, "open");
    // Nobody triaged this one and no rule claimed it.
    assert.equal(rows.get(5).triage_state, null);
  } finally {
    db.close();
  }
});

test("triage state filters on the effective state, not the stored row", () => {
  const db = seedDb();
  try {
    assert.deepEqual(ids(searchMail(db, { triageState: "handled" })), [1]);
    assert.deepEqual(ids(searchMail(db, { triageState: "open" })), [3]);
    // Both messages nobody triaged: the answered one and the threaded one.
    assert.deepEqual(ids(searchMail(db, { direction: "inbound", triageState: "none" })), [4, 5]);
    assert.deepEqual([...ids(searchMail(db, { triageState: "all", limit: 100 }))].sort(), [1, 2, 3, 4, 5]);
  } finally {
    db.close();
  }
});

test("reply state comes from an outbound message on the same thread, sent after", () => {
  const db = seedDb();
  try {
    const rows = new Map(searchMail(db, { limit: 100 }).results.map((row) => [row.id, row]));
    assert.equal(rows.get(1).reply_status, "replied");
    assert.equal(rows.get(2).reply_status, null, "outbound mail cannot be awaiting a reply");
    assert.equal(rows.get(3).reply_status, "unreplied");
    assert.equal(rows.get(5).reply_status, "unreplied");

    assert.deepEqual(ids(searchMail(db, { replyStatus: "replied" })), [1]);
    assert.deepEqual(ids(searchMail(db, { replyStatus: "unreplied" })), [4, 3, 5]);
    assert.deepEqual(ids(searchMail(db, { direction: "inbound", replyStatus: "unreplied", triageState: "open" })), [3]);
  } finally {
    db.close();
  }
});

test("--fields projects the row and always keeps the id", () => {
  const db = seedDb();
  try {
    const [row] = searchMail(db, { limit: 1, fields: "id,subject,triage_state" }).results;
    assert.deepEqual(Object.keys(row).sort(), ["id", "subject", "triage_state"]);
    const [threadRow] = searchThreads(db, { limit: 1, fields: "thread_id,message_count" }).results;
    assert.deepEqual(Object.keys(threadRow).sort(), ["message_count", "thread_id"]);
  } finally {
    db.close();
  }
});

test("the cursor identity covers every predicate filter, derived from the contract", () => {
  const identity = searchFilterIdentity({ triageState: "open", replyStatus: "unreplied", readStatus: "unread" });
  assert.equal(identity.triageState, "open");
  assert.equal(identity.replyStatus, "unreplied");
  assert.equal(identity.readStatus, "unread");
  // Render knobs must not move rows, so they must not move the fingerprint.
  assert.equal("maxChars" in identity, false);
  assert.equal("isFull" in identity, false);
  assert.equal("fields" in identity, false);
});

test("changing the triage or reply filter between pages is refused", () => {
  const db = seedDb();
  try {
    const first = searchMail(db, { limit: 1, paginate: true });
    assert.ok(first.next_cursor);
    assert.throws(
      () => searchMail(db, { triageState: "handled", limit: 1, paginate: true, cursor: first.next_cursor }),
      (error) => error instanceof CursorError && error.code === "CURSOR_FILTER_MISMATCH",
    );
    assert.throws(
      () => searchMail(db, { triageState: "open", replyStatus: "unreplied", limit: 1, paginate: true, cursor: first.next_cursor }),
      (error) => error instanceof CursorError && error.code === "CURSOR_FILTER_MISMATCH",
    );
  } finally {
    db.close();
  }
});

test("threads aggregate a conversation and say whether it is awaiting a reply", () => {
  const db = seedDb();
  try {
    const { count, results } = searchThreads(db, { limit: 10 });
    assert.equal(count, 2, "a mail without a thread id is not a thread");
    const [t1, t2] = results;
    assert.equal(t1.thread_id, "T1");
    assert.equal(t1.message_count, 2);
    assert.equal(t1.outbound_count, 1);
    assert.equal(t1.awaiting_reply, 0);
    assert.equal(t1.highest_level, null);

    assert.equal(t2.thread_id, "T2");
    assert.equal(t2.message_count, 2);
    assert.equal(t2.inbound_count, 2);
    assert.equal(t2.unread_count, 1);
    assert.equal(t2.attachment_count, 1);
    assert.equal(t2.pending_action_count, 1);
    assert.equal(t2.awaiting_reply, 1);
    assert.equal(t2.anchor_email_id, 4, "the anchor is the latest message");
  } finally {
    db.close();
  }
});

test("thread filters select conversations, counts still describe the whole thread", () => {
  const db = seedDb();
  try {
    // Only T2 still holds an unanswered inbound message; T1 has been answered.
    assert.deepEqual(searchThreads(db, { replyStatus: "unreplied" }).results.map((row) => row.thread_id), ["T2"]);

    // A pending action pulls its thread in, and the counts must describe the
    // whole thread rather than just the message that matched the filter.
    const withAction = searchThreads(db, { hasAction: true }).results;
    assert.deepEqual(withAction.map((row) => row.thread_id), ["T2"]);
    assert.equal(withAction[0].message_count, 2);
    assert.equal(withAction[0].attachment_count, 1);
    assert.equal(withAction[0].unread_count, 1);
  } finally {
    db.close();
  }
});

test("a truncated thread or sender page says so instead of reading as complete", () => {
  const db = seedDb();
  try {
    // Two threads exist, so a one-row page is the first of two. Without this
    // flag the caller cannot distinguish "the only open topic" from "one of
    // the open topics", and threads cannot be resumed afterwards.
    const firstThread = searchThreads(db, { limit: 1 });
    assert.equal(firstThread.results.length, 1);
    assert.equal(firstThread.has_more, true);
    const allThreads = searchThreads(db, { limit: 100 });
    assert.equal(allThreads.results.length, 2);
    assert.equal(allThreads.has_more, false);

    // Same rule for the top-N sender list.
    const firstSender = senderSummary({ db, limit: 1 });
    assert.equal(firstSender.senders.length, 1);
    assert.equal(firstSender.has_more, true);
    const allSenders = senderSummary({ db, limit: 100 });
    assert.equal(allSenders.has_more, false);
  } finally {
    db.close();
  }
});

test("an exact total is opt-in and counts the whole filtered set", () => {
  const db = seedDb();
  try {
    // Four inbound messages out of five rows: a five-row page answers "which",
    // not "how many", and the count of a page is not the count of the set.
    const page = searchMail(db, { limit: 2, direction: "inbound" });
    assert.equal(page.count, 2);
    assert.equal(page.has_more, true);
    assert.equal(Object.hasOwn(page, "total"), false, "an unasked count must not be paid for");

    const counted = searchMail(db, { limit: 2, direction: "inbound", total: true });
    assert.equal(counted.count, 2);
    assert.equal(counted.total, 4);

    // The total follows the filters, including the trivial one: no filter at
    // all counts every row.
    assert.equal(searchMail(db, { limit: 1, total: true }).total, 5);

    // Filters that reach through the level and triage aliases must be counted
    // by the same joins the row query uses. Omitting them does not return a
    // wrong number, it throws "no such column" — so this asserts the count
    // runs at all for every filter family, not just the easy ones.
    assert.equal(searchMail(db, { limit: 1, total: true, level: "P0" }).total, 0);
    assert.equal(searchMail(db, { limit: 1, total: true, triageState: "open" }).total, 1);
    assert.equal(searchMail(db, { limit: 1, total: true, replyStatus: "replied" }).total, 1);
  } finally {
    db.close();
  }
});

test("nonspam includes untriaged messages and cursor-only continuation stays pageable", () => {
  const db = seedDb();
  try {
    db.prepare("INSERT INTO email_triage(email_id, state) VALUES (?, 'spam')").run(4);
    const returned = [];
    let page = searchMail(db, { limit: 1, triageState: "nonspam", total: true, paginate: true });
    assert.equal(page.total, 4);
    while (page.has_more) {
      returned.push(...ids(page));
      assert.equal(typeof page.next_cursor, "string");
      page = searchMail(db, { limit: 1, triageState: "nonspam", cursor: page.next_cursor });
    }
    returned.push(...ids(page));
    assert.deepEqual(returned.sort(), [1, 2, 3, 5]);
    assert.ok(!Object.hasOwn(page, "next_cursor"));
  } finally {
    db.close();
  }
});
