import assert from "node:assert/strict";
import test from "node:test";
import { basename } from "node:path";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { createHumanComposeService } from "../src/services/human-compose-service.js";
import { createHumanComposeSendService } from "../src/services/human-compose-send-service.js";
import { verifySentDelivery } from "../src/services/send-verification.js";
import { newPublicId } from "../src/workspace/ids.js";

function request(overrides = {}) {
  return {
    request_id: newPublicId("req"),
    to: ["recipient@example.test"],
    cc: [],
    bcc: [],
    subject: "可发送邮件",
    html_body: "<p>已保存正文</p>",
    ...overrides,
  };
}

function policy(protectedRecipients = []) {
  return { policy_version: "1.0.0", recipients: new Set(protectedRecipients) };
}

async function fixture(t, {
  verification = null,
  sendMail = null,
  sessionInit = null,
  readMessage = null,
  persistObservedSentMessage = null,
  policySnapshot = policy(),
  stageAttachments = null,
  finalizeAttachments = null,
} = {}) {
  const db = createDatabase(":memory:");
  initSchema(db);
  const composeService = createHumanComposeService({
    db,
    storageRoot: "/tmp/zy-human-compose-send-test",
    sender: { name: "Zy User", email: "zy@example.test" },
  });
  const calls = [];
  const fakeSession = {
    async init() {
      calls.push({ kind: "init" });
      if (sessionInit) await sessionInit();
    },
    async sendMail(options) {
      calls.push({ kind: "send", options });
      if (sendMail) return sendMail(options);
      return { mid: "1:sent-mid", msid: "1", uploadedAttachments: [] };
    },
    async readMessage(mid, options) {
      calls.push({ kind: "read", mid });
      if (readMessage) return readMessage(mid, options);
      return { mid: "1:sent-mid", messageId: "<sent@example.test>", htmlBody: "<p>已保存正文</p>" };
    },
  };
  const sendService = createHumanComposeSendService({
    db,
    composeService,
    sessionFactory: () => fakeSession,
    recipientPolicy: policySnapshot,
    ...(stageAttachments ? { stageAttachments } : {}),
    ...(finalizeAttachments ? { finalizeAttachments } : {}),
    verifySentDelivery: verification || (async () => ({
      ok: true,
      status: "OK",
      sentMid: "1:sent-mid",
      attempts: 1,
      failures: [],
      message: { mid: "1:sent-mid", messageId: "<sent@example.test>", htmlBody: "<p>已保存正文</p>" },
    })),
    persistObservedSentMessage: persistObservedSentMessage || (() => ({ emailId: 9 })),
  });
  t.after(() => db.close());
  return { db, composeService, sendService, calls };
}

