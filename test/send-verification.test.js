import assert from "node:assert/strict";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { buildEmailRecord, getWebuiDataVersion, initSchema, prepareUpsertEmail } from "../src/db/index.js";
import {
  composeVerifiedStatus,
  countPendingActions,
  markReplyTargetSettled,
  persistObservedSentMessage,
  settleReplyTargetAfterSend,
  verifySentDelivery,
  verifyServerThread,
  verifyAndPersistSentMessage,
  validateSentMessage,
} from "../src/services/send-verification.js";
import { canonicalHtmlText, normalizeAuthoredHtml } from "../src/services/mail-html-text.js";

function sentMessage(over = {}) {
  return {
    mid: "1:sent-api",
    messageId: "<sent@test>",
    subject: "Re: Topic",
    from: "Me <me@test>",
    fromAddr: "me@test",
    fromName: "Me",
    to: ["Other <other@test>"],
    cc: [],
    date: "2026-08-12T10:00:00+08:00",
    htmlBody: '<div>New reply</div><div class="signature">sig</div><blockquote class="ReferenceQuote">old</blockquote>',
    textBody: "New reply sig old",
    inReplyTo: "<original@test>",
    references: "<root@test> <original@test>",
    threadId: "<original@test>",
    threadSource: "provisional",
    flags: { read: true },
    attachments: [],
    ...over,
  };
}

function sessionFor(message, { delayed = 0, thread = true } = {}) {
  let reads = 0;
  return {
    async readMessage() {
      reads++;
      if (reads <= delayed) throw new Error("not indexed yet");
      return message;
    },
    async getThreadMapDetailed() {
      if (!thread) return { map: new Map(), details: [] };
      return {
        map: new Map([
          ["2:original-api", { rootHmid: "<original@test>", rootApiMid: "2:original-api" }],
          ["1:sent-api", { rootHmid: "<original@test>", rootApiMid: "2:original-api" }],
        ]),
        details: [],
      };
    },
    get reads() { return reads; },
  };
}

test("verified reply requires body, quote, RFC headers, and server membership", async () => {
  const result = await verifySentDelivery({
    session: sessionFor(sentMessage()),
    sendResult: { mid: "1:sent-api" },
    userHtml: "<p>New reply</p>",
    replyTo: "2:original-api",
    targetMessage: { messageId: "<original@test>" },
    sleep: async () => {},
  });
  assert.equal(result.status, "OK");
  assert.equal(result.ok, true);
  assert.equal(result.serverThread.rootHmid, "<original@test>");
});

test("readback rejects a duplicated approved signature outside the historical quote", () => {
  const userHtml = '<p>New reply</p><div data-mail-block="signature"><p>Fixture Author</p></div>';
  const quote = '<blockquote class="ReferenceQuote"><p>Old message</p><p>Fixture Author</p></blockquote>';
  const verify = (htmlBody) => validateSentMessage({
    message: sentMessage({ htmlBody }), userHtml, targetMessageId: "<original@test>", requireQuote: true,
  });
  assert.equal(verify('<p>New reply</p><p>Fixture Author</p>' + quote).ok, true, "marker stripped by provider");
  const duplicated = verify('<p>New reply</p><p>Fixture Author</p><p>Fixture Author</p>' + quote);
  assert.equal(duplicated.ok, false);
  assert.ok(duplicated.failures.includes("signature_duplicate"));
});

test("matches a bare saved-sent mid with its Coremail msid prefix", async () => {
  const message = sentMessage({ mid: "sent-api" });
  const session = {
    async readMessage(mid) {
      assert.equal(mid, "sent-api");
      return message;
    },
    async getThreadMapDetailed() {
      return {
        map: new Map([
          ["2:original-api", { rootHmid: "<original@test>", rootApiMid: "2:original-api" }],
          ["2:sent-api", { rootHmid: "<original@test>", rootApiMid: "2:original-api" }],
        ]),
        details: [],
      };
    },
  };

  const result = await verifySentDelivery({
    session,
    sendResult: { mid: "sent-api", msid: 2 },
    userHtml: "<p>New reply</p>",
    replyTo: "2:original-api",
    targetMessage: { messageId: "<original@test>" },
    sleep: async () => {},
  });

  assert.equal(result.status, "OK");
  assert.equal(result.sentMid, "sent-api");
  assert.equal(result.sentServerMid, "2:sent-api");
  assert.equal(result.serverThread.sentMatch.matchedApiMid, "2:sent-api");
  assert.equal(result.serverThread.sentMatch.mode, "exact");
});

