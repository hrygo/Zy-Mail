import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createDatabase } from "../src/db/driver.js";
import {
  initSchema,
  markEmailsRead,
  markEmailsReadWithRetry,
  prepareUpsertEmail,
} from "../src/db/index.js";
import {
  setEmailReadState,
  setEmailsReadState,
} from "../src/webui/services/email-query.js";

function baseRecord(messageId, over = {}) {
  return {
    message_id: messageId,
    api_mid: `api-${messageId}`,
    subject: "Local read state",
    from_addr: "sender@example.com",
    from_name: "Sender",
    to_addr: "me@example.com",
    cc_addr: "",
    date: "2026-08-26T10:00:00+08:00",
    text_body: "body",
    batch_id: "local-read-test",
    in_reply_to: null,
    references_hdr: null,
    thread_id: "thread-local-read",
    source: "fetch",
    html_body: "",
    to_list: '["me@example.com"]',
    cc_list: null,
    is_read: 0,
    has_attachment: 0,
    fetched_via: "api",
    direction: "inbound",
    ...over,
  };
}

describe("local WebUI read state", () => {
  it("keeps a local unread choice across a stale capture and pipeline mark-read", () => {
    const db = createDatabase(":memory:");
    initSchema(db);
    const upsert = prepareUpsertEmail(db);
    upsert(baseRecord("<local-unread@example.com>", { is_read: 1 }));

    const id = db.prepare("SELECT id FROM emails WHERE message_id = ?").get("<local-unread@example.com>").id;
    setEmailReadState(db, id, 0);

    upsert(baseRecord("<local-unread@example.com>", { is_read: 1 }));
    const afterCapture = db.prepare("SELECT is_read, local_read_override FROM emails WHERE id = ?").get(id);
    assert.equal(afterCapture.is_read, 0);
    assert.equal(afterCapture.local_read_override, 1);

    assert.equal(markEmailsRead(db, ["<local-unread@example.com>"]), 0);
    assert.equal(markEmailsReadWithRetry(db, ["<local-unread@example.com>"]), 0);
    const afterPipeline = db.prepare("SELECT is_read FROM emails WHERE id = ?").get(id);
    assert.equal(afterPipeline.is_read, 0);
    db.close();
  });

  it("updates multiple message states as one local batch and validates all ids", () => {
    const db = createDatabase(":memory:");
    initSchema(db);
    const insert = db.prepare(`
      INSERT INTO emails (message_id, subject, direction, is_read, thread_id)
      VALUES (?, ?, 'inbound', 0, 'thread-batch')
    `);
    const firstId = insert.run("<batch-1@example.com>", "Batch 1").lastInsertRowid;
    const secondId = insert.run("<batch-2@example.com>", "Batch 2").lastInsertRowid;

    const result = setEmailsReadState(db, [firstId, secondId], 1);
    assert.deepEqual(result, {
      ids: [Number(firstId), Number(secondId)],
      is_read: 1,
      count: 2,
    });
    const rows = db.prepare("SELECT is_read, local_read_override FROM emails ORDER BY id").all();
    assert.deepEqual(rows.map((row) => ({ ...row })), [
      { is_read: 1, local_read_override: 1 },
      { is_read: 1, local_read_override: 1 },
    ]);

    assert.throws(
      () => setEmailsReadState(db, [firstId, 99999], 0),
      (error) => error?.code === "NOT_FOUND" && error?.statusCode === 404,
    );
    const afterRejectedBatch = db.prepare("SELECT is_read FROM emails ORDER BY id").all();
    assert.deepEqual(afterRejectedBatch.map((row) => row.is_read), [1, 1]);
    db.close();
  });
});
