import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildEmailRecord, prepareUpsertEmail } from "../src/db/index.js";
import { createMailDraftApprovalService } from "../src/services/mail-draft-approval.js";
import { createMailDraftDeliveryService, deliveryWarnings } from "../src/services/mail-draft-delivery.js";
import { createMailDraftService } from "../src/services/mail-draft-service.js";
import { verifyAndPersistSentMessage } from "../src/services/send-verification.js";
import { newPublicId } from "../src/workspace/ids.js";
import { WorkspaceError } from "../src/workspace/errors.js";
import { createResourceTestDb, insertObjectResource } from "./helpers/v2-resource-fixtures.js";

process.env.ZYMAIL_POLICY_TEST = "1";

const BASE_TIME = Date.parse("2026-09-05T08:00:00.000Z");
const HASH = (letter) => `sha256:${letter.repeat(64)}`;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "zy-mail-draft-delivery-"));
  const db = createResourceTestDb();
  let now = BASE_TIME;
  const clock = () => new Date(now);
  const draftService = createMailDraftService({ db, clock });
  const approvalService = createMailDraftApprovalService({
    db,
    clock,
    approvalStorePath: join(root, "approval-tokens.json"),
  });
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { db, root, draftService, approvalService, clock };
}

function draftRequest(overrides = {}) {
  return {
    request_id: newPublicId("req"),
    actor: "local_user",
    to: ["recipient@example.test"],
    cc: [],
    bcc: [],
    subject: "Quarterly review",
    html_body: "<p>Review this private body.</p>",
    ...overrides,
  };
}

function createManagedAttachment(db, {
  filename = "report.pdf",
  size = 42,
  contentHash = HASH("a"),
  mediaType = "application/pdf",
} = {}) {
  const resourceId = newPublicId("rs");
  const now = new Date(BASE_TIME).toISOString();
  insertObjectResource(db, {
    resource_id: resourceId,
    object_hash: contentHash,
    media_type: mediaType,
    size_bytes: size,
    created_at: now,
  });
  const emailResult = db.prepare("INSERT INTO emails (subject) VALUES (?)").run("Attachment source");
  const emailId = Number(emailResult.lastInsertRowid);
  db.prepare(`INSERT INTO attachments
    (email_id, filename, mime_type, size, resource_id, object_hash)
    VALUES (?, ?, ?, ?, ?, ?)`).run(emailId, filename, mediaType, size, resourceId, contentHash);
  return {
    resource_id: resourceId,
    filename,
    media_type: mediaType,
    size,
    content_hash: contentHash,
  };
}

async function approvedDraft(fixtureValue, overrides = {}) {
  const created = await fixtureValue.draftService.createDraft(draftRequest(overrides));
  const preview = fixtureValue.approvalService.preview({ draft_id: created.draft_id, actor: "local_user" });
  return { created, preview };
}

function insertInboundTarget(db, { apiMid = "target-api-mid", messageId = "<target@example.test>" } = {}) {
  prepareUpsertEmail(db)(buildEmailRecord({
    mid: apiMid,
    messageId,
    subject: "Original",
    from: "Other <other@example.test>",
    fromAddr: "other@example.test",
    fromName: "Other",
    to: ["Me <me@example.test>"],
    cc: [],
    date: "2026-09-04T08:00:00+08:00",
    htmlBody: "<p>Original body.</p>",
    textBody: "Original body.",
    threadId: messageId,
    threadSource: "provisional",
    flags: { read: false },
    attachments: [],
  }, {
    message_id: messageId,
    source: "webui",
    direction: "inbound",
    batchId: "target",
  }));
  return db.prepare("SELECT id FROM emails WHERE api_mid = ?").get(apiMid).id;
}

function replySession({ targetMessageId = "<target@example.test>" } = {}) {
  return {
    async init() {},
    async readMessage(mid) {
      if (mid === "target-api-mid") {
        return { mid, messageId: targetMessageId, subject: "Original" };
      }
      return {
        mid,
        messageId: "<sent@example.test>",
        subject: "Re: Quarterly review",
        from: "Me <me@example.test>",
        fromAddr: "me@example.test",
        fromName: "Me",
        to: ["recipient@example.test"],
        cc: [],
        date: "2026-09-05T08:10:00+08:00",
        htmlBody: '<p>Review this private body.</p><blockquote class="ReferenceQuote">Original body.</blockquote>',
        textBody: "Review this private body. Original body.",
        inReplyTo: targetMessageId,
        references: targetMessageId,
        flags: { read: true },
        attachments: [],
      };
    },
    async sendMail() {
      return { mid: "reply-api-mid" };
    },
    async getThreadMapDetailed() {
      return {
        map: new Map([
          ["target-api-mid", { rootHmid: targetMessageId, rootApiMid: "target-api-mid" }],
          ["reply-api-mid", { rootHmid: targetMessageId, rootApiMid: "target-api-mid" }],
        ]),
        details: [],
      };
    },
  };
}

function sentVerification({ apiMid = "sent-api-mid", messageId = "<sent@example.test>", attachments = [] } = {}) {
  return {
    ok: true,
    status: "OK",
    sentMid: apiMid,
    sentServerMid: apiMid,
    attempts: 1,
    message: { mid: apiMid, messageId, htmlBody: "<p>Review this private body.</p>", attachments },
    persisted: true,
    persistence: { emailId: 1 },
  };
}

function eventTypes(db, draftId) {
  return db.prepare("SELECT event_type FROM mail_draft_events WHERE draft_id = ? ORDER BY rowid").all(draftId)
    .map((row) => row.event_type);
}

function eventPayloads(db, draftId, eventType) {
  return db.prepare("SELECT event_type, payload_json FROM mail_draft_events WHERE draft_id = ? ORDER BY rowid")
    .all(draftId)
    .filter((row) => (eventType ? row.event_type === eventType : true))
    .map((row) => ({ event_type: row.event_type, payload: JSON.parse(row.payload_json || "{}") }));
}

test("new mail confirms, claims, sends once, verifies, and returns a safe result", async (t) => {
  const fixtureValue = fixture(t);
  const { db, draftService, approvalService, preview } = {
    ...fixtureValue,
    ...(await approvedDraft(fixtureValue)),
  };
  const token = preview.approval_token;
  const sessions = [];
  const sentRequests = [];
  const service = createMailDraftDeliveryService({
    db,
    approvalService,
    sessionFactory: () => {
      const session = {
        initCalls: 0,
        async init() { this.initCalls += 1; },
        async sendMail(request) {
          sentRequests.push(request);
          return { mid: "sent-api-mid", msid: "1" };
        },
      };
      sessions.push(session);
      return session;
    },
    verifyAndPersist: async (options) => {
      assert.equal(options.db, db);
      assert.equal(options.userHtml, "<p>Review this private body.</p>");
      assert.equal(options.replyTo, null);
      assert.equal(options.targetMessage, undefined);
      return sentVerification();
    },
  });

  const result = await service.confirmAndSend({
    draft_id: preview.draft_id,
    actor: "local_user",
    approval_token: token,
  });

  assert.equal(result.status, "sent");
  assert.equal(result.draft_id, preview.draft_id);
  assert.equal(result.revision_id, preview.revision_id);
  assert.equal(result.sent_api_mid, "sent-api-mid");
  assert.equal(result.sent_rfc_message_id, "<sent@example.test>");
  assert.equal(result.verification.ok, true);
  assert.equal(result.attachment_materialization.status, "ready");
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].initCalls, 1);
  assert.equal(sentRequests.length, 1);
  assert.deepEqual(sentRequests[0], {
    to: ["recipient@example.test"],
    cc: [],
    bcc: [],
    subject: "Quarterly review",
    html: "<p>Review this private body.</p>",
    attachments: [],
  });
  assert.equal(db.prepare("SELECT status FROM mail_drafts WHERE draft_id = ?").get(preview.draft_id).status, "sent");
  assert.deepEqual(eventTypes(db, preview.draft_id), [
    "created", "approval_requested", "approval_confirmed", "sending", "sent",
  ]);

  const safe = JSON.stringify(result);
  assert.doesNotMatch(safe, /zat_v1_|Review this private body|recipient@example\.test|path|token/i);
  assert.equal(Object.hasOwn(result, "send_request"), false);
  assert.equal(Object.hasOwn(result, "approval_token"), false);
});