test("accepts a prefix-stripped sent mid only when the server candidate is unique", async () => {
  const session = {
    async readMessage() {
      return sentMessage({ mid: "sent-api" });
    },
    async getThreadMapDetailed() {
      return {
        map: new Map([
          ["2:original-api", { rootHmid: "<original@test>", rootApiMid: "2:original-api" }],
          ["3:sent-api", { rootHmid: "<original@test>", rootApiMid: "2:original-api" }],
        ]),
        details: [],
      };
    },
  };

  const result = await verifySentDelivery({
    session,
    sendResult: { mid: "sent-api" },
    userHtml: "<p>New reply</p>",
    replyTo: "2:original-api",
    targetMessage: { messageId: "<original@test>" },
    sleep: async () => {},
  });

  assert.equal(result.status, "OK");
  assert.equal(result.serverThread.sentMatch.matchedApiMid, "3:sent-api");
  assert.equal(result.serverThread.sentMatch.mode, "normalized_unique");
});

test("an ambiguous server thread mapping is reported but never downgrades a verified send", async () => {
  const session = {
    async readMessage() {
      return sentMessage({ mid: "sent-api" });
    },
    async getThreadMapDetailed() {
      return {
        map: new Map([
          ["2:original-api", { rootHmid: "<original@test>", rootApiMid: "2:original-api" }],
          ["1:sent-api", { rootHmid: "<original@test>", rootApiMid: "2:original-api" }],
          ["2:sent-api", { rootHmid: "<original@test>", rootApiMid: "2:original-api" }],
        ]),
        details: [],
      };
    },
  };

  const result = await verifySentDelivery({
    session,
    sendResult: { mid: "sent-api" },
    userHtml: "<p>New reply</p>",
    replyTo: "2:original-api",
    targetMessage: { messageId: "<original@test>" },
    sleep: async () => {},
  });

  // The delivery itself is proven by the readback; the ambiguous index only
  // stops it from being used as thread authority.
  assert.equal(result.status, "OK");
  assert.equal(result.threadIndexPending, true);
  assert.equal(result.serverThread.checked, true);
  assert.equal(result.serverThread.ok, false);
  assert.ok(result.serverThread.failures.includes("server_thread_member_ambiguous"));
  assert.equal(result.serverThread.sentMatch.ambiguous, true);
  assert.deepEqual(result.serverThread.sentMatch.candidates, ["1:sent-api", "2:sent-api"]);
});

test("reads the sent message once and checks the lagging thread index exactly once", async () => {
  let reads = 0;
  let threadReads = 0;
  const session = {
    async readMessage() {
      reads++;
      return sentMessage();
    },
    async getThreadMapDetailed() {
      threadReads++;
      return { map: new Map(), details: [] };
    },
  };

  const result = await verifySentDelivery({
    session,
    sendResult: { mid: "1:sent-api" },
    userHtml: "<p>New reply</p>",
    replyTo: "2:original-api",
    targetMessage: { messageId: "<original@test>" },
    sleep: async () => {},
  });

  assert.equal(result.status, "OK");
  assert.equal(result.attempts, 1);
  assert.equal(result.threadIndexPending, true);
  assert.equal(reads, 1);
  assert.equal(threadReads, 1);
});

test("an expired thread lookup keeps a reply verified by its body, quote and RFC headers", async () => {
  const controller = new AbortController();
  let lookupSignal;
  const result = await verifySentDelivery({
    session: {
      async readMessage(_mid, options) {
        assert.equal(options?.signal, controller.signal);
        assert.equal(options?.includeEmlFallback, true);
        return sentMessage();
      },
      async getThreadMapDetailed({ signal }) {
        assert.ok(signal);
        assert.notEqual(signal, controller.signal);
        lookupSignal = signal;
        await new Promise((_, reject) => {
          const guard = setTimeout(() => reject(new Error("thread lookup did not time out")), 1000);
          signal.addEventListener("abort", () => {
            clearTimeout(guard);
            reject(signal.reason);
          }, { once: true });
        });
      },
    },
    signal: controller.signal,
    threadTimeoutMs: 10,
    sendResult: { mid: "1:sent-api" },
    userHtml: "<p>New reply</p>",
    replyTo: "2:original-api",
    targetMessage: { messageId: "<original@test>" },
    sleep: async () => {},
  });

  assert.equal(lookupSignal?.aborted, true);
  assert.equal(result.status, "OK");
  assert.equal(result.threadIndexPending, true);
  assert.deepEqual(result.serverThread.failures, ["server_thread_timeout"]);
  assert.equal(result.attempts, 1);
});

