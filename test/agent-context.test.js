import assert from "node:assert/strict";
import test from "node:test";

import { createTestDb, insertEmail } from "./helpers/pipeline-fixtures.js";
import { hashCanonical } from "../src/workspace/canonical.js";
import { createAgentContextService } from "../src/workspace/agent-context.js";
import {
  canonicalFingerprint,
  emailSnapshotPayload,
} from "../src/knowledge/source-resolver.js";

// Source references are account-scoped in epoch 2: the same `api_mid` in two
// mailboxes is two different sources, so the service only hands out a locator
// when it has been told which account it is reading.
const ACCOUNT_KEY = "acct-agent-context";

const READ_ONLY_TABLES = [
  "workspace_resources",
  "workspace_operations",
  "emails",
  "action_items",
  "pipeline_cursors",
  "knowledge_entries",
];

function rowCounts(db) {
  return Object.fromEntries(READ_ONLY_TABLES.map((table) => [
    table,
    Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count),
  ]));
}

function closeDb(db) {
  db.close();
}

test("reads exact local email identity, stable body hash, participants, and no private metadata", () => {
  const db = createTestDb();
  const emailId = insertEmail(db, {
    message_id: "message-agent-context-1",
    subject: "预算确认",
    from_name: "Alice",
    from_addr: "alice@example.test",
    to_list: JSON.stringify(["Bob <bob@example.test>", "me@example.test"]),
    cc_list: JSON.stringify(["copy@example.test"]),
    text_body: "正文内容\r\n第二行",
    date: "2026-09-05T09:00:00+08:00",
  });
  db.prepare(`
    UPDATE emails
    SET api_mid = ?, thread_id = ?, thread_source = ?, thread_root_api_mid = ?,
        thread_updated_at = ?, in_reply_to = ?, references_hdr = ?, html_body = ?
    WHERE id = ?
  `).run(
    "api-mid-agent-context-1",
    "thread-agent-context",
    "header",
    "api-mid-agent-context-1",
    "2026-09-05T09:01:00+08:00",
    "<parent@example.test>",
    "<parent@example.test>",
    "<p>正文 HTML</p>",
    emailId,
  );
  db.prepare(`
    INSERT INTO attachments (email_id, remote_id, filename, mime_type, size, parsed_path, content_summary, category, object_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    emailId,
    "remote-secret-id",
    "/private/not-a-public-path/report.pdf",
    "application/pdf",
    42,
    "/Users/user/private/report.pdf",
    "/Users/user/private/report.pdf password=secret",
    "budget",
    "sha256:attachment-object-hash",
  );

  const service = createAgentContextService({ db, accountKey: ACCOUNT_KEY });
  const before = rowCounts(db);
  const first = service.readEmail({ email_id: emailId, include_attachments: true });
  const second = service.readEmail({ email_id: emailId, include_attachments: true });

  assert.deepEqual(first, second);
  assert.equal(first.schema_version, 1);
  assert.equal(first.email_id, emailId);
  assert.equal(first.api_mid, "api-mid-agent-context-1");
  assert.equal(first.message_id, "message-agent-context-1");
  assert.equal(first.thread_id, "thread-agent-context");
  assert.equal(first.subject, "预算确认");
  assert.equal(first.date, "2026-09-05T09:00:00+08:00");
  assert.equal(first.direction, "inbound");
  assert.equal(first.text, "正文内容\n第二行");
  assert.equal(first.content_hash, hashCanonical("agent-email-body", 1, { text: first.text }));
  assert.equal(first.full_length, Array.from(first.text).length);
  assert.equal(first.truncated, false);
  assert.equal(first.truncation_reason, null);
  const emailRow = db.prepare("SELECT * FROM emails WHERE id = ?").get(emailId);
  assert.deepEqual(first.source_ref, {
    source_kind: "email",
    locator: { account_key: ACCOUNT_KEY, api_mid: "api-mid-agent-context-1" },
    expected_fingerprint: canonicalFingerprint(
      "email",
      emailSnapshotPayload(emailRow, { api_mid: emailRow.api_mid }).snapshot,
    ),
  });
  assert.deepEqual(first.participants, [
    { name: "Alice", email: "alice@example.test" },
    { name: "Bob", email: "bob@example.test" },
    { name: "me", email: "me@example.test" },
    { name: "copy", email: "copy@example.test" },
  ]);
  assert.deepEqual(first.attachments, [{
    attachment_id: 1,
    email_id: emailId,
    filename: "report.pdf",
    mime_type: "application/pdf",
    media_type: "application/pdf",
    size: 42,
    availability: "not_extracted",
    // Outside-root paths are rejected and never echoed; missing on disk reports missing.
    text_state: "missing",
    reason: "attachment_outside_root",
    parsed_path: null,
    local_path: null,
    file_sha256: null,
    category: "budget",
    source_ref: {
      source_kind: "attachment",
      locator: {
        account_key: ACCOUNT_KEY,
        api_mid: "api-mid-agent-context-1",
        remote_id: "remote-secret-id",
      },
    },
  }]);
  assert.equal(JSON.stringify(first).includes("/Users/user/private/report.pdf"), false);
  assert.equal(JSON.stringify(first).includes("password=secret"), false);
  assert.equal(JSON.stringify(first).includes("content_summary"), false);
  assert.equal(JSON.stringify(first).includes("object_hash"), false);
  assert.equal(JSON.stringify(first).includes("credentials"), false);
  assert.equal(JSON.stringify(first).includes("object_key"), false);
  assert.deepEqual(rowCounts(db), before);
  closeDb(db);
});

test("refreshes the email source fingerprint when thread metadata or body changes", () => {
  const db = createTestDb();
  const emailId = insertEmail(db, {
    message_id: "message-agent-context-source-refresh",
    text_body: "initial body",
  });
  db.prepare(`
    UPDATE emails
    SET api_mid = ?, thread_id = ?, thread_source = ?, thread_root_api_mid = ?,
        thread_updated_at = ?, in_reply_to = ?, references_hdr = ?
    WHERE id = ?
  `).run(
    "api-mid-agent-context-source-refresh",
    "thread-agent-context-source-refresh",
    "header",
    "api-mid-agent-context-source-refresh",
    "2026-09-05T09:00:00+08:00",
    "<parent@example.test>",
    "<parent@example.test>",
    emailId,
  );
  const service = createAgentContextService({ db, accountKey: ACCOUNT_KEY });
  const before = service.readEmail({ email_id: emailId });

  db.prepare(`
    UPDATE emails
    SET thread_updated_at = ?, text_body = ?
    WHERE id = ?
  `).run("2026-09-05T09:02:00+08:00", "updated body", emailId);
  const after = service.readEmail({ email_id: emailId });

  assert.notEqual(after.source_ref.expected_fingerprint, before.source_ref.expected_fingerprint);
  const updatedRow = db.prepare("SELECT * FROM emails WHERE id = ?").get(emailId);
  assert.equal(after.source_ref.expected_fingerprint, canonicalFingerprint(
    "email",
    emailSnapshotPayload(updatedRow, { api_mid: updatedRow.api_mid }).snapshot,
  ));
  closeDb(db);
});

test("bounds text by code points without splitting a surrogate pair and applies a fixed hard cap", () => {
  const db = createTestDb();
  const text = "ab😀cd";
  const emailId = insertEmail(db, { message_id: "message-agent-context-2", text_body: text });
  const service = createAgentContextService({ db });

  const limited = service.readEmail({ email_id: emailId, max_chars: 3 });
  assert.equal(limited.text, "ab😀");
  assert.equal(limited.full_length, 5);
  assert.equal(limited.truncated, true);
  assert.equal(limited.truncation_reason, "MAX_CHARS");
  assert.equal(Array.from(limited.text).at(-1), "😀");
  assert.equal(limited.text.endsWith("\uD83D"), false);

  const hardLimited = service.readEmail({ email_id: emailId, max_chars: Number.MAX_SAFE_INTEGER });
  assert.equal(Array.from(hardLimited.text).length, 5);
  assert.equal(hardLimited.truncated, false);
  closeDb(db);
});

test("omits attachment details by default and returns only bounded safe metadata when requested", () => {
  const db = createTestDb();
  const emailId = insertEmail(db, { message_id: "message-agent-context-3" });
  db.prepare(`
    INSERT INTO attachments (email_id, filename, mime_type, size, parsed_path, content_summary)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(emailId, "invoice.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", 100, "attachments/invoice.xlsx", "do not expose this path /private/invoice.xlsx");
  const service = createAgentContextService({ db });

  const withoutDetails = service.readEmail({ email_id: emailId });
  assert.equal(Object.hasOwn(withoutDetails, "attachments"), false);
  const withDetails = service.readEmail({ email_id: emailId, include_attachments: true });
  assert.equal(withDetails.attachments.length, 1);
  assert.equal(withDetails.attachments[0].attachment_id, 1);
  assert.equal(withDetails.attachments[0].email_id, emailId);
  assert.equal(withDetails.attachments[0].filename, "invoice.xlsx");
  assert.equal(withDetails.attachments[0].mime_type, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  assert.equal(withDetails.attachments[0].media_type, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  assert.equal(withDetails.attachments[0].size, 100);
  assert.equal(withDetails.attachments[0].availability, "available");
  assert.equal(withDetails.attachments[0].parsed_path, "attachments/invoice.xlsx");
  assert.equal(withDetails.attachments[0].local_path, null);
  assert.equal(withDetails.attachments[0].file_sha256, null);
  assert.equal(Object.hasOwn(withDetails.attachments[0], "source_ref"), false);
  assert.equal(JSON.stringify(withDetails).includes("invoice.xlsx"), true);
  assert.equal(JSON.stringify(withDetails).includes("/private/invoice.xlsx"), false);
  closeDb(db);
});

test("expands a threaded conversation chronologically with a stable ID tie breaker", () => {
  const db = createTestDb();
  const olderId = insertEmail(db, { message_id: "message-agent-context-4a", date: "2026-09-05T09:00:00+08:00", text_body: "older" });
  const tieId = insertEmail(db, { message_id: "message-agent-context-4b", date: "2026-09-05T09:00:00+08:00", text_body: "tie" });
  const newerId = insertEmail(db, { message_id: "message-agent-context-4c", date: "2026-09-05T10:00:00+08:00", text_body: "newer" });
  db.prepare("UPDATE emails SET thread_id = 'thread-agent-context-2' WHERE id IN (?, ?, ?)").run(olderId, tieId, newerId);

  const service = createAgentContextService({ db });
  const thread = service.readThread({ email_id: newerId });
  assert.equal(thread.thread_id, "thread-agent-context-2");
  assert.equal(thread.count, 3);
  assert.deepEqual(thread.emails.map((email) => email.email_id), [olderId, tieId, newerId]);
  assert.deepEqual(thread.emails.map((email) => email.text), ["older", "tie", "newer"]);
  const byThreadId = service.readThread({ thread_id: "thread-agent-context-2" });
  assert.deepEqual(byThreadId, thread);
  closeDb(db);
});

test("reports complete thread totals and applies the default and explicit email limits", () => {
  const db = createTestDb();
  const threadId = "thread-agent-context-bounded-count";
  const ids = [];
  for (let index = 0; index < 21; index += 1) {
    ids.push(insertEmail(db, {
      message_id: `message-agent-context-bounded-count-${index}`,
      date: `2026-09-05T${String(8 + index).padStart(2, "0")}:00:00+08:00`,
      text_body: `body-${index}`,
    }));
  }
  db.prepare("UPDATE emails SET thread_id = ? WHERE id IN (" + ids.map(() => "?").join(",") + ")")
    .run(threadId, ...ids);
  const service = createAgentContextService({ db });

  const defaults = service.readThread({ thread_id: threadId });
  assert.equal(defaults.count, 20);
  assert.equal(defaults.total_count, 21);
  assert.equal(defaults.truncated, true);
  assert.equal(defaults.truncation_reason, "MAX_EMAILS");
  assert.equal(defaults.has_more, true);
  assert.deepEqual(defaults.emails.map((email) => email.email_id), ids.slice(0, 20));

  const explicit = service.readThread({ thread_id: threadId, max_emails: 2, max_chars_total: 100 });
  assert.equal(explicit.count, 2);
  assert.equal(explicit.total_count, 21);
  assert.equal(explicit.truncated, true);
  assert.equal(explicit.truncation_reason, "MAX_EMAILS");
  assert.equal(explicit.has_more, true);
  assert.deepEqual(explicit.emails.map((email) => email.email_id), ids.slice(0, 2));
  closeDb(db);
});

test("enforces the total body budget while retaining a bounded email and its full hash", () => {
  const db = createTestDb();
  const firstId = insertEmail(db, {
    message_id: "message-agent-context-total-budget-1",
    date: "2026-09-05T09:00:00+08:00",
    text_body: "甲乙😀丙",
  });
  const secondId = insertEmail(db, {
    message_id: "message-agent-context-total-budget-2",
    date: "2026-09-05T10:00:00+08:00",
    text_body: "丁戊己",
  });
  const threadId = "thread-agent-context-total-budget";
  db.prepare("UPDATE emails SET thread_id = ? WHERE id IN (?, ?)").run(threadId, firstId, secondId);
  const service = createAgentContextService({ db });

  const limited = service.readThread({
    thread_id: threadId,
    max_chars: 20,
    max_chars_total: 5,
  });
  assert.equal(limited.count, 2);
  assert.equal(limited.total_count, 2);
  assert.equal(limited.truncated, true);
  assert.equal(limited.truncation_reason, "MAX_CHARS_TOTAL");
  assert.equal(limited.has_more, true);
  assert.deepEqual(limited.emails.map((email) => email.email_id), [firstId, secondId]);
  assert.deepEqual(limited.emails.map((email) => email.text), ["甲乙😀丙", "丁"]);
  assert.equal(limited.emails[0].truncated, false);
  assert.equal(limited.emails[1].truncated, true);
  assert.equal(limited.emails[1].truncation_reason, "MAX_CHARS");
  assert.equal(limited.emails[1].full_length, 3);
  assert.equal(
    limited.emails[1].content_hash,
    hashCanonical("agent-email-body", 1, { text: "丁戊己" }),
  );
  assert.equal(Array.from(limited.emails[1].text).length, 1);
  closeDb(db);
});

test("rejects invalid thread context bounds with a stable limit error", () => {
  const db = createTestDb();
  const emailId = insertEmail(db, { message_id: "message-agent-context-invalid-bounds" });
  const threadId = "thread-agent-context-invalid-bounds";
  db.prepare("UPDATE emails SET thread_id = ? WHERE id = ?").run(threadId, emailId);
  const service = createAgentContextService({ db });

  for (const [key, value] of [
    ["max_emails", null],
    ["max_emails", 0],
    ["max_emails", -1],
    ["max_emails", 1.5],
    ["max_emails", "2"],
    ["max_emails", 101],
    ["max_chars_total", null],
    ["max_chars_total", 0],
    ["max_chars_total", -1],
    ["max_chars_total", 1.5],
    ["max_chars_total", "2"],
    ["max_chars_total", 200001],
  ]) {
    assert.throws(
      () => service.readThread({ thread_id: threadId, [key]: value }),
      (error) => error.code === "AGENT_CONTEXT_LIMIT_INVALID",
      `${key}=${String(value)} should be rejected`,
    );
  }
  closeDb(db);
});

test("keeps an unthreaded single-email context bounded and explicit", () => {
  const db = createTestDb();
  const emailId = insertEmail(db, {
    message_id: "message-agent-context-single-bounded",
    text_body: "单封正文",
  });
  const service = createAgentContextService({ db });
  const result = service.readThread({ email_id: emailId, max_emails: 1, max_chars_total: 100 });

  assert.equal(result.thread_id, null);
  assert.equal(result.count, 1);
  assert.equal(result.total_count, 1);
  assert.equal(result.truncated, false);
  assert.equal(result.truncation_reason, null);
  assert.equal(result.has_more, false);
  assert.deepEqual(result.emails.map((email) => email.email_id), [emailId]);
  closeDb(db);
});

test("falls back to one selected email when it has no authoritative thread and does not merge by subject", () => {
  const db = createTestDb();
  const firstId = insertEmail(db, { message_id: "message-agent-context-5a", subject: "same subject", text_body: "first" });
  insertEmail(db, { message_id: "message-agent-context-5b", subject: "same subject", text_body: "second" });
  const service = createAgentContextService({ db });

  const thread = service.readThread({ email_id: firstId });
  assert.equal(thread.thread_id, null);
  assert.equal(thread.count, 1);
  assert.deepEqual(thread.emails.map((email) => email.email_id), [firstId]);
  closeDb(db);
});

test("returns stable Workspace errors for missing, invalid, empty, and conflicting selectors", () => {
  const db = createTestDb();
  const emailId = insertEmail(db, { message_id: "message-agent-context-6" });
  db.prepare("UPDATE emails SET thread_id = 'thread-agent-context-3' WHERE id = ?").run(emailId);
  const service = createAgentContextService({ db });

  assert.throws(() => service.readEmail(), (error) => error.code === "AGENT_CONTEXT_EMAIL_ID_INVALID");
  assert.throws(() => service.readEmail({ email_id: 0 }), (error) => error.code === "AGENT_CONTEXT_EMAIL_ID_INVALID");
  assert.throws(() => service.readEmail({ email_id: 99999 }), (error) => error.code === "AGENT_CONTEXT_EMAIL_NOT_FOUND");
  assert.throws(() => service.readThread(), (error) => error.code === "AGENT_CONTEXT_SELECTOR_REQUIRED");
  assert.throws(() => service.readThread({ thread_id: "" }), (error) => error.code === "AGENT_CONTEXT_THREAD_ID_INVALID");
  assert.throws(() => service.readThread({ thread_id: "missing-thread" }), (error) => error.code === "AGENT_CONTEXT_THREAD_NOT_FOUND");
  assert.throws(() => service.readThread({ email_id: emailId, thread_id: "other-thread" }), (error) => error.code === "AGENT_CONTEXT_SELECTOR_CONFLICT");
  assert.deepEqual(service.readThread({ email_id: emailId, thread_id: "thread-agent-context-3" }).emails.map((email) => email.email_id), [emailId]);
  closeDb(db);
});

test("all reads leave mail, workspace, trace, action, and cursor row counts unchanged", () => {
  const db = createTestDb();
  const emailId = insertEmail(db, { message_id: "message-agent-context-7", thread_id: "thread-agent-context-4" });
  db.prepare("UPDATE emails SET thread_id = 'thread-agent-context-4' WHERE id = ?").run(emailId);
  const service = createAgentContextService({ db });
  const before = rowCounts(db);

  service.readEmail({ email_id: emailId });
  service.readThread({ email_id: emailId });
  service.readThread({ thread_id: "thread-agent-context-4" });

  assert.deepEqual(rowCounts(db), before);
  closeDb(db);
});