function seedReplyTarget(db, { messageId = "<target@example.test>", apiMid = "2:target-api-mid" } = {}) {
  const result = db.prepare(`
    INSERT INTO emails (
      message_id, subject, from_addr, from_name, to_addr, cc_addr, date,
      api_mid, to_list, cc_list, direction
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    messageId,
    "原始主题",
    "alice@example.test",
    "Alice",
    "Zy User <zy@example.test>, Bob <bob@example.test>",
    "Carol <carol@example.test>",
    "2026-09-13T09:00:00.000Z",
    apiMid,
    JSON.stringify(["Zy User <zy@example.test>", "Bob <bob@example.test>"]),
    JSON.stringify(["Carol <carol@example.test>"]),
    "inbound",
  );
  return Number(result.lastInsertRowid);
}

test("sends the saved human session directly without reply or approval fields", async (t) => {
  const { db, composeService, sendService, calls } = await fixture(t);
  const created = await composeService.createSession(request());
  const result = await sendService.send({
    composeId: created.compose_id,
    expectedVersion: created.version,
    requestId: newPublicId("req"),
  });

  assert.equal(result.status, "sent_verified");
  assert.equal(result.server_accepted, true);
  assert.equal(result.session.status, "sent_verified");
  assert.equal(calls.filter((call) => call.kind === "send").length, 1);
  assert.deepEqual(calls.find((call) => call.kind === "send").options, {
    to: ["recipient@example.test"],
    cc: [],
    bcc: [],
    subject: "可发送邮件",
    html: "<p>已保存正文</p>",
    attachments: [],
  });
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM mail_drafts").get().count, 0);
});

test("sends a human compose attachment with its original filename instead of the opaque storage id", async (t) => {
  let capturedFinalize = null;
  const { db, composeService, sendService, calls } = await fixture(t, {
    sendMail: async () => ({
      mid: "1:sent-mid",
      msid: "1",
      uploadedAttachments: [{ id: "upload-1", filename: "计划.txt", sourceIndex: 0 }],
    }),
    verification: async () => ({
      ok: true,
      status: "OK",
      sentMid: "1:sent-mid",
      attempts: 1,
      failures: [],
      message: {
        mid: "1:sent-mid",
        messageId: "<sent@example.test>",
        htmlBody: "<p>已保存正文</p>",
        attachments: [{ id: "part-1", filename: "计划.txt", contentType: "text/plain" }],
      },
    }),
    finalizeAttachments: async (input) => {
      capturedFinalize = input;
      return { status: "ready", total: 1, materialized: 1, pending: [], errors: [] };
    },
  });
  const created = await composeService.createSession(request());
  const withAttachment = await composeService.addAttachment(created.compose_id, {
    request_id: newPublicId("req"),
    expected_version: created.version,
    filename: "计划.txt",
    media_type: "text/plain",
    bytes: Buffer.from("attachment-bytes"),
  });
  const result = await sendService.send({
    composeId: created.compose_id,
    expectedVersion: withAttachment.version,
    requestId: newPublicId("req"),
  });

  assert.equal(result.status, "sent_verified");
  const sendOptions = calls.find((call) => call.kind === "send").options;
  assert.equal(sendOptions.attachments.length, 1);
  // The staged path basename must be the original filename, not `ha_<id>`.
  assert.equal(basename(sendOptions.attachments[0].path), "计划.txt");
  assert.doesNotMatch(basename(sendOptions.attachments[0].path), /^ha_/);
  // The descriptor must reach the transport so the upload layer sends the
  // original name and the declared MIME rather than inferring octet-stream.
  assert.equal(sendOptions.attachments[0].filename, "计划.txt");
  assert.equal(sendOptions.attachments[0].mediaType, "text/plain");
  // The manifest that drives post-send materialization must keep the original
  // filename and MIME so readback binding never falls back to the opaque id.
  assert.ok(capturedFinalize, "finalizeAttachments should be called for attachment sends");
  assert.equal(capturedFinalize.sources.length, 1);
  assert.equal(capturedFinalize.sources[0].filename, "计划.txt");
  assert.equal(capturedFinalize.sources[0].mediaType, "text/plain");
});

test("sends a human reply through the exact Coremail target without entering the draft lane", async (t) => {
  let verificationInput = null;
  let persistenceInput = null;
  const { db, composeService, sendService, calls } = await fixture(t, {
    readMessage: async (mid) => mid === "2:target-api-mid"
      ? { mid, messageId: "<target@example.test>", htmlBody: "<p>原文</p>" }
      : { mid, messageId: "<sent@example.test>", htmlBody: "<p>已保存正文</p>" },
    verification: async (input) => {
      verificationInput = input;
      return {
        ok: true,
        status: "OK",
        sentMid: "1:sent-mid",
        attempts: 1,
        failures: [],
        message: { mid: "1:sent-mid", messageId: "<sent@example.test>", htmlBody: "<p>已保存正文</p>" },
      };
    },
    persistObservedSentMessage: (_db, input) => {
      persistenceInput = input;
      return { emailId: 9 };
    },
  });
  const sourceEmailId = seedReplyTarget(db);
  const created = await composeService.createSession({
    request_id: newPublicId("req"),
    mode: "reply",
    source_email_id: sourceEmailId,
    html_body: "<p>人类回复</p>",
  });
  const result = await sendService.send({
    composeId: created.compose_id,
    expectedVersion: created.version,
    requestId: newPublicId("req"),
  });

  assert.equal(result.status, "sent_verified");
  assert.equal(calls.filter((call) => call.kind === "send").length, 1);
  assert.ok(calls.findIndex((call) => call.kind === "read" && call.mid === "2:target-api-mid") < calls.findIndex((call) => call.kind === "send"));
  const sendOptions = calls.find((call) => call.kind === "send").options;
  assert.equal(sendOptions.replyTo, "2:target-api-mid");
  assert.equal(sendOptions.subject, "Re: 原始主题");
  assert.equal(verificationInput.replyTo, "2:target-api-mid");
  assert.equal(verificationInput.targetMessage.messageId, "<target@example.test>");
  assert.equal(persistenceInput.replyTo, "2:target-api-mid");
  assert.equal(persistenceInput.markReplyTarget, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM mail_drafts").get().count, 0);
});

test("a human reply receipt names the answered source and its still-open actions", async (t) => {
  let sourceEmailId = null;
  const { db, composeService, sendService } = await fixture(t, {
    readMessage: async (mid) => mid === "2:target-api-mid"
      ? { mid, messageId: "<target@example.test>", htmlBody: "<p>原文</p>" }
      : { mid, messageId: "<sent@example.test>", htmlBody: "<p>人类回复</p>" },
    verification: async () => ({
      ok: true,
      status: "OK",
      sentMid: "1:sent-mid",
      attempts: 1,
      failures: [],
      message: { mid: "1:sent-mid", messageId: "<sent@example.test>", htmlBody: "<p>人类回复</p>" },
    }),
    persistObservedSentMessage: () => ({
      emailId: 9,
      replyTarget: { emailId: sourceEmailId, readUpdated: 1, triageUpdated: 1, ambiguous: false, relatedPendingCount: 2 },
    }),
  });
  sourceEmailId = seedReplyTarget(db);
  const created = await composeService.createSession({
    request_id: newPublicId("req"),
    mode: "reply",
    source_email_id: sourceEmailId,
    html_body: "<p>人类回复</p>",
  });
  const result = await sendService.send({
    composeId: created.compose_id,
    expectedVersion: created.version,
    requestId: newPublicId("req"),
  });

  assert.equal(result.status, "sent_verified");
  assert.deepEqual(result.reply_target, { email_id: sourceEmailId, related_pending_count: 2, ambiguous: false });
  // The persisted attempt carries the public shape, so a later read of the
  // same send must project the identical receipt instead of dropping it.
  const reread = sendService.getSendAttempt({ composeId: created.compose_id, sendId: result.send_id });
  assert.deepEqual(reread.reply_target, { email_id: sourceEmailId, related_pending_count: 2, ambiguous: false });
});

test("a human new-mail receipt carries no reply target", async (t) => {
  const { composeService, sendService } = await fixture(t);
  const created = await composeService.createSession(request());
  const result = await sendService.send({
    composeId: created.compose_id,
    expectedVersion: created.version,
    requestId: newPublicId("req"),
  });

  assert.equal(result.status, "sent_verified");
  assert.equal(result.reply_target, null);
});

test("blocks a human reply when the bound source RFC Message-ID changes", async (t) => {
  const { db, composeService, sendService, calls } = await fixture(t, {
    readMessage: async (mid) => mid === "2:target-api-mid"
      ? { mid, messageId: "<changed@example.test>", htmlBody: "<p>原文</p>" }
      : { mid, messageId: "<sent@example.test>", htmlBody: "<p>已保存正文</p>" },
  });
  const sourceEmailId = seedReplyTarget(db);
  const created = await composeService.createSession({
    request_id: newPublicId("req"),
    mode: "forward",
    source_email_id: sourceEmailId,
    to: ["recipient@example.test"],
    subject: "Fwd: 原始主题",
    html_body: "<p>转发说明</p>",
  });

  await assert.rejects(
    () => sendService.send({
      composeId: created.compose_id,
      expectedVersion: created.version,
      requestId: newPublicId("req"),
    }),
    (error) => error.code === "COMPOSE_REPLY_TARGET_CHANGED" && error.status === 409,
  );
  assert.equal(calls.filter((call) => call.kind === "send").length, 0);
});

test("replays the same request and rejects a reused request with a different payload", async (t) => {
  const { composeService, sendService, calls } = await fixture(t);
  const created = await composeService.createSession(request());
  const requestId = newPublicId("req");
  const first = await sendService.send({ composeId: created.compose_id, expectedVersion: created.version, requestId });
  const replay = await sendService.send({ composeId: created.compose_id, expectedVersion: created.version, requestId });
  assert.deepEqual(replay, first);
  assert.equal(calls.filter((call) => call.kind === "send").length, 1);

  await assert.rejects(
    () => sendService.send({ composeId: created.compose_id, expectedVersion: created.version + 1, requestId, force: true }),
    (error) => error.code === "IDEMPOTENCY_CONFLICT",
  );
});

test("blocks protected recipients before claim and permits only the explicit second confirmation", async (t) => {
  const protectedAddress = "protected-recipient@example.invalid";
  const { composeService, sendService, calls } = await fixture(t, { policySnapshot: policy([protectedAddress]) });
  const created = await composeService.createSession(request({ to: [protectedAddress] }));

  await assert.rejects(
    () => sendService.send({ composeId: created.compose_id, expectedVersion: created.version, requestId: newPublicId("req") }),
    (error) => error.code === "COMPOSE_PROTECTED_RECIPIENTS" && error.status === 409,
  );
  assert.equal(composeService.getSession(created.compose_id).status, "editing");
  const forced = await sendService.send({ composeId: created.compose_id, expectedVersion: created.version, requestId: newPublicId("req"), force: true });
  assert.equal(forced.status, "sent_verified");
  assert.equal(calls.filter((call) => call.kind === "send").length, 1);
});

test("keeps an accepted but unreadable message as sent_unverified and never resends it", async (t) => {
  const { composeService, sendService, calls } = await fixture(t, {
    verification: async () => ({
      ok: false,
      status: "SENT_UNVERIFIED",
      sentMid: "1:sent-mid",
      attempts: 3,
      failures: ["readback_failed"],
    }),
  });
  const created = await composeService.createSession(request());
  const result = await sendService.send({ composeId: created.compose_id, expectedVersion: created.version, requestId: newPublicId("req") });
  assert.equal(result.status, "sent_unverified");
  assert.equal(result.server_accepted, true);
  assert.equal(result.session.status, "sent_unverified");
  assert.equal(result.session.last_send_id, result.send_id);
  assert.equal(composeService.getSession(created.compose_id).last_send_id, result.send_id);
  assert.equal(result.attempt.verification.failures[0], "readback_failed");

  await assert.rejects(
    () => sendService.send({ composeId: created.compose_id, expectedVersion: result.session.version, requestId: newPublicId("req") }),
    (error) => error.code === "COMPOSE_ALREADY_SENT",
  );
  assert.equal(calls.filter((call) => call.kind === "send").length, 1);
});

test("a readback timeout records acceptance and attached bytes can be verified later without redelivery", async (t) => {
  const controller = new AbortController();
  const slowReadStarted = Promise.withResolvers();
  const releaseSlowRead = Promise.withResolvers();
  let deferNextRead = false;
  let materializations = 0;
  t.after(releaseSlowRead.resolve);
  const { composeService, sendService, calls } = await fixture(t, {
    sendMail: async () => ({
      mid: "1:sent-mid",
      msid: "1",
      uploadedAttachments: [{ id: "upload-1", filename: "sample.txt", sourceIndex: 0 }],
    }),
    verification: async (input) => verifySentDelivery(input.signal ? { ...input, signal: controller.signal } : input),
    readMessage: async (mid, options) => {
      assert.equal(mid, "1:sent-mid");
      if (options?.signal) {
        assert.equal(options.includeEmlFallback, false);
        controller.abort(new DOMException("readback deadline", "TimeoutError"));
        options.signal.throwIfAborted();
      }
      if (deferNextRead) {
        deferNextRead = false;
        slowReadStarted.resolve();
        await releaseSlowRead.promise;
      }
      return {
        mid,
        messageId: "<sent@example.test>",
        htmlBody: "<p>已保存正文</p>",
        attachments: [{ id: "upload-1", filename: "sample.txt", contentType: "text/plain" }],
      };
    },
    finalizeAttachments: async ({ sources, uploadedAttachments }) => {
      assert.equal(sources[0].filename, "sample.txt");
      assert.equal(uploadedAttachments[0].id, "upload-1");
      materializations++;
      return {
        status: materializations === 1 ? "pending" : "ready",
        total: 1,
        materialized: materializations === 1 ? 0 : 1,
        pending: [],
        errors: [],
      };
    },
  });
  const created = await composeService.createSession(request());
  const withAttachment = await composeService.addAttachment(created.compose_id, {
    request_id: newPublicId("req"),
    expected_version: created.version,
    filename: "sample.txt",
    media_type: "text/plain",
    bytes: Buffer.from("attachment bytes"),
  });
  const args = { composeId: created.compose_id, expectedVersion: withAttachment.version, requestId: newPublicId("req") };
  const first = await sendService.send(args);
  assert.equal(first.status, "sent_unverified");
  assert.equal(first.server_accepted, true);
  assert.equal(first.sent_api_mid, "1:sent-mid");
  assert.equal(first.attachment_materialization.status, "pending");
  assert.deepEqual(first.verification.failures, ["readback_timeout"]);
  assert.equal(first.verification.attempts, 1);
  assert.equal(typeof first.attempt.result.phase_ms.readback, "number");
  assert.deepEqual(await sendService.send(args), first);
  assert.equal(calls.filter((call) => call.kind === "read").length, 1);

  const verifyArgs = { composeId: created.compose_id, sendId: first.send_id };
  const pending = await sendService.verify(verifyArgs);
  assert.equal(pending.status, "sent_unverified");
  assert.equal(pending.attachment_materialization.status, "pending");

  deferNextRead = true;
  const concurrent = sendService.verify(verifyArgs);
  await slowReadStarted.promise;
  const verified = await sendService.verify(verifyArgs);
  assert.equal(verified.status, "sent_verified");
  assert.equal(verified.send_id, first.send_id);
  assert.equal(verified.attachment_materialization.status, "ready");
  await composeService.releaseStagedMaterial(created.compose_id);
  releaseSlowRead.resolve();
  assert.deepEqual(await concurrent, verified);
  assert.equal(calls.filter((call) => call.kind === "send").length, 1);
});

test("reverifies a sent-unverified reply with the same bound target and settles it without resending", async (t) => {
  let verificationCalls = 0;
  let persistenceInput = null;
  const { db, composeService, sendService, calls } = await fixture(t, {
    readMessage: async (mid) => mid === "2:target-api-mid"
      ? { mid, messageId: "<target@example.test>", htmlBody: "<p>原文</p>" }
      : { mid, messageId: "<sent@example.test>", htmlBody: "<p>人类回复</p>" },
    verification: async (input) => {
      verificationCalls += 1;
      if (verificationCalls === 1) return { ok: false, status: "SENT_UNVERIFIED", sentMid: "1:sent-mid", attempts: 2, failures: ["readback_failed"] };
      assert.equal(input.replyTo, "2:target-api-mid");
      assert.equal(input.targetMessage.messageId, "<target@example.test>");
      return {
        ok: true,
        status: "OK",
        sentMid: "1:sent-mid",
        attempts: 1,
        failures: [],
        message: { mid: "1:sent-mid", messageId: "<sent@example.test>", htmlBody: "<p>人类回复</p>" },
        serverThread: { ok: true, rootHmid: "thread-root", rootApiMid: "2:target-api-mid" },
      };
    },
    persistObservedSentMessage: (_db, input) => {
      persistenceInput = input;
      return { emailId: 9 };
    },
  });
  const sourceEmailId = seedReplyTarget(db);
  const created = await composeService.createSession({ request_id: newPublicId("req"), mode: "reply", source_email_id: sourceEmailId, html_body: "<p>人类回复</p>" });
  const first = await sendService.send({ composeId: created.compose_id, expectedVersion: created.version, requestId: newPublicId("req") });
  assert.equal(first.status, "sent_unverified");
  assert.equal(first.reply_target.email_id, sourceEmailId);
  const source = db.prepare("SELECT is_read, local_read_override FROM emails WHERE id = ?").get(sourceEmailId);
  assert.equal(source.is_read, 1);
  assert.equal(source.local_read_override, 1);
  assert.equal(db.prepare("SELECT state FROM email_triage WHERE email_id = ?").get(sourceEmailId).state, "handled");

  const verified = await sendService.verify({ composeId: created.compose_id, sendId: first.send_id });
  assert.equal(verified.status, "sent_verified");
  assert.equal(calls.filter((call) => call.kind === "send").length, 1);
  assert.equal(persistenceInput.replyTo, "2:target-api-mid");
  assert.equal(persistenceInput.markReplyTarget, true);
});

test("returns send_in_progress for a second click while the first delivery is active", async (t) => {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const { composeService, sendService, calls } = await fixture(t, {
    sendMail: async () => {
      await blocked;
      return { mid: "1:sent-mid", msid: "1", uploadedAttachments: [] };
    },
  });
  const created = await composeService.createSession(request());
  const first = sendService.send({ composeId: created.compose_id, expectedVersion: created.version, requestId: newPublicId("req") });
  while (calls.filter((call) => call.kind === "send").length === 0) await new Promise((resolve) => setTimeout(resolve, 0));
  const second = await sendService.send({ composeId: created.compose_id, expectedVersion: created.version, requestId: newPublicId("req") });
  assert.equal(second.status, "send_in_progress");
  release();
  const completed = await first;
  assert.equal(completed.status, "sent_verified");
  assert.equal(calls.filter((call) => call.kind === "send").length, 1);
});

test("session initialization failure is recoverable before Coremail acceptance", async (t) => {
  const { composeService, sendService, calls } = await fixture(t, {
    sessionInit: async () => {
      throw new Error("session expired");
    },
  });
  const created = await composeService.createSession(request());
  const result = await sendService.send({ composeId: created.compose_id, expectedVersion: created.version, requestId: newPublicId("req") });
  assert.equal(result.status, "failed_before_accept");
  assert.equal(result.server_accepted, false);
  assert.equal(result.session.status, "failed");
  assert.equal(result.attempt.error_message, "session expired");
  assert.equal(calls.filter((call) => call.kind === "send").length, 0);
  assert.equal(created.status, "editing");
});