test("composeVerifiedStatus requires both the verification and attachment gates", () => {
  const okVerification = { ok: true, failures: [], status: "OK" };
  const unverified = { ok: false, failures: ["server_thread_members_missing"], status: "SENT_UNVERIFIED" };
  const readyAttachments = { status: "ready", total: 1, materialized: 1, pending: [], errors: [] };
  const pendingAttachments = { status: "pending", total: 1, materialized: 0, pending: [{ filename: "a.pdf" }], errors: [] };

  const bothOk = composeVerifiedStatus({ verification: okVerification, attachmentMaterialization: readyAttachments });
  assert.equal(bothOk.status, "OK");
  assert.equal(bothOk.ok, true);
  assert.deepEqual(bothOk.failures, []);

  const attachmentsPending = composeVerifiedStatus({ verification: okVerification, attachmentMaterialization: pendingAttachments });
  assert.equal(attachmentsPending.status, "SENT_UNVERIFIED");
  assert.equal(attachmentsPending.ok, false);
  assert.deepEqual(attachmentsPending.failures, ["attachment_localization_pending"]);
});

test("composeVerifiedStatus keeps the real verification failure when attachments are ready", () => {
  const unverified = { ok: false, failures: ["server_thread_members_missing"], status: "SENT_UNVERIFIED" };
  const readyAttachments = { status: "ready", total: 1, materialized: 1, pending: [], errors: [] };

  const result = composeVerifiedStatus({ verification: unverified, attachmentMaterialization: readyAttachments });
  assert.equal(result.status, "SENT_UNVERIFIED");
  assert.equal(result.ok, false);
  assert.deepEqual(result.failures, ["server_thread_members_missing"]);
});

test("composeVerifiedStatus reports both gates when neither passed", () => {
  const unverified = { ok: false, failures: ["server_thread_members_missing"], status: "SENT_UNVERIFIED" };
  const pendingAttachments = { status: "pending", total: 1, materialized: 0, pending: [{ filename: "a.pdf" }], errors: [] };

  const result = composeVerifiedStatus({ verification: unverified, attachmentMaterialization: pendingAttachments });
  assert.equal(result.status, "SENT_UNVERIFIED");
  assert.equal(result.ok, false);
  assert.deepEqual(result.failures, ["server_thread_members_missing", "attachment_localization_pending"]);
});

test("readback retries a not-yet-indexed sent message but never delivers again", async () => {
  const session = sessionFor(sentMessage(), { delayed: 2 });
  const result = await verifySentDelivery({
    session,
    sendResult: { mid: "1:sent-api" },
    userHtml: "<p>New reply</p>",
    replyTo: "2:original-api",
    targetMessage: { messageId: "<original@test>" },
    sleep: async () => {},
  });
  assert.equal(result.status, "OK");
  assert.equal(result.attempts, 3);
  assert.equal(session.reads, 3);
});

test("a delivered message with a missing quote is SENT_UNVERIFIED", async () => {
  const result = await verifySentDelivery({
    session: sessionFor(sentMessage({ htmlBody: "<div>New reply</div>", textBody: "New reply" })),
    sendResult: { mid: "1:sent-api" },
    userHtml: "<p>New reply</p>",
    replyTo: "2:original-api",
    targetMessage: { messageId: "<original@test>" },
    sleep: async () => {},
  });
  assert.equal(result.status, "SENT_UNVERIFIED");
  assert.equal(result.ok, false);
  assert.ok(result.failures.includes("reference_quote_missing"));
});

test("persists the observed sent message while keeping incomplete verification unverified", async () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const result = await verifyAndPersistSentMessage({
    db,
    persistOnUnverified: true,
    session: sessionFor(sentMessage({
      htmlBody: "<div>New reply</div>",
      textBody: "New reply",
    })),
    sendResult: { mid: "1:sent-api" },
    userHtml: "<p>New reply</p>",
    replyTo: "2:original-api",
    targetMessage: { messageId: "<original@test>" },
    sleep: async () => {},
  });
  assert.equal(result.status, "SENT_UNVERIFIED");
  assert.equal(result.ok, false);
  assert.equal(result.persisted, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM emails WHERE message_id=?").get("<sent@test>").count, 1);
  db.close();
});