test("delivery accepts the preview approval handle as a confirmation credential", async (t) => {
  const fixtureValue = fixture(t);
  const { db, approvalService, preview } = { ...fixtureValue, ...(await approvedDraft(fixtureValue)) };
  assert.match(preview.approval_handle, /^zah_v1_/);
  const sentRequests = [];
  const service = createMailDraftDeliveryService({
    db,
    approvalService,
    sessionFactory: () => ({
      async init() {},
      async sendMail(request) {
        sentRequests.push(request);
        return { mid: "sent-api-mid", msid: "1" };
      },
    }),
    verifyAndPersist: async () => sentVerification(),
  });

  const result = await service.confirmAndSend({
    draft_id: preview.draft_id,
    actor: "local_user",
    approval_handle: preview.approval_handle,
  });

  assert.equal(result.status, "sent");
  assert.equal(result.draft_id, preview.draft_id);
  assert.equal(result.sent_api_mid, "sent-api-mid");
  assert.equal(sentRequests.length, 1);
  assert.deepEqual(eventTypes(db, preview.draft_id), [
    "created", "approval_requested", "approval_confirmed", "sending", "sent",
  ]);
  const safe = JSON.stringify(result);
  assert.doesNotMatch(safe, /zah_v1_|zat_v1_/);
});

test("delivery refuses a draft whose subject left the target thread", async (t) => {
  const fixtureValue = fixture(t);
  const { db, approvalService } = fixtureValue;
  insertInboundTarget(db);
  const { preview } = await approvedDraft(fixtureValue, {
    subject: "Re: Original",
    mode: "reply",
    reply_to_api_mid: "target-api-mid",
  });
  // The target is renamed after approval.  A draft written by another surface,
  // or before the creation-time refusal existed, can reach delivery like this.
  db.prepare("UPDATE emails SET subject = ? WHERE api_mid = ?").run("Renamed upstream", "target-api-mid");
  let delivered = 0;
  const service = createMailDraftDeliveryService({
    db,
    approvalService,
    sessionFactory: () => ({
      async init() {},
      async readMessage(mid) {
        return { mid, messageId: "<target@example.test>", subject: "Renamed upstream" };
      },
      async sendMail() {
        delivered += 1;
        return { mid: "sent-api-mid", msid: "1" };
      },
    }),
    verifyAndPersist: async () => sentVerification(),
  });

  await assert.rejects(
    () => service.confirmAndSend({
      draft_id: preview.draft_id,
      actor: "local_user",
      approval_handle: preview.approval_handle,
    }),
    (error) => error?.code === "SUBJECT_BREAKS_THREAD" && /mode: "new"/.test(error.message),
  );
  assert.equal(delivered, 0, "a thread-breaking subject must never reach the server");
});

test("delivery judges the subject against the target it read from the server", async (t) => {
  const fixtureValue = fixture(t);
  const { db, approvalService } = fixtureValue;
  // The target is not in the local database, so creation cannot judge the
  // subject; the delivery read of the target is the only evidence available.
  const { preview } = await approvedDraft(fixtureValue, {
    subject: "【催办】Original",
    mode: "reply",
    reply_to_api_mid: "unsynced-api-mid",
  });
  let delivered = 0;
  const service = createMailDraftDeliveryService({
    db,
    approvalService,
    sessionFactory: () => ({
      async init() {},
      async readMessage(mid) {
        return { mid, messageId: "<target@example.test>", subject: "Original" };
      },
      async sendMail() {
        delivered += 1;
        return { mid: "sent-api-mid", msid: "1" };
      },
    }),
    verifyAndPersist: async () => sentVerification(),
  });

  await assert.rejects(
    () => service.confirmAndSend({
      draft_id: preview.draft_id,
      actor: "local_user",
      approval_handle: preview.approval_handle,
    }),
    (error) => error?.code === "SUBJECT_BREAKS_THREAD",
  );
  assert.equal(delivered, 0);
});

test("delivery input requires exactly one confirmation credential", async (t) => {
  const fixtureValue = fixture(t);
  const { db, approvalService, preview } = { ...fixtureValue, ...(await approvedDraft(fixtureValue)) };
  const service = createMailDraftDeliveryService({ db, approvalService });

  const cases = [
    { draft_id: preview.draft_id, actor: "local_user" },
    {
      draft_id: preview.draft_id,
      actor: "local_user",
      approval_token: preview.approval_token,
      approval_handle: preview.approval_handle,
    },
  ];
  for (const input of cases) {
    await assert.rejects(
      service.confirmAndSend(input),
      (error) => error instanceof WorkspaceError && error.code === "DRAFT_DELIVERY_INPUT_INVALID",
    );
  }
});

test("reply reads and binds the target identity before passing replyTo to send", async (t) => {
  const fixtureValue = fixture(t);
  const { created, preview } = await approvedDraft(fixtureValue, {
    subject: "Re: Original",
    mode: "reply",
    reply_to_api_mid: "target-api-mid",
    reply_target_rfc_message_id: "<target@example.test>",
  });
  const calls = { read: [], send: [], verify: [] };
  const session = {
    async init() {},
    async readMessage(mid) {
      calls.read.push(mid);
      return { mid, messageId: "<target@example.test>", subject: "Original" };
    },
    async sendMail(request) {
      calls.send.push(request);
      return { mid: "reply-api-mid" };
    },
  };
  const service = createMailDraftDeliveryService({
    db: fixtureValue.db,
    approvalService: fixtureValue.approvalService,
    sessionFactory: () => session,
    verifyAndPersist: async (options) => {
      calls.verify.push(options);
      return sentVerification({ apiMid: "reply-api-mid" });
    },
  });

  const result = await service.confirmAndSend({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: preview.approval_token,
  });

  assert.equal(result.status, "sent");
  assert.deepEqual(calls.read, ["target-api-mid"]);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].replyTo, "target-api-mid");
  assert.equal(calls.verify.length, 1);
  assert.equal(calls.verify[0].replyTo, "target-api-mid");
  assert.equal(calls.verify[0].targetMessage.messageId, "<target@example.test>");
});

