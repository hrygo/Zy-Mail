import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { buildEmailRecord, initSchema, prepareUpsertEmail } from "../src/db/index.js";
import { persistCapturedMessages, persistEmailAndSenderExactlyOnce, persistSenderForNewEmail } from "../src/services/mail-capture-store.js";

function message() {
  return {
    mid: "api-1",
    messageId: "<capture-1@test>",
    subject: "Ordinary",
    from: "Sender <sender@test>",
    fromAddr: "sender@test",
    fromName: "Sender",
    to: ["recipient@test"],
    cc: [],
    date: "2026-08-12T09:00:00+08:00",
    textBody: "Body",
    htmlBody: "<p>Body</p>",
    attachments: [],
    flags: { read: false, attached: false },
  };
}

function priorityRule(overrides = {}) {
  return {
    id: "capture-rule",
    enabled: true,
    type: "sender",
    pattern: "sender@test",
    match: "exact",
    level: "P1",
    source: "user",
    ...overrides,
  };
}

test("first capture counts the sender and repeated capture does not inflate statistics", () => {
  // Given a fresh local mailbox database.
  const db = createDatabase(":memory:");
  initSchema(db);

  // When the same message is captured twice.
  persistCapturedMessages(db, [message()]);
  persistCapturedMessages(db, [message()]);

  // Then sender totals and priority counts reflect one distinct email.
  assert.deepEqual(
    { ...db.prepare("SELECT total_sent,p0_count,p1_count,p2_count FROM senders WHERE email_addr='sender@test'").get() },
    { total_sent: 1, p0_count: 0, p1_count: 0, p2_count: 1 },
  );
  db.close();
});

test("recapture preserves an existing rule classification while new mail uses the latest rules", () => {
  // Given an existing message captured before the sender rule was configured.
  const db = createDatabase(":memory:");
  initSchema(db);
  const existing = message();
  persistCapturedMessages(db, [existing], { priorityRules: [] });

  // When the same message is recaptured after a matching fixed P1 rule is added,
  // alongside a distinct message captured under that same rule snapshot.
  const rules = [priorityRule({ mode: "fixed" })];
  persistCapturedMessages(db, [existing], { priorityRules: rules });
  const newMessage = {
    ...message(),
    mid: "api-2",
    messageId: "<capture-2@test>",
    subject: "New message",
  };
  persistCapturedMessages(db, [newMessage], { priorityRules: rules });

  // Then only the newly inserted message receives the new rule classification.
  const levels = db.prepare(`
    SELECT e.message_id, c.level, c.reason_code, c.reasoning, c.evidence_json, c.rule_version
    FROM emails e
    JOIN classifications c ON c.email_id = e.id AND c.classified_by = 'rule'
    ORDER BY e.id
  `).all().map((row) => ({ ...row }));
  assert.deepEqual(levels.map(({ message_id, level, reason_code, rule_version }) => ({ message_id, level, reason_code, rule_version })), [
    { message_id: "<capture-1@test>", level: "P2", reason_code: "system_default", rule_version: "priority-v2" },
    { message_id: "<capture-2@test>", level: "P1", reason_code: "priority_fixed", rule_version: "priority-v2" },
  ]);
  assert.deepEqual(JSON.parse(levels[0].evidence_json), { system_level: "P2" });
  assert.deepEqual(JSON.parse(levels[1].evidence_json), { system_level: "P2", rule_id: "capture-rule" });
  assert.match(levels[1].reasoning, /发件人等于“sender@test”/);
  db.close();
});

test("recapture does not classify an existing mail that has no rule classification", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const existing = message();
  prepareUpsertEmail(db)(buildEmailRecord(existing, {
    message_id: existing.messageId,
    source: "legacy-import",
    direction: "inbound",
    batchId: "legacy-import",
  }));

  persistCapturedMessages(db, [existing], {
    priorityRules: [priorityRule({ level: "P0" })],
  });

  const classification = db.prepare(`
    SELECT c.level
    FROM classifications c
    JOIN emails e ON e.id = c.email_id
    WHERE e.message_id = ? AND c.classified_by = 'rule'
  `).get(existing.messageId);
  assert.equal(classification, undefined);
  db.close();
});