test("allows a historical nested ReferenceQuote inside the new server quote", async () => {
  const result = await verifySentDelivery({
    session: sessionFor(sentMessage({
      htmlBody: '<div>New reply</div><blockquote class="ReferenceQuote">forwarded message<blockquote class="ReferenceQuote">original message</blockquote></blockquote>',
      textBody: "New reply forwarded message original message",
    })),
    sendResult: { mid: "1:sent-api" },
    userHtml: "<p>New reply</p>",
    replyTo: "2:original-api",
    targetMessage: { messageId: "<original@test>" },
    sleep: async () => {},
  });
  assert.equal(result.status, "OK");
  assert.equal(result.ok, true);
  assert.equal(result.content.quoteCount, 2);
  assert.equal(result.content.topLevelQuoteCount, 1);
});

test("still rejects two sibling ReferenceQuote blocks", () => {
  const result = validateSentMessage({
    message: sentMessage({
      htmlBody: '<div>New reply</div><blockquote class="ReferenceQuote">first</blockquote><blockquote class="ReferenceQuote">second</blockquote>',
      textBody: "New reply first second",
    }),
    userHtml: "<p>New reply</p>",
    targetMessageId: "<original@test>",
    requireQuote: true,
  });
  assert.equal(result.ok, false);
  assert.ok(result.failures.includes("reference_quote_duplicate"));
});

test("accepts Coremail DOM normalization when the durable reply text is preserved", () => {
  const result = validateSentMessage({
    message: sentMessage({
      htmlBody: '<div><p>New</p><p>reply</p></div><blockquote class="ReferenceQuote">old</blockquote>',
      textBody: "New\nreply\nold",
    }),
    userHtml: "<p>New reply</p>",
    targetMessageId: "<original@test>",
    requireQuote: true,
  });
  assert.equal(result.ok, true);
});

test("does not accept user text found only inside the quoted history", () => {
  const result = validateSentMessage({
    message: sentMessage({
      htmlBody: '<blockquote class="ReferenceQuote"><p>New reply</p></blockquote>',
      textBody: "New reply",
    }),
    userHtml: "<p>New reply</p>",
    targetMessageId: "<original@test>",
    requireQuote: true,
  });
  assert.equal(result.ok, false);
  assert.ok(result.failures.includes("reply_content_missing"));
});

test("persists a verified reply whose quote contains nested historical mail", async () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const result = await verifyAndPersistSentMessage({
    db,
    session: sessionFor(sentMessage({
      htmlBody: '<div>New reply</div><blockquote class="ReferenceQuote">forwarded message<blockquote class="ReferenceQuote">original message</blockquote></blockquote>',
      textBody: "New reply forwarded message original message",
    })),
    sendResult: { mid: "1:sent-api" },
    userHtml: "<p>New reply</p>",
    replyTo: "2:original-api",
    targetMessage: { messageId: "<original@test>" },
    sleep: async () => {},
  });
  assert.equal(result.status, "OK");
  assert.equal(result.persisted, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM emails WHERE message_id=?").get("<sent@test>").count, 1);
  db.close();
});

test("an accepted send stays verified when Coremail's thread index has not caught up", async () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const result = await verifyAndPersistSentMessage({
    db,
    persistOnUnverified: true,
    session: sessionFor(sentMessage(), { thread: false }),
    sendResult: { mid: "1:sent-api" },
    userHtml: "<p>New reply</p>",
    replyTo: "2:original-api",
    targetMessage: { messageId: "<original@test>" },
    sleep: async () => {},
  });
  // Regression guard for the 2026-09-16 incident: a real forward was accepted,
  // readable and header-verified while getThreadMapDetailed stayed empty for
  // more than 40 minutes, and was reported as SENT_UNVERIFIED.
  assert.equal(result.status, "OK");
  assert.equal(result.ok, true);
  assert.equal(result.threadIndexPending, true);
  assert.equal(result.persisted, true);
  const row = db.prepare("SELECT thread_id, thread_source FROM emails WHERE message_id=?").get("<sent@test>");
  assert.deepEqual({ ...row }, { thread_id: "<original@test>", thread_source: "provisional" });
  db.close();
});