test("reply target RFC drift records failed without attempting send", async (t) => {
  const fixtureValue = fixture(t);
  const { created, preview } = await approvedDraft(fixtureValue, {
    mode: "threaded-forward",
    reply_to_api_mid: "target-api-mid",
    reply_target_rfc_message_id: "<saved@example.test>",
  });
  let sends = 0;
  const service = createMailDraftDeliveryService({
    db: fixtureValue.db,
    approvalService: fixtureValue.approvalService,
    sessionFactory: () => ({
      async init() {},
      async readMessage() { return { messageId: "<current@example.test>" }; },
      async sendMail() { sends += 1; return { mid: "must-not-send" }; },
    }),
    verifyAndPersist: async () => { throw new Error("must not verify"); },
  });

  const result = await service.confirmAndSend({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: preview.approval_token,
  });

  assert.equal(result.status, "failed");
  assert.equal(result.last_error_code, "DRAFT_DELIVERY_REPLY_TARGET_CHANGED");
  assert.equal(sends, 0);
  assert.equal(fixtureValue.db.prepare("SELECT status FROM mail_drafts WHERE draft_id = ?").get(created.draft_id).status, "failed");
});

test("managed descriptors are staged and cleaned, while incomplete localization stays unverified", async (t) => {
  const fixtureValue = fixture(t);
  const attachment = createManagedAttachment(fixtureValue.db);
  const { created, preview } = await approvedDraft(fixtureValue, { attachments: [attachment.resource_id] });
  const stagePath = join(fixtureValue.root, "private-stage", "report.pdf");
  let stageCalls = 0;
  let cleanupCalls = 0;
  let finalizeCalls = 0;
  let sentRequest;
  const service = createMailDraftDeliveryService({
    db: fixtureValue.db,
    approvalService: fixtureValue.approvalService,
    objectStore: { open: async () => { throw new Error("object store must be hidden by fake stage"); } },
    stageAttachments: async ({ db, attachments, objectStore }) => {
      stageCalls += 1;
      assert.equal(db, fixtureValue.db);
      assert.equal(objectStore.open instanceof Function, true);
      assert.equal(attachments[0].resource_id, attachment.resource_id);
      return {
        stageDir: join(fixtureValue.root, "private-stage"),
        attachments: [stagePath],
        manifest: [{ index: 0, filename: "report.pdf", path: stagePath, bytes: 42 }],
      };
    },
    cleanupStage: (stageDir) => {
      cleanupCalls += 1;
      assert.equal(stageDir, join(fixtureValue.root, "private-stage"));
    },
    sessionFactory: () => ({
      async init() {},
      async sendMail(request) {
        sentRequest = request;
        return { mid: "sent-with-attachment", uploadedAttachments: [{ id: "upload-1", sourceIndex: 0 }] };
      },
    }),
    verifyAndPersist: async () => sentVerification({
      apiMid: "sent-with-attachment",
      attachments: [{ id: "upload-1", filename: "report.pdf", contentLength: 42 }],
    }),
    finalizeAttachments: async (options) => {
      finalizeCalls += 1;
      assert.equal(options.sources[0].path, stagePath);
      assert.equal(options.uploadedAttachments[0].sourceIndex, 0);
      return { status: "pending", total: 1, pending: [{ filename: "report.pdf" }], errors: [] };
    },
  });

  const result = await service.confirmAndSend({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: preview.approval_token,
  });

  assert.equal(result.status, "sent_unverified");
  assert.equal(result.last_error_code, "DRAFT_DELIVERY_ATTACHMENTS_UNVERIFIED");
  assert.equal(stageCalls, 1);
  assert.equal(cleanupCalls, 1);
  assert.equal(finalizeCalls, 1);
  assert.deepEqual(sentRequest.attachments, [stagePath]);
  assert.doesNotMatch(JSON.stringify(result), /private-stage|report\.pdf|recipient@example\.test|Review this private body/i);
  assert.equal(fixtureValue.db.prepare("SELECT status FROM mail_drafts WHERE draft_id = ?").get(created.draft_id).status, "sent_unverified");
});

test("an unverified send persists why its attachments never materialized", async (t) => {
  const fixtureValue = fixture(t);
  const attachment = createManagedAttachment(fixtureValue.db);
  const { created, preview } = await approvedDraft(fixtureValue, { attachments: [attachment.resource_id] });
  const stagePath = join(fixtureValue.root, "private-stage", "report.pdf");
  const service = createMailDraftDeliveryService({
    db: fixtureValue.db,
    approvalService: fixtureValue.approvalService,
    stageAttachments: async () => ({
      stageDir: join(fixtureValue.root, "private-stage"),
      attachments: [stagePath],
      manifest: [{ index: 0, filename: "report.pdf", path: stagePath, bytes: 42 }],
    }),
    cleanupStage: () => {},
    sessionFactory: () => ({
      async init() {},
      async sendMail() {
        return { mid: "sent-with-attachment", uploadedAttachments: [{ id: "upload-1", sourceIndex: 0 }] };
      },
    }),
    verifyAndPersist: async () => sentVerification({
      apiMid: "sent-with-attachment",
      attachments: [{ id: "upload-1", filename: "report.pdf", contentLength: 42 }],
    }),
    finalizeAttachments: async () => ({
      status: "pending",
      total: 1,
      materialized: 0,
      pending: [{ filename: "report.pdf" }],
      errors: [{ filename: "report.pdf", reason: "local upload snapshot unavailable" }],
      reason_codes: ["UPLOAD_SNAPSHOT_UNAVAILABLE"],
    }),
  });

  const result = await service.confirmAndSend({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: preview.approval_token,
  });

  assert.equal(result.status, "sent_unverified");
  assert.equal(result.last_error_code, "DRAFT_DELIVERY_ATTACHMENTS_UNVERIFIED");
  assert.match(result.error_detail || "", /UPLOAD_SNAPSHOT_UNAVAILABLE/);

  // The settled event is the only evidence that outlives the command response,
  // so the reason must survive there without leaking attachment identity.
  const settled = eventPayloads(fixtureValue.db, created.draft_id, "sent_unverified");
  assert.equal(settled.length, 1);
  assert.match(settled[0].payload.error_detail || "", /reasons=UPLOAD_SNAPSHOT_UNAVAILABLE/);
  assert.doesNotMatch(JSON.stringify(settled[0].payload), /report\.pdf|private-stage|recipient@example\.test/i);
});

test("send failure before acceptance records failed and never verifies", async (t) => {
  const fixtureValue = fixture(t);
  const { created, preview } = await approvedDraft(fixtureValue);
  let sends = 0;
  let verifies = 0;
  const service = createMailDraftDeliveryService({
    db: fixtureValue.db,
    approvalService: fixtureValue.approvalService,
    sessionFactory: () => ({
      async init() {},
      async sendMail() {
        sends += 1;
        throw new Error("private /tmp path and body");
      },
    }),
    verifyAndPersist: async () => {
      verifies += 1;
      return sentVerification();
    },
  });

  const result = await service.confirmAndSend({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: preview.approval_token,
  });

  assert.equal(result.status, "failed");
  assert.equal(result.last_error_code, "DRAFT_DELIVERY_SEND_FAILED");
  assert.equal(sends, 1);
  assert.equal(verifies, 0);
  assert.equal(result.recoverable, false);
  assert.ok(result.error_detail.includes("[path]"));
  assert.doesNotMatch(JSON.stringify(result), /\/tmp(?:\s|\/)|private\/var|recipient@example\.test|\b(password|secret|token|sid|cookie)\b[:=]/i);
});