test("daily recapture of a patrol email does not count the sender twice", () => {
  // Given a sender already counted when patrol inserted the message.
  const db = createDatabase(":memory:");
  initSchema(db);
  persistCapturedMessages(db, [message()], { source: "patrol" });
  const existing = db.prepare("SELECT id FROM emails WHERE message_id='<capture-1@test>'").get();

  // When daily fetch sees the same durable email again.
  persistSenderForNewEmail(db, {
    existing,
    emailAddress: "sender@test",
    name: "Sender",
    date: "2026-08-12T09:00:00+08:00",
    level: "P2",
  });

  // Then sender totals and priority counts remain exact-once.
  assert.deepEqual(
    { ...db.prepare("SELECT total_sent,p0_count,p1_count,p2_count FROM senders WHERE email_addr='sender@test'").get() },
    { total_sent: 1, p0_count: 0, p1_count: 0, p2_count: 1 },
  );
  db.close();
});

test("stale precheck does not double count when another writer inserts first", () => {
  // Given a transaction wrapper that inserts and counts the email after a caller's stale precheck.
  const db = createDatabase(":memory:");
  initSchema(db);
  const insertConcurrentCapture = prepareUpsertEmail(db);
  const transaction = db.transaction.bind(db);
  let injectConcurrentCapture = true;
  const racingDb = {
    ...db,
    transaction(fn) {
      return transaction(() => {
        if (injectConcurrentCapture) {
          injectConcurrentCapture = false;
          const concurrentMessage = message();
          insertConcurrentCapture(buildEmailRecord(concurrentMessage, {
            message_id: concurrentMessage.messageId,
            source: "patrol",
            direction: "inbound",
            batchId: "concurrent-capture",
          }));
          persistSenderForNewEmail(db, {
            existing: undefined,
            emailAddress: concurrentMessage.fromAddr,
            name: concurrentMessage.fromName,
            date: concurrentMessage.date,
            level: "P2",
          });
        }
        return fn();
      });
    },
  };

  // When this stale attempt captures the same message.
  persistCapturedMessages(racingDb, [message()]);

  // Then the sender is counted only by the transaction that inserted the distinct email.
  assert.deepEqual(
    { ...db.prepare("SELECT total_sent,p0_count,p1_count,p2_count FROM senders WHERE email_addr='sender@test'").get() },
    { total_sent: 1, p0_count: 0, p1_count: 0, p2_count: 1 },
  );
  db.close();
});

test("distinct inbound messages from one sender each increment sender totals", () => {
  // Given two distinct inbound messages from the same sender.
  const db = createDatabase(":memory:");
  initSchema(db);
  const secondMessage = { ...message(), mid: "api-2", messageId: "<capture-2@test>" };

  // When both messages are captured in one batch.
  persistCapturedMessages(db, [message(), secondMessage]);

  // Then sender totals and priority counts include each distinct message once.
  assert.deepEqual(
    { ...db.prepare("SELECT total_sent,p0_count,p1_count,p2_count FROM senders WHERE email_addr='sender@test'").get() },
    { total_sent: 2, p0_count: 0, p1_count: 0, p2_count: 2 },
  );
  db.close();
});

test("one injected priority snapshot is reused for every inbound message in a capture batch", () => {
  // Given two inbound messages and one ordered priority snapshot.
  const db = createDatabase(":memory:");
  initSchema(db);
  const secondMessage = { ...message(), mid: "api-2", messageId: "<capture-2@test>" };
  const priorityRules = [priorityRule()];
  let snapshotReads = 0;

  // When the batch is captured with the snapshot.
  persistCapturedMessages(db, [message(), secondMessage], {
    get priorityRules() {
      snapshotReads++;
      return priorityRules;
    },
  });

  // Then every inbound classification uses that same injected rule result.
  assert.equal(snapshotReads, 1);
  const rows = db.prepare(`
    SELECT e.message_id, c.level
    FROM emails e
    JOIN classifications c ON c.email_id = e.id
    ORDER BY e.message_id
  `).all();
  assert.deepEqual(rows.map((row) => ({ ...row })), [
    { message_id: "<capture-1@test>", level: "P1" },
    { message_id: "<capture-2@test>", level: "P1" },
  ]);
  db.close();
});