test("an unconfirmed server thread mapping never rewrites local thread identity", async () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const session = {
    async readMessage() {
      return sentMessage();
    },
    // The server currently groups the two messages under different roots, so
    // the mapping must not be applied even though the send itself succeeded.
    async getThreadMapDetailed() {
      return {
        map: new Map([
          ["2:original-api", { rootHmid: "<original@test>", rootApiMid: "2:original-api" }],
          ["1:sent-api", { rootHmid: "<elsewhere@test>", rootApiMid: "1:sent-api" }],
        ]),
        details: [],
      };
    },
  };

  const result = await verifyAndPersistSentMessage({
    db,
    session,
    sendResult: { mid: "1:sent-api" },
    userHtml: "<p>New reply</p>",
    replyTo: "2:original-api",
    targetMessage: { messageId: "<original@test>" },
    sleep: async () => {},
  });

  assert.equal(result.status, "OK");
  assert.equal(result.threadIndexPending, true);
  assert.ok(result.serverThread.failures.includes("server_thread_root_mismatch"));
  assert.equal(result.serverThread.rootHmid, "<original@test>");
  assert.equal(result.serverThread.sentRootHmid, "<elsewhere@test>");
  const row = db.prepare("SELECT thread_id, thread_source, thread_root_api_mid FROM emails WHERE message_id=?").get("<sent@test>");
  assert.deepEqual({ ...row }, {
    thread_id: "<original@test>",
    thread_source: "provisional",
    thread_root_api_mid: null,
  });
  db.close();
});

test("verified sent mail is persisted once with the server root", async () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const target = sentMessage({
    mid: "2:original-api",
    messageId: "<original@test>",
    subject: "Topic",
    from: "Other <other@test>",
    fromAddr: "other@test",
    fromName: "Other",
    inReplyTo: null,
    references: null,
    threadId: "<old-root@test>",
    threadSource: "provisional",
    htmlBody: "<div>Original</div>",
    textBody: "Original",
  });
  prepareUpsertEmail(db)(buildEmailRecord(target, {
    message_id: target.messageId,
    source: "webui",
    direction: "inbound",
    batchId: "target",
  }));
  const result = await verifyAndPersistSentMessage({
    db,
    session: sessionFor(sentMessage()),
    sendResult: { mid: "1:sent-api" },
    userHtml: "<p>New reply</p>",
    replyTo: "2:original-api",
    targetMessage: { messageId: "<original@test>" },
    sleep: async () => {},
  });
  assert.equal(result.status, "OK");
  assert.equal(result.persisted, true);
  const row = db.prepare("SELECT direction, thread_id, thread_source, api_mid FROM emails WHERE message_id=?").get("<sent@test>");
  assert.deepEqual({ direction: row.direction, thread_id: row.thread_id, thread_source: row.thread_source, api_mid: row.api_mid }, {
    direction: "outbound",
    thread_id: "<original@test>",
    thread_source: "server",
    api_mid: "1:sent-api",
  });
  const targetRow = db.prepare("SELECT thread_id, thread_source, thread_root_api_mid FROM emails WHERE message_id=?").get("<original@test>");
  assert.deepEqual({ ...targetRow }, {
    thread_id: "<original@test>",
    thread_source: "server",
    thread_root_api_mid: "2:original-api",
  });
  db.close();
});

function inboundTarget(over = {}) {
  const message = sentMessage({
    mid: "2:original-api",
    messageId: "<original@test>",
    subject: "Topic",
    from: "Other <other@test>",
    fromAddr: "other@test",
    fromName: "Other",
    to: ["Me <me@test>"],
    inReplyTo: null,
    references: null,
    threadId: "<original@test>",
    threadSource: "provisional",
    htmlBody: "<div>Original</div>",
    textBody: "Original",
    flags: { read: false },
    ...over,
  });
  return buildEmailRecord(message, {
    message_id: message.messageId,
    source: "webui",
    direction: "inbound",
    batchId: "target",
  });
}