test("a verified send whose server thread index has not caught up stays sent", async (t) => {
  const fixtureValue = fixture(t);
  const { created, preview } = await approvedDraft(fixtureValue);
  const service = createMailDraftDeliveryService({
    db: fixtureValue.db,
    approvalService: fixtureValue.approvalService,
    sessionFactory: () => ({
      async init() {},
      async sendMail() {
        return { mid: "accepted-api-mid" };
      },
    }),
    verifyAndPersist: async () => ({
      ...sentVerification({ apiMid: "accepted-api-mid" }),
      // The message is accepted and header-verified; only Coremail's own
      // conversation index has not listed it yet (ISS-048 C16).
      serverThread: { ok: false, checked: true, failures: ["server_thread_members_missing"] },
      threadIndexPending: true,
    }),
  });

  const result = await service.confirmAndSend({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: preview.approval_token,
  });

  assert.equal(result.status, "sent");
  assert.equal(result.last_error_code, null);
  assert.equal(result.thread_index_pending, true);
  assert.equal(result.verification.ok, true);
  assert.deepEqual(result.verification.failures, []);
  assert.equal(fixtureValue.db.prepare("SELECT status FROM mail_drafts WHERE draft_id = ?").get(created.draft_id).status, "sent");
  assert.deepEqual(deliveryWarnings(result).map((warning) => warning.code), ["SERVER_THREAD_INDEX_PENDING"]);
});