test("outbound capture corrects direction without creating inbound sender statistics", () => {
  // Given an inbound copy of a message and an outbound sent copy with attachments.
  const db = createDatabase(":memory:");
  initSchema(db);
  const inbound = message();
  persistCapturedMessages(db, [inbound]);
  const outbound = { ...inbound, attachments: [{ id: "attachment-1", filename: "sent.pdf", contentType: "application/pdf", contentLength: 42 }] };
  const record = buildEmailRecord(outbound, {
    message_id: outbound.messageId,
    source: "sent",
    direction: "outbound",
    batchId: "sent-capture",
  });

  // When sent capture persists it through the exact-once store.
  persistEmailAndSenderExactlyOnce(db, {
    record,
    messageId: outbound.messageId,
    direction: "outbound",
    level: "P2",
    attachments: outbound.attachments,
  });

  // Then direction and attachment metadata are preserved without sender inflation.
  assert.equal(db.prepare("SELECT direction FROM emails WHERE message_id=?").get(outbound.messageId).direction, "outbound");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM attachments").get().count, 1);
  assert.deepEqual(
    { ...db.prepare("SELECT total_sent,p0_count,p1_count,p2_count FROM senders WHERE email_addr='sender@test'").get() },
    { total_sent: 1, p0_count: 0, p1_count: 0, p2_count: 1 },
  );
  db.close();
});

test("synthetic inbound capture retains its api_mid while sender statistics remain exact-once", () => {
  // Given a backfill record whose missing Message-ID and Coremail UID share a synthetic fallback.
  const db = createDatabase(":memory:");
  initSchema(db);
  const inbound = { ...message(), mid: "synthetic-backfill", messageId: "synthetic-backfill" };
  const record = buildEmailRecord(inbound, {
    message_id: inbound.messageId,
    source: "backfill",
    direction: "inbound",
    batchId: "backfill-capture",
  });

  // When the same backfill record is persisted twice.
  persistEmailAndSenderExactlyOnce(db, { record, messageId: inbound.messageId, direction: "inbound", level: "P2" });
  persistEmailAndSenderExactlyOnce(db, { record, messageId: inbound.messageId, direction: "inbound", level: "P2" });

  // Then its reconciliation ID and sender total both remain stable.
  assert.equal(db.prepare("SELECT api_mid FROM emails WHERE message_id=?").get(inbound.messageId).api_mid, "synthetic-backfill");
  assert.deepEqual(
    { ...db.prepare("SELECT total_sent,p0_count,p1_count,p2_count FROM senders WHERE email_addr='sender@test'").get() },
    { total_sent: 1, p0_count: 0, p1_count: 0, p2_count: 1 },
  );
  db.close();
});