test("markReplyTargetSettled marks the replied-to inbound row read and handled", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  prepareUpsertEmail(db)(inboundTarget());
  const emailId = db.prepare("SELECT id FROM emails WHERE api_mid=?").get("2:original-api").id;
  db.prepare("INSERT INTO action_items (email_id, description, status) VALUES (?, 'Follow up beyond reply', 'pending')").run(emailId);
  const result = markReplyTargetSettled(db, { replyTo: "2:original-api" });
  assert.deepEqual(result, { emailId, readUpdated: 1, triageUpdated: 1, ambiguous: false, relatedPendingCount: 1 });
  assert.deepEqual({ ...db.prepare("SELECT is_read, local_read_override FROM emails WHERE id=?").get(emailId) }, {
    is_read: 1,
    local_read_override: 1,
  });
  assert.deepEqual({ ...db.prepare("SELECT state, version, snoozed_until FROM email_triage WHERE email_id=?").get(emailId) }, {
    state: "handled",
    version: 1,
    snoozed_until: null,
  });
  assert.equal(db.prepare("SELECT status FROM action_items WHERE email_id=?").get(emailId).status, "pending");
  db.close();
});

test("countPendingActions counts only the source mail's pending actions", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  prepareUpsertEmail(db)(inboundTarget());
  const emailId = db.prepare("SELECT id FROM emails WHERE api_mid=?").get("2:original-api").id;
  db.prepare("INSERT INTO action_items (email_id, description, status) VALUES (?, 'Still open', 'pending')").run(emailId);
  db.prepare("INSERT INTO action_items (email_id, description, status) VALUES (?, 'Already closed', 'done')").run(emailId);
  assert.equal(countPendingActions(db, emailId), 1);
  assert.equal(countPendingActions(db, emailId + 999), 0);
  assert.equal(countPendingActions(db, null), 0);
  assert.equal(countPendingActions(null, emailId), 0);
  db.close();
});

test("markReplyTargetSettled resolves a prefixed api_mid against its bare stored alias", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  prepareUpsertEmail(db)(inboundTarget({ mid: "original-api" }));
  const result = markReplyTargetSettled(db, { replyTo: "2:original-api" });
  assert.equal(result.ambiguous, false);
  assert.equal(result.readUpdated, 1);
  assert.equal(result.triageUpdated, 1);
  db.close();
});

test("markReplyTargetSettled is idempotent once the reply target is handled", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  prepareUpsertEmail(db)(inboundTarget());
  const emailId = db.prepare("SELECT id FROM emails WHERE api_mid=?").get("2:original-api").id;
  markReplyTargetSettled(db, { replyTo: "2:original-api" });
  const second = markReplyTargetSettled(db, { replyTo: "2:original-api" });
  assert.deepEqual(second, { emailId, readUpdated: 0, triageUpdated: 0, ambiguous: false, relatedPendingCount: 0 });
  assert.equal(db.prepare("SELECT version FROM email_triage WHERE email_id=?").get(emailId).version, 1);
  db.close();
});

test("markReplyTargetSettled returns null and writes nothing when no inbound row matches", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  const result = markReplyTargetSettled(db, { replyTo: "2:missing-api" });
  assert.deepEqual(result, { emailId: null, readUpdated: 0, triageUpdated: 0, ambiguous: false, relatedPendingCount: 0 });
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM email_triage").get().count, 0);
  db.close();
});

test("markReplyTargetSettled never matches an outbound sent row", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  prepareUpsertEmail(db, { forceDirection: "outbound" })(buildEmailRecord(sentMessage(), {
    message_id: "<sent@test>",
    source: "sent",
    direction: "outbound",
    batchId: "sent",
    isRead: 0,
  }));
  const result = markReplyTargetSettled(db, { replyTo: "1:sent-api" });
  assert.deepEqual(result, { emailId: null, readUpdated: 0, triageUpdated: 0, ambiguous: false, relatedPendingCount: 0 });
  assert.equal(db.prepare("SELECT is_read FROM emails WHERE api_mid=?").get("1:sent-api").is_read, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM email_triage").get().count, 0);
  db.close();
});

test("markReplyTargetSettled picks the lowest id and reports ambiguity on duplicate matches", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  prepareUpsertEmail(db)(inboundTarget());
  prepareUpsertEmail(db)(inboundTarget({ mid: "original-api", messageId: "<original-two@test>" }));
  const firstId = db.prepare("SELECT id FROM emails WHERE api_mid=?").get("2:original-api").id;
  const secondId = db.prepare("SELECT id FROM emails WHERE api_mid=?").get("original-api").id;
  const result = markReplyTargetSettled(db, { replyTo: "2:original-api" });
  assert.equal(result.ambiguous, true);
  assert.equal(result.emailId, Math.min(firstId, secondId));
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM email_triage").get().count, 1);
  db.close();
});