test("deliveryWarnings only fires for a verified send that is waiting on the thread index", () => {
  assert.deepEqual(deliveryWarnings({ status: "sent", thread_index_pending: false }), []);
  assert.deepEqual(deliveryWarnings({ status: "sent_unverified", thread_index_pending: true }), []);
  assert.deepEqual(deliveryWarnings({ status: "failed", thread_index_pending: true }), []);
  assert.deepEqual(deliveryWarnings({}), []);
  const [warning] = deliveryWarnings({ status: "sent", thread_index_pending: true });
  assert.equal(warning.code, "SERVER_THREAD_INDEX_PENDING");
  assert.match(warning.message, /只读/);
  assert.doesNotMatch(JSON.stringify(warning), /\/(?:Users|home)\//);
});

test("accepted send with readback failure is unverified and is never resent", async (t) => {
  const fixtureValue = fixture(t);
  const { created, preview } = await approvedDraft(fixtureValue);
  let sends = 0;
  let verifies = 0;
  const service = createMailDraftDeliveryService({
    db: fixtureValue.db,
    approvalService: fixtureValue.approvalService,
    sessionFactory: () => ({
      async init() {},
      async sendMail() {
        sends += 1;
        return { mid: "accepted-api-mid" };
      },
    }),
    verifyAndPersist: async () => {
      verifies += 1;
      throw new Error("readback /private content");
    },
  });

  const result = await service.confirmAndSend({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: preview.approval_token,
  });

  assert.equal(result.status, "sent_unverified");
  assert.equal(result.last_error_code, "DRAFT_DELIVERY_VERIFY_FAILED");
  assert.equal(sends, 1);
  assert.equal(verifies, 1);
  assert.equal(fixtureValue.db.prepare("SELECT status FROM mail_drafts WHERE draft_id = ?").get(created.draft_id).status, "sent_unverified");
});

test("accepted send with attachment finalization failure is unverified and is never resent", async (t) => {
  const fixtureValue = fixture(t);
  const attachment = createManagedAttachment(fixtureValue.db);
  const { created, preview } = await approvedDraft(fixtureValue, { attachments: [attachment.resource_id] });
  let sends = 0;
  const service = createMailDraftDeliveryService({
    db: fixtureValue.db,
    approvalService: fixtureValue.approvalService,
    objectStore: { open: async () => { throw new Error("not used by staged fake"); } },
    stageAttachments: async () => ({
      stageDir: join(fixtureValue.root, "managed-stage"),
      attachments: [join(fixtureValue.root, "managed-stage", "report.pdf")],
      manifest: [{ index: 0, filename: "report.pdf", path: join(fixtureValue.root, "managed-stage", "report.pdf"), bytes: 42 }],
    }),
    cleanupStage: () => {},
    sessionFactory: () => ({
      async init() {},
      async sendMail() {
        sends += 1;
        return { mid: "accepted-api-mid", uploadedAttachments: [{ id: "upload-1", sourceIndex: 0 }] };
      },
    }),
    verifyAndPersist: async () => sentVerification({
      apiMid: "accepted-api-mid",
      attachments: [{ id: "upload-1", filename: "report.pdf", contentLength: 42 }],
    }),
    finalizeAttachments: async () => { throw new Error("local attachment write failed"); },
  });

  const result = await service.confirmAndSend({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: preview.approval_token,
  });

  assert.equal(result.status, "sent_unverified");
  assert.equal(result.last_error_code, "DRAFT_DELIVERY_VERIFY_FAILED");
  assert.equal(sends, 1);
  assert.equal(fixtureValue.db.prepare("SELECT status FROM mail_drafts WHERE draft_id = ?").get(created.draft_id).status, "sent_unverified");
});

test("accepted send reports outcome persistence failure as sent_unverified without a retry", async (t) => {
  const fixtureValue = fixture(t);
  const { created, preview } = await approvedDraft(fixtureValue);
  let sends = 0;
  const service = createMailDraftDeliveryService({
    db: fixtureValue.db,
    approvalService: {
      ...fixtureValue.approvalService,
      recordOutcome: () => { throw new Error("database write failed"); },
    },
    sessionFactory: () => ({
      async init() {},
      async sendMail() {
        sends += 1;
        return { mid: "accepted-api-mid" };
      },
    }),
    verifyAndPersist: async () => sentVerification({ apiMid: "accepted-api-mid" }),
  });

  const result = await service.confirmAndSend({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: preview.approval_token,
  });
  assert.equal(result.status, "sent_unverified");
  assert.equal(result.server_accepted, true);
  assert.equal(result.sent_api_mid, "accepted-api-mid");
  assert.equal(result.sent_rfc_message_id, "<sent@example.test>");
  assert.equal(result.last_error_code, "DRAFT_DELIVERY_OUTCOME_PERSIST_FAILED");
  assert.equal(sends, 1);
  assert.equal(fixtureValue.db.prepare("SELECT status FROM mail_drafts WHERE draft_id = ?").get(created.draft_id).status, "sending");
});

test("approval and claim failures do not initialize a session", async (t) => {
  const fixtureValue = fixture(t);
  const { created, preview } = await approvedDraft(fixtureValue);
  let sessionFactories = 0;
  const service = createMailDraftDeliveryService({
    db: fixtureValue.db,
    approvalService: fixtureValue.approvalService,
    sessionFactory: () => {
      sessionFactories += 1;
      return { init: async () => {} };
    },
  });

  await assert.rejects(
    service.confirmAndSend({
      draft_id: created.draft_id,
      actor: "local_user",
      approval_token: "zat_v1_invalid-token-that-is-long-enough-but-wrong",
    }),
    (error) => error instanceof WorkspaceError && error.code === "APPROVAL_TOKEN_INVALID",
  );
  assert.equal(sessionFactories, 0);

  let claimed = false;
  const claimFailService = createMailDraftDeliveryService({
    db: fixtureValue.db,
    approvalService: {
      confirm: () => ({ status: "awaiting_confirmation" }),
      claimForSend: () => {
        claimed = true;
        throw new Error("claim /private/path");
      },
      recordOutcome: () => { throw new Error("must not settle without claim"); },
    },
    sessionFactory: () => {
      sessionFactories += 1;
      return { init: async () => {} };
    },
  });
  await assert.rejects(
    claimFailService.confirmAndSend({
      draft_id: created.draft_id,
      actor: "local_user",
      approval_token: preview.approval_token,
    }),
    (error) => error instanceof WorkspaceError && error.code === "DRAFT_DELIVERY_CLAIM_FAILED",
  );
  assert.equal(claimed, true);
  assert.equal(sessionFactories, 0);
});

test("delivery input rejects unknown fields before approval or session work", async (t) => {
  const fixtureValue = fixture(t);
  let confirmed = 0;
  let sessions = 0;
  const service = createMailDraftDeliveryService({
    db: fixtureValue.db,
    approvalService: {
      confirm: () => { confirmed += 1; },
      claimForSend: () => ({ send_request: {} }),
      recordOutcome: () => {},
    },
    sessionFactory: () => {
      sessions += 1;
      return { init: async () => {} };
    },
  });

  await assert.rejects(
    service.confirmAndSend({ draft_id: "dr_invalid", actor: "local_user", approval_token: "secret", unknown: true }),
    (error) => error instanceof WorkspaceError && error.code === "DRAFT_DELIVERY_INPUT_INVALID",
  );
  assert.equal(confirmed, 0);
  assert.equal(sessions, 0);
});

test("accepted reply marks the reply target inbound row read and handled", async (t) => {
  const fixtureValue = fixture(t);
  const emailId = insertInboundTarget(fixtureValue.db);
  const { created, preview } = await approvedDraft(fixtureValue, {
    subject: "Re: Original",
    mode: "reply",
    reply_to_api_mid: "target-api-mid",
    reply_target_rfc_message_id: "<target@example.test>",
  });
  const service = createMailDraftDeliveryService({
    db: fixtureValue.db,
    approvalService: fixtureValue.approvalService,
    sessionFactory: () => replySession(),
  });

  const result = await service.confirmAndSend({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: preview.approval_token,
  });

  assert.equal(result.status, "sent");
  assert.deepEqual({ ...fixtureValue.db.prepare("SELECT is_read, local_read_override FROM emails WHERE id = ?").get(emailId) }, {
    is_read: 1,
    local_read_override: 1,
  });
  assert.equal(
    fixtureValue.db.prepare("SELECT state FROM email_triage WHERE email_id = ?").get(emailId).state,
    "handled",
  );
});

test("the accepted reply receipt names the answered source and its still-open actions", async (t) => {
  const fixtureValue = fixture(t);
  const emailId = insertInboundTarget(fixtureValue.db);
  fixtureValue.db.prepare("INSERT INTO action_items (email_id, description, status) VALUES (?, 'Follow up beyond reply', 'pending')").run(emailId);
  fixtureValue.db.prepare("INSERT INTO action_items (email_id, description, status) VALUES (?, 'Already finished', 'done')").run(emailId);
  const { created, preview } = await approvedDraft(fixtureValue, {
    subject: "Re: Original",
    mode: "reply",
    reply_to_api_mid: "target-api-mid",
    reply_target_rfc_message_id: "<target@example.test>",
  });
  const service = createMailDraftDeliveryService({
    db: fixtureValue.db,
    approvalService: fixtureValue.approvalService,
    sessionFactory: () => replySession(),
  });

  const result = await service.confirmAndSend({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: preview.approval_token,
  });

  assert.equal(result.status, "sent");
  assert.deepEqual(result.reply_target, { email_id: emailId, related_pending_count: 1, ambiguous: false });
  assert.equal(
    fixtureValue.db.prepare("SELECT status FROM action_items WHERE email_id = ? AND description = ?").get(emailId, "Follow up beyond reply").status,
    "pending",
  );
});

test("the accepted new-mail receipt carries no reply target", async (t) => {
  const fixtureValue = fixture(t);
  const { created, preview } = await approvedDraft(fixtureValue);
  const service = createMailDraftDeliveryService({
    db: fixtureValue.db,
    approvalService: fixtureValue.approvalService,
    sessionFactory: () => ({
      async init() {},
      async sendMail() {
        return { mid: "sent-api-mid", msid: "1" };
      },
    }),
    verifyAndPersist: async () => sentVerification(),
  });

  const result = await service.confirmAndSend({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: preview.approval_token,
  });

  assert.equal(result.status, "sent");
  assert.equal(result.reply_target, null);
});

test("accepted reply with an unobservable sent message still settles the target read and handled", async (t) => {
  const fixtureValue = fixture(t);
  const emailId = insertInboundTarget(fixtureValue.db);
  const { created, preview } = await approvedDraft(fixtureValue, {
    subject: "Re: Original",
    mode: "reply",
    reply_to_api_mid: "target-api-mid",
    reply_target_rfc_message_id: "<target@example.test>",
  });
  const service = createMailDraftDeliveryService({
    db: fixtureValue.db,
    approvalService: fixtureValue.approvalService,
    sessionFactory: () => ({
      async init() {},
      async readMessage(mid) {
        if (mid === "target-api-mid") {
          return { mid, messageId: "<target@example.test>", subject: "Original" };
        }
        throw new Error("sent message not indexed");
      },
      async sendMail() {
        return { mid: "reply-api-mid" };
      },
    }),
    verifyAndPersist: (options) => verifyAndPersistSentMessage({ ...options, sleep: async () => {} }),
  });

  const result = await service.confirmAndSend({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: preview.approval_token,
  });

  assert.equal(result.status, "sent_unverified");
  assert.deepEqual({ ...fixtureValue.db.prepare("SELECT is_read, local_read_override FROM emails WHERE id = ?").get(emailId) }, {
    is_read: 1,
    local_read_override: 1,
  });
  assert.equal(
    fixtureValue.db.prepare("SELECT state FROM email_triage WHERE email_id = ?").get(emailId).state,
    "handled",
  );
});

test("accepted threaded-forward also marks the target inbound row read and handled", async (t) => {
  const fixtureValue = fixture(t);
  const emailId = insertInboundTarget(fixtureValue.db);
  const { created, preview } = await approvedDraft(fixtureValue, {
    subject: "转发：Original",
    mode: "threaded-forward",
    reply_to_api_mid: "target-api-mid",
    reply_target_rfc_message_id: "<target@example.test>",
  });
  const service = createMailDraftDeliveryService({
    db: fixtureValue.db,
    approvalService: fixtureValue.approvalService,
    sessionFactory: () => replySession(),
  });

  const result = await service.confirmAndSend({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: preview.approval_token,
  });

  assert.equal(result.status, "sent");
  assert.deepEqual({ ...fixtureValue.db.prepare("SELECT is_read, local_read_override FROM emails WHERE id = ?").get(emailId) }, {
    is_read: 1,
    local_read_override: 1,
  });
  assert.equal(
    fixtureValue.db.prepare("SELECT state FROM email_triage WHERE email_id = ?").get(emailId).state,
    "handled",
  );
});

test("accepted new mail neither marks the inbound row nor creates a triage row", async (t) => {
  const fixtureValue = fixture(t);
  const emailId = insertInboundTarget(fixtureValue.db);
  const { created, preview } = await approvedDraft(fixtureValue);
  const session = {
    async init() {},
    async readMessage(mid) {
      return {
        mid,
        messageId: "<sent@example.test>",
        subject: "Quarterly review",
        from: "Me <me@example.test>",
        fromAddr: "me@example.test",
        fromName: "Me",
        to: ["recipient@example.test"],
        cc: [],
        date: "2026-09-05T08:10:00+08:00",
        htmlBody: "<p>Review this private body.</p>",
        textBody: "Review this private body.",
        flags: { read: true },
        attachments: [],
      };
    },
    async sendMail() {
      return { mid: "new-api-mid" };
    },
  };
  const service = createMailDraftDeliveryService({
    db: fixtureValue.db,
    approvalService: fixtureValue.approvalService,
    sessionFactory: () => session,
  });

  const result = await service.confirmAndSend({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: preview.approval_token,
  });

  assert.equal(result.status, "sent");
  assert.equal(fixtureValue.db.prepare("SELECT COUNT(*) AS count FROM email_triage").get().count, 0);
  assert.deepEqual({ ...fixtureValue.db.prepare("SELECT is_read, local_read_override FROM emails WHERE id = ?").get(emailId) }, {
    is_read: 0,
    local_read_override: 0,
  });
});

// ── Regression: an unpersistable error detail must not strand a draft ──────
// `error_detail` is validated on the way into storage by `safeText`, which
// refuses any control character outside TAB/LF/CR. An error message carrying
// one — an ANSI colour sequence from a child process, a BEL, a NUL in a
// response body — used to fail that check, so the outcome never persisted and
// the draft was left in `sending` with no terminal event and nothing for
// recovery to reconcile. The detail is the only thing that may be lost.

const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;

/** A session that never reaches the network and fails with the given message. */
function sessionFailingWith(message) {
  const boom = async () => { throw new Error(message); };
  return new Proxy({ init: async () => true, sendMail: boom }, {
    get(target, prop) {
      if (prop in target) return target[prop];
      // `await` probes `.then`; a throwing function here would make the proxy
      // itself look like a rejected thenable instead of a session.
      if (prop === "then" || typeof prop === "symbol") return undefined;
      return boom;
    },
  });
}

async function sendThatFailsWith(fx, failureMessage) {
  const created = await fx.draftService.createDraft(draftRequest());
  const preview = fx.approvalService.preview({ draft_id: created.draft_id, actor: "local_user" });
  const delivery = createMailDraftDeliveryService({
    db: fx.db,
    approvalService: fx.approvalService,
    sessionFactory: () => sessionFailingWith(failureMessage),
  });
  await delivery.confirmAndSend({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: preview.approval_token,
  }).catch(() => {});
  return created.draft_id;
}

test("a failed send whose error carries control characters still reaches a terminal state", async (t) => {
  const fx = fixture(t);
  const plain = await sendThatFailsWith(fx, "connect ECONNREFUSED 127.0.0.1:465");
  const ansi = await sendThatFailsWith(fx, "\u001b[31mconnect ETIMEDOUT smtp.example.test:465\u001b[39m");

  for (const [label, draftId] of [["plain", plain], ["ansi", ansi]]) {
    const row = fx.db.prepare("SELECT status FROM mail_drafts WHERE draft_id = ?").get(draftId);
    assert.notEqual(row.status, "sending", `${label}: draft was stranded in sending`);
    assert.ok(
      ["failed", "sent_unverified"].includes(row.status),
      `${label}: expected a terminal status, got ${row.status}`,
    );
    const events = fx.db.prepare(
      "SELECT event_type FROM mail_draft_events WHERE draft_id = ? ORDER BY created_at, event_id",
    ).all(draftId).map((row_) => row_.event_type);
    assert.ok(
      events.includes("failed") || events.includes("sent_unverified"),
      `${label}: no terminal event was written (${events.join(",")})`,
    );
  }

  const event = fx.db.prepare(
    "SELECT payload_json FROM mail_draft_events WHERE draft_id = ? AND event_type IN ('failed','sent_unverified') ORDER BY created_at DESC, event_id DESC LIMIT 1",
  ).get(ansi);
  const detail = JSON.parse(event.payload_json).error_detail;
  assert.equal(typeof detail, "string");
  assert.doesNotMatch(detail, CONTROL_CHARACTERS, "the persisted detail still carries a control character");
  // Sanitising must be lossless for the part a human actually reads.
  assert.match(detail, /connect ETIMEDOUT/);
});

test("an unpersistable detail is still refused by the storage validator", async (t) => {
  // The teeth of the test above: prove the consumer really does reject the raw
  // bytes, so the producer's sanitising is what makes the outcome persist.
  const fx = fixture(t);
  const created = await fx.draftService.createDraft(draftRequest());
  const preview = fx.approvalService.preview({ draft_id: created.draft_id, actor: "local_user" });
  fx.approvalService.confirm({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: preview.approval_token,
  });
  assert.throws(
    () => fx.approvalService.recordOutcome({
      draft_id: created.draft_id,
      actor: "local_user",
      status: "failed",
      error_code: "DRAFT_DELIVERY_SEND_FAILED",
      error_detail: "\u001b[31mconnect ETIMEDOUT\u001b[39m",
    }),
    (error) => error.code === "DRAFT_REVISION_INVALID",
  );
});

// ── Issue #169: cloud reply target unavailable fallback ──────────────────────
import { TEST_POLICY_RECIPIENT } from "../src/policy/recipient-policy.js";
import { createMailDraftWorkflow } from "../src/services/mail-draft-workflow.js";
import { createObjectStore } from "../src/workspace/object-store.js";

test("cloud-deleted reply target cached locally auto-appends a lossless mode='new' revision without sending and succeeds after fresh preview + confirmation", async (t) => {
  const fx = fixture(t);
  const { db, draftService, approvalService } = fx;
  const emailId = insertInboundTarget(db, { apiMid: "deleted-cloud-target-mid", messageId: "<deleted@example.test>" });
  db.prepare("UPDATE emails SET subject = ? WHERE id = ?").run("预算审批报告", emailId);
  const attachment = createManagedAttachment(db, { filename: "预算明细.xlsx", size: 128 });

  const authoredHtml = '<p>请查收最新预算说明。</p><div class="zymail-signature">-- 张三</div>';
  const created = await draftService.createDraft(draftRequest({
    to: ["lead@example.test"],
    cc: ["finance@example.test"],
    bcc: ["archive@example.test"],
    subject: "预算审批报告",
    html_body: authoredHtml,
    mode: "reply",
    reply_to_api_mid: "deleted-cloud-target-mid",
    reply_target_rfc_message_id: "<deleted@example.test>",
    attachments: [attachment.resource_id],
  }));
  const initialRevision = created.current_revision;
  const signatureOccurrencesBefore = (initialRevision.html_body.match(/zymail-signature/g) || []).length;
  const preview1 = approvalService.preview({ draft_id: created.draft_id, actor: "local_user" });

  let cloudDeleted = true;
  const sentRequests = [];
  const deliveryService = createMailDraftDeliveryService({
    db,
    approvalService,
    stageAttachments: async () => ({
      stageDir: null,
      attachments: [{ filename: attachment.filename, contentType: attachment.media_type, path: "/tmp/staged.xlsx" }],
      manifest: [{ resource_id: attachment.resource_id, filename: attachment.filename, size: attachment.size }],
    }),
    finalizeAttachments: async () => ({
      status: "ready",
      total: 1,
      materialized: 1,
      pending: [],
      errors: [],
    }),
    sessionFactory: () => ({
      async init() {},
      async readMessage(mid) {
        if (mid === "deleted-cloud-target-mid" && cloudDeleted) return null;
        return {
          mid,
          messageId: "<new-sent@example.test>",
          subject: "Re: 预算审批报告",
          htmlBody: initialRevision.html_body,
          attachments: [{ filename: attachment.filename, size: attachment.size }],
        };
      },
      async sendMail(req) {
        sentRequests.push(req);
        return {
          mid: "new-sent-mid",
          messageId: "<new-sent@example.test>",
          uploadedAttachments: [{ sourceIndex: 0, filename: attachment.filename, size: attachment.size }],
        };
      },
    }),
    verifyAndPersist: async (options) => {
      assert.equal(options.replyTo, null);
      assert.equal(options.markReplyTarget, false);
      return sentVerification({
        apiMid: "new-sent-mid",
        messageId: "<new-sent@example.test>",
        attachments: [{ filename: attachment.filename, size: attachment.size }],
      });
    },
  });

  const firstAttempt = await deliveryService.confirmAndSend({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: preview1.approval_token,
  });

  assert.equal(firstAttempt.status, "failed");
  assert.equal(firstAttempt.server_accepted, false);
  assert.equal(firstAttempt.sent_api_mid, null);
  assert.equal(firstAttempt.last_error_code, "DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE");
  assert.equal(sentRequests.length, 0);
  assert.ok(firstAttempt.fallback);
  assert.equal(firstAttempt.fallback.applied, true);
  assert.equal(firstAttempt.fallback.reason, "DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE");
  assert.equal(firstAttempt.fallback.previous_mode, "reply");
  assert.equal(firstAttempt.fallback.next_mode, "new");
  assert.equal(firstAttempt.fallback.previous_revision_id, initialRevision.revision_id);
  assert.equal(firstAttempt.fallback.revision_no, 2);
  assert.equal(firstAttempt.fallback.approval_status, "reconfirmation_required");

  const refreshed = draftService.getDraft(created.draft_id);
  assert.equal(refreshed.status, "draft");
  assert.equal(refreshed.version, 2);
  assert.equal(refreshed.approved_revision_id, null);
  assert.equal(refreshed.approval_confirmed_at, null);
  assert.equal(refreshed.current_revision_id, firstAttempt.fallback.revision_id);
  assert.equal(refreshed.current_revision.mode, "new");
  assert.equal(refreshed.current_revision.reply_to_api_mid, null);
  assert.equal(refreshed.current_revision.reply_target_rfc_message_id, null);
  assert.equal(refreshed.current_revision.subject, "Re: 预算审批报告");
  assert.deepEqual(refreshed.current_revision.to, ["lead@example.test"]);
  assert.deepEqual(refreshed.current_revision.cc, ["finance@example.test"]);
  assert.deepEqual(refreshed.current_revision.bcc, ["archive@example.test"]);
  assert.equal(refreshed.current_revision.html_body, initialRevision.html_body);
  assert.equal((refreshed.current_revision.html_body.match(/zymail-signature/g) || []).length, signatureOccurrencesBefore);
  assert.deepEqual(
    refreshed.current_revision.attachments.map((a) => ({ resource_id: a.resource_id, filename: a.filename, size: a.size })),
    [{ resource_id: attachment.resource_id, filename: "预算明细.xlsx", size: 128 }],
  );

  // Audit event checks: redacted target clue, mode change, and reconfirmation requirement
  const revisedEvents = eventPayloads(db, created.draft_id, "revised");
  assert.equal(revisedEvents.length, 1);
  assert.equal(revisedEvents[0].payload.fallback_applied, true);
  assert.equal(revisedEvents[0].payload.fallback_reason, "DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE");
  assert.equal(revisedEvents[0].payload.previous_mode, "reply");
  assert.equal(revisedEvents[0].payload.next_mode, "new");
  assert.equal(revisedEvents[0].payload.approval_status, "reconfirmation_required");
  assert.equal(typeof revisedEvents[0].payload.reply_target_clue, "string");
  assert.equal(revisedEvents[0].payload.reply_target_clue.includes("deleted-cloud-target-mid"), false);

  // Reusing the old approval credential without re-previewing is strictly rejected
  await assert.rejects(
    () => deliveryService.confirmAndSend({
      draft_id: created.draft_id,
      actor: "local_user",
      approval_token: preview1.approval_token,
    }),
    (err) => err?.code === "DRAFT_APPROVAL_NOT_PENDING",
  );

  // Fresh preview + confirmation sends as mode="new" with zero replyTo/In-Reply-To headers
  const preview2 = approvalService.preview({ draft_id: created.draft_id, actor: "local_user" });
  assert.equal(preview2.revision_id, refreshed.current_revision_id);
  assert.equal(preview2.preview.mode, "new");
  assert.equal(preview2.preview.reply_to, null);

  const secondAttempt = await deliveryService.confirmAndSend({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: preview2.approval_token,
  });
  assert.equal(secondAttempt.status, "sent");
  assert.equal(sentRequests.length, 1);
  assert.equal(Object.hasOwn(sentRequests[0], "replyTo"), false);
  assert.equal(sentRequests[0].subject, "Re: 预算审批报告");
  assert.deepEqual(sentRequests[0].to, ["lead@example.test"]);
  assert.deepEqual(sentRequests[0].cc, ["finance@example.test"]);
  assert.deepEqual(sentRequests[0].bcc, ["archive@example.test"]);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM email_triage WHERE email_id = ?").get(emailId).count, 0);
});

test("reply fallback enforces protected-recipient force confirmation on the new mode='new' revision", async (t) => {
  const fx = fixture(t);
  const { db, approvalService } = fx;
  insertInboundTarget(db, { apiMid: "protected-reply-target" });

  const { created, preview: preview1 } = await approvedDraft(fx, {
    to: ["teammate@example.test"],
    cc: [TEST_POLICY_RECIPIENT],
    subject: "Re: Original",
    mode: "reply",
    reply_to_api_mid: "protected-reply-target",
  });
  assert.equal(preview1.force_required, true);

  const sentRequests = [];
  const deliveryService = createMailDraftDeliveryService({
    db,
    approvalService,
    sessionFactory: () => ({
      async init() {},
      async readMessage(mid) {
        if (mid === "protected-reply-target") throw new Error("Coremail message does not exist");
        return { mid, messageId: "<sent-protected@example.test>", htmlBody: "<p>Review this private body.</p>", attachments: [] };
      },
      async sendMail(req) {
        sentRequests.push(req);
        return { mid: "sent-protected-mid", messageId: "<sent-protected@example.test>" };
      },
    }),
    verifyAndPersist: async () => sentVerification({ apiMid: "sent-protected-mid", messageId: "<sent-protected@example.test>" }),
  });

  const fallbackAttempt = await deliveryService.confirmAndSend({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: preview1.approval_token,
    force: true,
  });
  assert.equal(fallbackAttempt.status, "failed");
  assert.equal(fallbackAttempt.fallback?.applied, true);
  assert.equal(sentRequests.length, 0);

  const preview2 = approvalService.preview({ draft_id: created.draft_id, actor: "local_user" });
  assert.equal(preview2.force_required, true);
  assert.notEqual(preview2.content_hash, preview1.content_hash);

  // Prior force=true on revision 1 must NOT carry over to revision 2
  await assert.rejects(
    () => deliveryService.confirmAndSend({
      draft_id: created.draft_id,
      actor: "local_user",
      approval_token: preview2.approval_token,
    }),
    (err) => err?.code === "APPROVAL_FORCE_REQUIRED",
  );
  assert.equal(sentRequests.length, 0);

  const preview3 = approvalService.preview({ draft_id: created.draft_id, actor: "local_user" });
  const finalSend = await deliveryService.confirmAndSend({
    draft_id: created.draft_id,
    actor: "local_user",
    approval_token: preview3.approval_token,
    force: true,
  });
  assert.equal(finalSend.status, "sent");
  assert.equal(sentRequests.length, 1);
  assert.equal(Object.hasOwn(sentRequests[0], "replyTo"), false);
});

test("reply fallback never fires on transient target read outage, uncached target, target RFC drift, or unknown/accepted sends", async (t) => {
  const fx = fixture(t);
  const { db, draftService, approvalService } = fx;
  insertInboundTarget(db, { apiMid: "cached-transient-mid", messageId: "<cached-transient@example.test>" });

  // 1. Transient readMessage failure -> recoverable failed, stays mode="reply"
  const { created: d1, preview: p1 } = await approvedDraft(fx, {
    subject: "Re: Original",
    mode: "reply",
    reply_to_api_mid: "cached-transient-mid",
  });
  const transientService = createMailDraftDeliveryService({
    db,
    approvalService,
    sessionFactory: () => ({
      async init() {},
      async readMessage() {
        throw new Error("connect ETIMEDOUT smtp.example.test:443");
      },
      async sendMail() {
        throw new Error("must not send");
      },
    }),
  });
  const r1 = await transientService.confirmAndSend({
    draft_id: d1.draft_id,
    actor: "local_user",
    approval_token: p1.approval_token,
  });
  assert.equal(r1.status, "failed");
  assert.equal(r1.recoverable, true);
  assert.equal(r1.fallback, undefined);
  assert.equal(draftService.getDraft(d1.draft_id).current_revision.mode, "reply");
  assert.equal(draftService.getDraft(d1.draft_id).version, 1);

  // 2. Uncached target (neither local DB nor cloud has it) -> failed without fallback
  const { created: d2, preview: p2 } = await approvedDraft(fx, {
    subject: "Re: Uncached",
    mode: "reply",
    reply_to_api_mid: "never-cached-mid",
  });
  const uncachedService = createMailDraftDeliveryService({
    db,
    approvalService,
    sessionFactory: () => ({
      async init() {},
      async readMessage() {
        return null;
      },
      async sendMail() {
        throw new Error("must not send");
      },
    }),
  });
  const r2 = await uncachedService.confirmAndSend({
    draft_id: d2.draft_id,
    actor: "local_user",
    approval_token: p2.approval_token,
  });
  assert.equal(r2.status, "failed");
  assert.equal(r2.last_error_code, "DRAFT_DELIVERY_REPLY_TARGET_UNAVAILABLE");
  assert.equal(r2.fallback, undefined);
  assert.equal(draftService.getDraft(d2.draft_id).version, 1);

  // 3. Transport failure inside sendMail (stage=unknown) -> never falls back or resends
  const { created: d3, preview: p3 } = await approvedDraft(fx, {
    subject: "Re: Original",
    mode: "reply",
    reply_to_api_mid: "cached-transient-mid",
  });
  let sendCalls = 0;
  const unknownService = createMailDraftDeliveryService({
    db,
    approvalService,
    sessionFactory: () => ({
      async init() {},
      async readMessage() {
        return { mid: "cached-transient-mid", messageId: "<cached-transient@example.test>", subject: "Original" };
      },
      async sendMail() {
        sendCalls += 1;
        throw new Error("socket hang up after write");
      },
    }),
  });
  const r3 = await unknownService.confirmAndSend({
    draft_id: d3.draft_id,
    actor: "local_user",
    approval_token: p3.approval_token,
  });
  assert.equal(r3.status, "failed");
  assert.equal(r3.last_error_code, "DRAFT_DELIVERY_SEND_FAILED");
  assert.equal(r3.fallback, undefined);
  assert.equal(sendCalls, 1);
  assert.equal(draftService.getDraft(d3.draft_id).version, 1);
});

test("authorized Agent delivery records stage=not_sent with fallback metadata and replays idempotently", async (t) => {
  const fx = fixture(t);
  const { db, root } = fx;
  insertInboundTarget(db, { apiMid: "agent-deleted-target", messageId: "<agent-deleted@example.test>" });

  const workflow = createMailDraftWorkflow({
    db,
    objectStore: createObjectStore({ root: join(root, "objects") }),
    sessionFactory: () => ({
      async init() {},
      async readMessage() {
        return null;
      },
      async sendMail() {
        throw new Error("sendMail must not run when target is missing");
      },
    }),
  });

  const created = await fx.draftService.createDraft(draftRequest({
    actor: "agent:compose",
    to: [TEST_POLICY_RECIPIENT],
    subject: "回复：Original",
    mode: "reply",
    reply_to_api_mid: "agent-deleted-target",
  }));
  const previewReq = workflow.grants.previewForApprovalRequest({
    draft_id: created.draft_id,
    actor: "agent:compose",
    request_id: newPublicId("req"),
    purpose: "cli_send",
  });
  workflow.grants.approveFromLocalUi({
    request_id: previewReq.approval_request_id,
    draft_id: created.draft_id,
    expected_revision_id: created.revision_id,
    expected_content_hash: created.current_revision.content_hash,
    approved_by: "local_user",
    force_approved: true,
  });

  const deliveryRequestId = newPublicId("req");
  const first = await workflow.delivery.sendAuthorizedDraft({
    draft_id: created.draft_id,
    actor: "agent:compose",
    approval_request_id: previewReq.approval_request_id,
    request_id: deliveryRequestId,
  });
  assert.equal(first.status, "failed");
  assert.equal(first.server_accepted, false);
  assert.equal(first.delivery.stage, "not_sent");
  assert.equal(first.fallback?.applied, true);
  assert.equal(first.fallback?.next_mode, "new");
  assert.equal(first.fallback?.approval_status, "reconfirmation_required");

  // Replay of the exact delivery request_id returns the persisted fallback without touching remote
  const replayed = await workflow.delivery.sendAuthorizedDraft({
    draft_id: created.draft_id,
    actor: "agent:compose",
    approval_request_id: previewReq.approval_request_id,
    request_id: deliveryRequestId,
  });
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.server_accepted, false);
  assert.equal(replayed.fallback?.applied, true);
  assert.equal(replayed.fallback?.revision_id, first.fallback.revision_id);

  // Attempting to send the new fallback revision without a fresh UI approval is rejected
  const unapprovedPreview = workflow.grants.previewForApprovalRequest({
    draft_id: created.draft_id,
    actor: "agent:compose",
    request_id: newPublicId("req"),
    purpose: "cli_send",
  });
  await assert.rejects(
    () => workflow.delivery.sendAuthorizedDraft({
      draft_id: created.draft_id,
      actor: "agent:compose",
      approval_request_id: unapprovedPreview.approval_request_id,
      request_id: newPublicId("req"),
    }),
    (err) => err?.code === "DRAFT_DELIVERY_APPROVAL_REQUIRED",
  );
});