test("unread fetch uses shared capture while patrol consumes a local cursor window", () => {
  // Given the ingestion path and the local-only patrol implementation.
  const fetchUnread = readFileSync(new URL("../scripts/pipeline/fetch-unread.js", import.meta.url), "utf8");
  const patrol = readFileSync(new URL("../scripts/pipeline/mail-patrol.js", import.meta.url), "utf8");

  // When their persistence and data-source boundaries are inspected.

  // Then ingestion owns shared exact-once capture, while patrol has no remote
  // session or capture path and explicitly consumes the local cursor window.
  assert.match(fetchUnread, /persistEmailAndSenderExactlyOnce\(db, \{/);
  for (const source of [fetchUnread, patrol]) {
    assert.doesNotMatch(source, /persistSenderForNewEmail/);
    assert.doesNotMatch(source, /prepareUpsertSender/);
    assert.doesNotMatch(source, /prepareIncrementSenderPriority/);
    assert.doesNotMatch(source, /findExisting/);
  }
  assert.doesNotMatch(patrol, /new ApiSession/);
  assert.doesNotMatch(patrol, /readMessage\(/);
  assert.match(patrol, /loadLocalInboundEmails\(db, run\)/);
  assert.match(patrol, /beginPipelineRun\(db, "patrol"/);
});

test("all API capture paths load one fresh priority snapshot before classification", () => {
  const capture = readFileSync(new URL("../src/services/mail-capture-store.js", import.meta.url), "utf8");
  const fetchUnread = readFileSync(new URL("../scripts/pipeline/fetch-unread.js", import.meta.url), "utf8");
  const backfillRead = readFileSync(new URL("../scripts/pipeline/backfill-read.js", import.meta.url), "utf8");

  // Then each script obtains the safe snapshot before mapping messages and passes it onward.
  for (const [source, classificationCall] of [
    [capture, "classifyEmailDecision(message"],
    [fetchUnread, "buildUnreadFetchRecord(msg"],
    [backfillRead, "classifyEmailDecision(msg"],
  ]) {
    const loadIndex = source.indexOf("priorityRuleStore.load({ materialize: false, strict: false, fresh: true }).rules");
    const classifyIndex = source.indexOf(classificationCall);
    assert.ok(loadIndex >= 0, "script must load priority rules with safe options");
    assert.ok(classifyIndex > loadIndex, "snapshot must be loaded before message classification");
    assert.equal((source.match(/priorityRuleStore\.load\(/g) || []).length, 1);
    assert.match(source.slice(classifyIndex), /\bpriorityRules\b/);
  }
});

test("WebUI capture and unread fetch store the same spam decision from HTML", async () => {
  const { buildUnreadFetchRecord } = await import("../scripts/pipeline/fetch-unread-record.js");
  const db = createDatabase(":memory:");
  initSchema(db);
  const spam = {
    ...message(),
    from: "newsletter@example.invalid",
    fromAddr: "newsletter@example.invalid",
    htmlBody: "<a>unsubscribe</a>",
  };
  const priorityRules = [priorityRule({ pattern: spam.fromAddr, mode: "fixed" })];
  persistCapturedMessages(db, [spam], { priorityRules });
  const fetched = buildUnreadFetchRecord({ ...spam, messageId: "<fetch-spam@test>" }, { priorityRules });
  persistEmailAndSenderExactlyOnce(db, {
    record: fetched.emailRecord,
    messageId: fetched.emailRecord.message_id,
    direction: "inbound",
    classification: fetched.classification,
  });
  const rows = db.prepare("SELECT level, intent, confidence, reason_code, evidence_json, rule_version FROM classifications ORDER BY id").all();
  assert.equal(fetched.email.level, "P2");
  assert.deepEqual(rows.map((row) => ({ ...row })), Array.from({ length: 2 }, () => ({
    level: "P2",
    intent: "spam",
    confidence: 0.7,
    reason_code: "spam",
    evidence_json: '{"system_level":"P2"}',
    rule_version: "priority-v2",
  })));
  db.close();
});

test("capture-time reconciliation converges a child-first reply when the parent arrives later", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const child = {
    ...message(),
    mid: "api-child",
    messageId: "<child@test>",
    subject: "Re: Topic",
    inReplyTo: "<parent@test>",
    threadId: "<parent@test>",
    threadSource: "provisional",
  };
  const parent = {
    ...message(),
    mid: "api-parent",
    messageId: "<parent@test>",
    subject: "Topic",
    inReplyTo: null,
    threadId: "<parent@test>",
    threadSource: "header",
  };

  persistCapturedMessages(db, [child]);
  assert.equal(db.prepare("SELECT thread_source FROM emails WHERE message_id='<child@test>'").get().thread_source, "provisional");
  persistCapturedMessages(db, [parent]);
  const rows = db.prepare("SELECT message_id,thread_id,thread_source FROM emails ORDER BY message_id").all();
  assert.deepEqual(rows.map((row) => ({ ...row })), [
    { message_id: "<child@test>", thread_id: "<parent@test>", thread_source: "header" },
    { message_id: "<parent@test>", thread_id: "<parent@test>", thread_source: "header" },
  ]);
  db.close();
});