test("markReplyTargetSettled tolerates empty input", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  assert.deepEqual(markReplyTargetSettled(db, {}), { emailId: null, readUpdated: 0, triageUpdated: 0, ambiguous: false, relatedPendingCount: 0 });
  assert.deepEqual(markReplyTargetSettled(db, { replyTo: "   " }), { emailId: null, readUpdated: 0, triageUpdated: 0, ambiguous: false, relatedPendingCount: 0 });
  assert.deepEqual(markReplyTargetSettled(null, { replyTo: "2:original-api" }), { emailId: null, readUpdated: 0, triageUpdated: 0, ambiguous: false, relatedPendingCount: 0 });
  db.close();
});

test("markReplyTargetSettled matches a bare replyTo against a prefixed stored api_mid", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  prepareUpsertEmail(db)(inboundTarget());
  const emailId = db.prepare("SELECT id FROM emails WHERE api_mid=?").get("2:original-api").id;
  const result = markReplyTargetSettled(db, { replyTo: "original-api" });
  assert.deepEqual(result, { emailId, readUpdated: 1, triageUpdated: 1, ambiguous: false, relatedPendingCount: 0 });
  assert.deepEqual({ ...db.prepare("SELECT is_read, local_read_override FROM emails WHERE id=?").get(emailId) }, {
    is_read: 1,
    local_read_override: 1,
  });
  db.close();
});

test("markReplyTargetSettled warns exactly once when the match is ambiguous", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  prepareUpsertEmail(db)(inboundTarget());
  prepareUpsertEmail(db)(inboundTarget({ mid: "original-api", messageId: "<original-two@test>" }));
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args); };
  try {
    const result = markReplyTargetSettled(db, { replyTo: "2:original-api" });
    assert.equal(result.ambiguous, true);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warnings.length, 1);
  db.close();
});

test("settleReplyTargetAfterSend marks and bumps once, then is a no-op", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  prepareUpsertEmail(db)(inboundTarget());
  const emailId = db.prepare("SELECT id FROM emails WHERE api_mid=?").get("2:original-api").id;
  const before = getWebuiDataVersion(db);

  const first = settleReplyTargetAfterSend(db, { replyTo: "2:original-api" });
  assert.deepEqual(first, { emailId, readUpdated: 1, triageUpdated: 1, ambiguous: false, relatedPendingCount: 0 });
  assert.equal(getWebuiDataVersion(db), before + 1);

  const afterFirst = getWebuiDataVersion(db);
  const second = settleReplyTargetAfterSend(db, { replyTo: "2:original-api" });
  assert.deepEqual(second, { emailId, readUpdated: 0, triageUpdated: 0, ambiguous: false, relatedPendingCount: 0 });
  assert.equal(getWebuiDataVersion(db), afterFirst);

  assert.deepEqual(settleReplyTargetAfterSend(null, { replyTo: "2:original-api" }), { emailId: null, readUpdated: 0, triageUpdated: 0, ambiguous: false, relatedPendingCount: 0 });
  assert.deepEqual(settleReplyTargetAfterSend(db, {}), { emailId: null, readUpdated: 0, triageUpdated: 0, ambiguous: false, relatedPendingCount: 0 });
  db.close();
});

test("verifyAndPersistSentMessage settles the reply target when the sent message is never observable", async () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  prepareUpsertEmail(db)(inboundTarget());
  const emailId = db.prepare("SELECT id FROM emails WHERE api_mid=?").get("2:original-api").id;
  const session = {
    async readMessage() {
      throw new Error("sent message not indexed");
    },
  };

  const result = await verifyAndPersistSentMessage({
    db,
    persistOnUnverified: true,
    markReplyTarget: true,
    session,
    sendResult: { mid: "1:sent-api" },
    userHtml: "<p>New reply</p>",
    replyTo: "2:original-api",
    targetMessage: { messageId: "<original@test>" },
    sleep: async () => {},
  });

  assert.equal(result.status, "SENT_UNVERIFIED");
  assert.equal(result.persisted, undefined);
  assert.deepEqual({ ...db.prepare("SELECT is_read, local_read_override FROM emails WHERE id=?").get(emailId) }, {
    is_read: 1,
    local_read_override: 1,
  });
  assert.equal(db.prepare("SELECT state FROM email_triage WHERE email_id=?").get(emailId).state, "handled");
  db.close();
});

test("persistObservedSentMessage settles the reply target only when instructed", () => {
  const db = createDatabase(":memory:");
  initSchema(db);
  prepareUpsertEmail(db)(inboundTarget());
  const emailId = db.prepare("SELECT id FROM emails WHERE api_mid=?").get("2:original-api").id;
  persistObservedSentMessage(db, {
    message: sentMessage(),
    serverThread: { rootHmid: "<original@test>", rootApiMid: "2:original-api" },
    serverApiMids: ["2:original-api"],
    replyTo: "2:original-api",
    markReplyTarget: false,
  });
  assert.equal(db.prepare("SELECT state FROM email_triage WHERE email_id=?").get(emailId), undefined);
  const marked = persistObservedSentMessage(db, {
    message: sentMessage({ messageId: "<sent-two@test>", mid: "3:sent-api" }),
    serverThread: { rootHmid: "<original@test>", rootApiMid: "2:original-api" },
    serverApiMids: ["2:original-api"],
    replyTo: "2:original-api",
    markReplyTarget: true,
  });
  assert.equal(marked.replyTarget.emailId, emailId);
  assert.equal(db.prepare("SELECT state FROM email_triage WHERE email_id=?").get(emailId).state, "handled");
  db.close();
});

test("verifyServerThread bounds thread map lookup and prioritizes Sent folder", async () => {
  let seenOpts = null;
  const result = await verifyServerThread({
    session: {
      async getThreadMapDetailed(opts) {
        seenOpts = opts;
        return {
          map: new Map([
            ["2:original-api", { rootHmid: "<original@test>", rootApiMid: "2:original-api" }],
            ["3:sent-api", { rootHmid: "<original@test>", rootApiMid: "2:original-api" }],
          ]),
          details: [],
        };
      },
    },
    targetApiMid: "2:original-api",
    sentApiMid: ["3:sent-api", "sent-api"],
  });

  assert.equal(result.ok, true);
  assert.deepEqual(seenOpts, {
    fids: [3, 1],
    maxPages: 1,
    limit: 30,
    concurrency: 8,
    targetMidGroups: [
      ["2:original-api", "original-api"],
      ["3:sent-api", "sent-api"],
    ],
  });
});

test("accepts Coremail normalization of invisible entities, bare less-than text, and MSO comments", () => {
  const preheader = '<div style="display:none">完整简报详见附件&#847;&zwnj;&#847;&zwnj;</div>';
  const body = "<div>占智能体 <0.1%</div><!--[if mso]><table><tr><td>outlook only</td></tr></table><![endif]--><div>正文结论保持不变</div>";
  const userHtml = `<style>.x{color:#000}</style>${preheader}${body}`;
  const readbackHtml = '<style>.x{color:#000}</style><div style="display:none">完整简报详见附件͏\u200c͏\u200c</div><div>占智能体 &lt;0.1%</div><div>正文结论保持不变</div>';

  const result = validateSentMessage({
    message: sentMessage({ htmlBody: readbackHtml }),
    userHtml,
  });

  assert.equal(result.ok, true, JSON.stringify(result.failures));
  assert.deepEqual(result.failures, []);
  assert.equal(canonicalHtmlText(userHtml), canonicalHtmlText(readbackHtml));
});

test("rejects readback that is genuinely missing authored content after normalization", () => {
  const result = validateSentMessage({
    message: sentMessage({ htmlBody: "<div>占智能体 &lt;0.1%</div><div>只有一半内容</div>" }),
    userHtml: "<div>占智能体 <0.1%</div><div>正文结论保持不变</div>",
  });
  assert.equal(result.ok, false);
  assert.ok(result.failures.includes("reply_content_missing"));
});

test("write-side repair escapes bare less-than text without touching tags or comments", () => {
  const html = '<p>占比 <0.1%</p><!--[if mso]><table><tr><td>outlook</td></tr></table><![endif]--><a href="/x?a=1&b=2">链接</a>';
  assert.equal(
    normalizeAuthoredHtml(html),
    '<p>占比 &lt;0.1%</p><!--[if mso]><table><tr><td>outlook</td></tr></table><![endif]--><a href="/x?a=1&b=2">链接</a>',
  );
  assert.equal(normalizeAuthoredHtml(normalizeAuthoredHtml(html)), normalizeAuthoredHtml(html));
});
